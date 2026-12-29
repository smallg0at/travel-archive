import type { ArchiveIndexFile, Pin, SyncState, SyncStatus } from "@travel-archive/shared";
import { getCachedAccessToken } from "../auth.js";
import { fetchItemMeta } from "../graph.js";
import { downloadMetadataJson } from "../graph.js";
import { env } from "../env.js";
import { withArchiveLock } from "../lock.js";
import { adoptPhotosFolderFromArchive } from "../archivePhotosFolder.js";
import { dataFile } from "../paths.js";
import { markSynced, pins, readSync, writeSync } from "../syncStore.js";
import { cacheStats, pathFor, thumbSize, type ThumbSize } from "../thumbStore.js";
import type { ProgressFn } from "./analyze.js";

/**
 * Keeping the local replica and OneDrive in step, and keeping pinned media on
 * disk.
 *
 * This exists because six separate caches had grown up with no shared answer to
 * "is this fresh?" — the metadata mirror was being trusted without ever asking
 * OneDrive at all. It is one job rather than a background daemon so that it
 * reports progress, can be cancelled, and cannot run twice at once, all of
 * which server/jobs.ts already provides.
 */

const INDEX_FILE = "index.json";
const HOME_FILE = "home.json";
const SEARCH_FILE = "search.json";

/** Metadata downloads in flight during a full pull — matches SHARD_READ_CONCURRENCY. */
const PULL_AT_ONCE = 8;

/** Runs `worker` over `items` with at most PULL_AT_ONCE in flight, stopping on abort. */
async function pullEach<T>(
  items: T[],
  signal: AbortSignal | undefined,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  let next = 0;
  const runner = async () => {
    while (next < items.length && !signal?.aborted) {
      const index = next++;
      await worker(items[index], index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(PULL_AT_ONCE, items.length) }, runner));
}

/** Bytes of the local metadata mirror — index plus every month shard. */
async function metadataBytes(): Promise<number> {
  const { readdir, stat } = await import("node:fs/promises");
  let total = 0;
  try {
    total += (await stat(dataFile(INDEX_FILE))).size;
  } catch {
    /* never scanned */
  }
  try {
    const dir = dataFile("photos");
    for (const name of await readdir(dir)) {
      try {
        total += (await stat(`${dir}/${name}`)).size;
      } catch {
        /* raced with a write */
      }
    }
  } catch {
    /* no shards yet */
  }
  return total;
}

/**
 * Whether the mirror really holds the archive its index describes.
 *
 * `index.json` alone is not a mirror: the read side fills single files from
 * OneDrive on demand, so a machine can hold an index — or a handful of months —
 * without ever having pulled the archive. Adopting a baseline for one of those
 * declared it "in-sync", after which nothing pulled, every month fell back to
 * Graph, and the reader was asked to sign in for data the server could fetch
 * itself (measured 2026-10-14: `in-sync` with 4 of 124 shards, then a sign-in
 * prompt the owner could not explain).
 */
async function mirrorIsComplete(index: ArchiveIndexFile): Promise<boolean> {
  const { stat } = await import("node:fs/promises");
  for (const month of index.months) {
    try {
      await stat(dataFile(`photos/${month.month}.json`));
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * Everything a status answer holds that does not require asking OneDrive.
 *
 * Split out so the cached and the checked answer are the same shape built by
 * the same code — the cached one is a real status with `state` replayed from
 * disk, not a reduced object the UI has to special-case.
 */
async function localStatus(): Promise<{ status: SyncStatus; local: ArchiveIndexFile | null }> {
  const state = await readSync();
  const local = await readLocalIndex();
  return {
    local,
    status: {
      state: "offline",
      stale: true,
      lastScanAt: state.lastScanAt,
      checkedAt: state.checkedAt,
      syncedAt: state.syncedAt,
      localGeneratedAt: local?.generatedAt ?? null,
      remoteLastModified: null,
      pins: state.pins,
      settings: { autoSyncOnLaunch: state.autoSyncOnLaunch, intervalMinutes: state.intervalMinutes },
      storage: {
        metadataBytes: await metadataBytes(),
        thumbnails: await cacheStats(["medium", "large"]),
        // Renditions and the `?w=` copies made from them are reported apart:
        // folding the copies in made the "originals" figure grow with every new
        // width requested, so the same photographs read as more photographs.
        //
        // Data layer only for now — nothing in `app/` reads `storage.` yet, so
        // there is no Settings row to correct. Whoever draws that row must add
        // `variants.bytes` to any "disk used" total, or the figure will
        // under-report once widths are being requested.
        originals: await cacheStats(["full"]),
      },
    },
  };
}

/**
 * The last answer `checkSync` computed, with no Graph call at all.
 *
 * Opening Settings used to block on the eTag comparison below — measured at
 * 687-1,365ms, and seen as high as 10s on a slow link — before it could paint
 * anything. Nothing on the page needs that to render: the state was already
 * known, and `checkedAt` says how old it is. The page paints this and then
 * replaces it with the checked answer when it arrives.
 *
 * `state` is whatever was last *measured* rather than re-derived from `dirty`,
 * because "behind" and "conflict" are not knowable without the remote eTag and
 * guessing "in-sync" here would assert something no one checked.
 */
export async function cachedSync(): Promise<SyncStatus> {
  const { status, local } = await localStatus();
  const state = await readSync();
  if (!(await getCachedAccessToken())) return status;
  status.state = state.lastState ?? (local === null ? "never-synced" : "in-sync");
  return status;
}

/**
 * The two automatic checks Settings offers: once shortly after the server
 * starts, when `autoSyncOnLaunch`, and every `intervalMinutes` while it runs.
 * Both are `checkSync` below — an eTag comparison, no download, no job — so
 * Settings reports OneDrive's real state without anyone pressing "Check now".
 * Until 2026-09-11 both settings were stored and nothing read either of them.
 *
 * The interval is re-read every minute, so a change in Settings applies
 * without a restart. Skipped while a job runs: its own `saveIndex` moves the
 * eTag anyway, and the next minute tries again.
 */
/**
 * Whether this server is part-way through writing the archive. Set by
 * `startSyncChecks`, which is where the server hands the jobs module over;
 * false until then, so a CLI run comparing its own replica behaves as before.
 */
let localJobRunning: () => boolean = () => false;

export function startSyncChecks(busy: () => boolean): void {
  localJobRunning = busy;
  // A local-only library has neither an account token nor a OneDrive scan to
  // keep in step. Timers stay quiet; connecting OneDrive from Settings makes
  // them relevant again without turning the connection itself into a job.
  const oneDriveConfigured = async (state: { lastScanAt: string | null }): Promise<boolean> =>
    Boolean(state.lastScanAt) || Boolean(await getCachedAccessToken());
  const check = async (why: string) => {
    if (busy()) return;
    try {
      console.log(`  sync check (${why}): ${(await checkSync()).state}`);
    } catch (err) {
      console.warn(`  sync check failed: ${(err as Error).message}`);
    }
  };
  setTimeout(() => {
    void readSync().then(async (state) => {
      if (!state.autoSyncOnLaunch || !(await oneDriveConfigured(state))) return;
      await check("on start");
    });
  }, 20_000);
  setInterval(() => {
    void readSync().then(async (state) => {
      if (state.intervalMinutes <= 0) return;
      const since = state.checkedAt ? Date.now() - Date.parse(state.checkedAt) : Number.POSITIVE_INFINITY;
      if (since < state.intervalMinutes * 60_000) return;
      if (!(await oneDriveConfigured(state))) return;
      await check(`every ${state.intervalMinutes} min`);
    });
  }, 60_000);
}

/**
 * Compares the replica against OneDrive without downloading it.
 *
 * The whole design rests on this being cheap: the same question asked by
 * fetching `/content` costs 2.4MB and 1-3 seconds, which is why the app used to
 * spend that on every single page load.
 *
 * **Not while this server is writing.** Every `saveIndex` moves the remote
 * eTag, and a long organize now checkpoints every five written days, so a
 * check landing mid-run compares the replica against a remote *it has just
 * changed itself* — and, in the window between `markDirty` and `markSynced`,
 * reports a conflict against its own upload. The scheduled checks always
 * skipped a running job; "Check now" and the page's own uncached request did
 * not, which is where the false alarms came from. The last measured answer is
 * returned instead, with `checkedAt` saying how old it is.
 */
export async function checkSync(): Promise<SyncStatus> {
  if (localJobRunning()) return cachedSync();
  const state = await readSync();

  const { status, local } = await localStatus();
  status.stale = false;

  const token = await getCachedAccessToken();
  if (!token) return status;

  const remote = await fetchItemMeta(token, env.metadataFolder, INDEX_FILE);
  if (!remote) {
    // Signed in but the file is not there: a fresh archive, or the wrong
    // metadata folder. Either way there is nothing to be behind.
    status.state = local ? "ahead" : "never-synced";
    await writeSync({ lastState: status.state });
    return status;
  }

  status.remoteLastModified = remote.lastModifiedDateTime;
  await writeSync({ checkedAt: new Date().toISOString() });
  status.checkedAt = new Date().toISOString();

  const remoteMoved = state.syncedETag !== null && remote.eTag !== state.syncedETag;

  if (state.syncedETag === null) {
    // No baseline yet. `saveIndex` writes local and uploads in the same call, so
    // an existing clean mirror is by construction the copy that was uploaded —
    // adopt the current eTag as the baseline rather than reporting a
    // disagreement that does not exist. Reporting "ahead" here was wrong: local
    // and remote timestamps matched to the second.
    //
    // "Clean mirror" is the load-bearing word, and it means *complete*: a mirror
    // the read side filled file by file was never uploaded, so it is behind, not
    // in sync.
    if (!local) status.state = "never-synced";
    else if (state.dirty) status.state = "ahead";
    else if (!(await mirrorIsComplete(local))) status.state = "behind";
    else {
      await markSynced(remote.eTag);
      status.state = "in-sync";
      status.syncedAt = new Date().toISOString();
    }
  } else if (state.dirty && remoteMoved) status.state = "conflict";
  else if (remoteMoved) status.state = "behind";
  else if (state.dirty) status.state = "ahead";
  else status.state = "in-sync";

  // Recorded so the next page open can paint this answer without paying for the
  // round trip that produced it.
  await writeSync({ lastState: status.state });
  return status;
}

async function readLocalIndex(): Promise<ArchiveIndexFile | null> {
  try {
    const { readFile } = await import("node:fs/promises");
    return JSON.parse(await readFile(dataFile(INDEX_FILE), "utf-8")) as ArchiveIndexFile;
  } catch {
    return null;
  }
}

/** Every photo id a pin covers, from the local index. */
async function pinnedPhotoIds(pin: Pin, index: ArchiveIndexFile): Promise<string[]> {
  if (pin.kind === "trip") {
    const trip = index.sections.find((s) => s.kind === "trip" && s.id === pin.id);
    return trip ? trip.days.flatMap((d) => d.photoIds) : [];
  }
  try {
    const { readFile } = await import("node:fs/promises");
    const shard = JSON.parse(await readFile(dataFile(`photos/${pin.id}.json`), "utf-8")) as {
      photos: Record<string, unknown>;
    };
    return Object.keys(shard.photos);
  } catch {
    return [];
  }
}

/**
 * Files that eviction must not touch, because the user pinned them.
 *
 * Computed from the pins rather than stored, so unpinning takes effect on the
 * next eviction with nothing to clean up.
 */
export async function protectedPaths(): Promise<Set<string>> {
  const index = await readLocalIndex();
  if (!index) return new Set();
  const out = new Set<string>();
  for (const pin of await pins()) {
    for (const id of await pinnedPhotoIds(pin, index)) {
      out.add(pathFor("large", id));
      if (pin.originals) out.add(pathFor("full", id));
    }
  }
  return out;
}

export type ConflictChoice = "upload-mine" | "replace-mine";

export interface SyncOptions {
  /** Report status only; download nothing. Used by the launch check. */
  checkOnly?: boolean;
  /** How to settle a conflict. Absent means stop and ask. */
  resolve?: ConflictChoice;
}

export interface SyncResult extends Record<string, number> {
  metadataPulled: number;
  mediaFetched: number;
  alreadyLocal: number;
}

/**
 * `fetchAndCache` lives in serve.ts, which owns the in-flight dedupe map. The
 * job takes it as a parameter rather than importing it, so that a warm started
 * by scrolling and one started by sync collapse into a single Graph call.
 */
export type FetchImage = (size: ThumbSize, itemId: string) => Promise<Buffer | null>;

export async function runSync(
  opts: SyncOptions,
  onProgress: ProgressFn,
  signal: AbortSignal | undefined,
  fetchImage: FetchImage,
): Promise<SyncResult> {
  const result: SyncResult = { metadataPulled: 0, mediaFetched: 0, alreadyLocal: 0 };

  onProgress({ phase: "checking", message: "Checking OneDrive..." });
  const status = await checkSync();
  onProgress({ message: `Status: ${status.state}` });

  if (opts.checkOnly) return result;

  if (status.state === "conflict" && !opts.resolve) {
    throw new Error(
      "Both this device and OneDrive changed since the last sync. Choose whether to " +
        "upload this device's copy or replace it with OneDrive's.",
    );
  }

  // `never-synced` means there is nothing here to lose: no marker, and in the
  // case this exists for, no mirror either — while the account's OneDrive holds
  // the archive (a reinstall, a second PC, a fresh Windows profile). Pulling is
  // the whole point there, and skipping it made the wizard's copy page report
  // "Sync complete" having fetched nothing, leaving every later read to fall
  // back to Graph and the reader to be asked for a sign-in it did not need
  // (measured 2026-10-14: metadataPulled 0 in 19ms, then a sign-in prompt).
  const shouldPull =
    status.state === "behind" ||
    status.state === "never-synced" ||
    (status.state === "conflict" && opts.resolve === "replace-mine");

  if (shouldPull) {
    // The lock covers only this phase. It writes data/, so a CLI run must not
    // be mid-write — but holding it through media warming would block the CLI
    // for minutes over work that only touches the cache.
    await withArchiveLock("sync (metadata)", async () => {
      onProgress({ phase: "pulling", message: "Downloading archive metadata..." });
      const token = await getCachedAccessToken();
      if (!token) throw new Error("Not signed in");

      const index = await downloadMetadataJson<ArchiveIndexFile>(token, env.metadataFolder, INDEX_FILE);
      if (!index) throw new Error("No index.json in OneDrive");

      const { mkdir, writeFile } = await import("node:fs/promises");
      const { dataDir } = await import("../paths.js");
      await mkdir(dataDir(), { recursive: true });
      await writeFile(dataFile(INDEX_FILE), JSON.stringify(index, null, 2), "utf-8");
      result.metadataPulled++;

      // The home map and the searchable text are metadata too, and the read
      // side asks for both. They are *generated* files, so only a pull can
      // bring them: a machine that merely copies an archive has no job that
      // would rebuild them, and without them its home page and search have to
      // reach Graph.
      await pullEach(
        [
          [HOME_FILE, "home"],
          [SEARCH_FILE, "search"],
        ] as const,
        signal,
        async ([file, label]) => {
          const doc = await downloadMetadataJson<unknown>(token, env.metadataFolder, file);
          if (!doc) return;
          await writeFile(dataFile(file), JSON.stringify(doc, null, 2), "utf-8");
          result.metadataPulled++;
          onProgress({ message: `Pulled ${label}` });
        },
      );
      if (signal?.aborted) return;

      // Shards follow the index: only the months it names can be reached.
      // Several are downloaded at once, up to PULL_AT_ONCE — sequentially this
      // was one round trip per month, ~a minute before the first image.
      await mkdir(dataFile("photos"), { recursive: true });
      let shardsDone = 0;
      await pullEach(index.months, signal, async (month) => {
        const shard = await downloadMetadataJson(token, env.metadataFolder, `photos/${month.month}.json`);
        if (!shard) return;
        await writeFile(dataFile(`photos/${month.month}.json`), JSON.stringify(shard, null, 2), "utf-8");
        result.metadataPulled++;
        shardsDone++;
        onProgress({ done: shardsDone, total: index.months.length, message: `Pulled ${month.month}` });
      });
      if (signal?.aborted) return;

      // Text in a second language (jobs/translate.ts). Each language's index
      // file names the months that have caption files, so only those are
      // asked for — not a round trip per month for files that do not exist.
      const { CONTENT_LANGUAGES } = await import("@travel-archive/shared");
      for (const lang of CONTENT_LANGUAGES) {
        if (signal?.aborted) return;
        const text = await downloadMetadataJson<{ parts?: string[] }>(token, env.metadataFolder, `i18n/${lang}/index.json`);
        if (!text) continue;
        await mkdir(dataFile(`i18n/${lang}/photos`), { recursive: true });
        await writeFile(dataFile(`i18n/${lang}/index.json`), JSON.stringify(text, null, 2), "utf-8");
        result.metadataPulled++;
        const parts = text.parts ?? [];
        let partsDone = 0;
        await pullEach(parts, signal, async (month) => {
          // The month loop above reports as it goes; this one stayed silent, so
          // a page watching the bar sat at "124/124 · Pulled 2026-10" for as
          // long as the captions took — measured ~3 minutes, indistinguishable
          // from a hang.
          const part = await downloadMetadataJson(token, env.metadataFolder, `i18n/${lang}/photos/${month}.json`);
          partsDone++;
          onProgress({ done: partsDone, total: parts.length, message: `Pulled ${lang} ${month}` });
          if (!part) return;
          await writeFile(dataFile(`i18n/${lang}/photos/${month}.json`), JSON.stringify(part, null, 2), "utf-8");
          result.metadataPulled++;
        });
        if (signal?.aborted) return;
      }
      if (signal?.aborted) return;

      const remote = await fetchItemMeta(token, env.metadataFolder, INDEX_FILE);
      await markSynced(remote?.eTag ?? null);
    });
  }

  if (status.state === "ahead" || (status.state === "conflict" && opts.resolve === "upload-mine")) {
    // Uploading is what saveIndex already does on every write, so the replica
    // being ahead means a previous upload failed. Re-running the archive's own
    // save path is deliberate: it is the one place that knows how to write.
    onProgress({ phase: "pushing", message: "Uploading this device's copy..." });
    const token = await getCachedAccessToken();
    const local = await readLocalIndex();
    if (token && local) {
      const { uploadMetadataJson } = await import("../graph.js");
      const etag = await uploadMetadataJson(token, env.metadataFolder, INDEX_FILE, local);
      await markSynced(etag);
    }
  }

  // Pinned media, last and outside the lock.
  const index = await readLocalIndex();
  if (index) {
    const wanted: { size: ThumbSize; id: string }[] = [];
    for (const pin of await pins()) {
      for (const id of await pinnedPhotoIds(pin, index)) {
        wanted.push({ size: "large", id });
        if (pin.originals) wanted.push({ size: "full", id });
      }
    }

    const missing: typeof wanted = [];
    for (const w of wanted) {
      if ((await thumbSize(w.size, w.id)) === null) missing.push(w);
      else result.alreadyLocal++;
    }

    if (missing.length > 0) {
      onProgress({ phase: "media", done: 0, total: missing.length, message: `Fetching ${missing.length} pinned photo(s)...` });
      let next = 0;
      let done = 0;
      const worker = async () => {
        while (next < missing.length && !signal?.aborted) {
          const w = missing[next++];
          await fetchImage(w.size, w.id).catch(() => null);
          result.mediaFetched++;
          if (++done % 25 === 0) onProgress({ done, total: missing.length });
        }
      };
      await Promise.all(Array.from({ length: Math.min(4, missing.length) }, worker));
    }
  }

  // A synced archive records the real OneDrive photo root on every photo.
  // Only an explicit sync adopts it, and only when the configured folder is
  // missing; opening Settings never changes it or starts a sync.
  if (!opts.checkOnly && !signal?.aborted) {
    const token = await getCachedAccessToken();
    if (token) {
      try {
        const adopted = await adoptPhotosFolderFromArchive(token);
        if (adopted) onProgress({ message: `Photo folder set to ${adopted} from the archive.` });
      } catch (err) {
        console.warn(`  photo folder discovery skipped: ${(err as Error).message}`);
      }
    }
  }

  onProgress({ phase: "done", message: "Sync complete." });
  return result;
}

export type { SyncState };
