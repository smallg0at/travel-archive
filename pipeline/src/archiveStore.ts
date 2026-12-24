import { readFile, readdir, stat } from "node:fs/promises";
import { dataFile } from "./paths.js";
import { writeFileAtomic } from "./atomicWrite.js";
import type { ArchiveIndexFile, HomeIndexFile, PhotoShard, SearchIndexFile, TranslationFile } from "@travel-archive/shared";
import { SCHEMA_VERSION } from "@travel-archive/shared";
import { downloadMetadataJson, fetchItemMeta, listFolderFileNames, uploadMetadataJson } from "./graph.js";
import { parseArchiveJson, validateArchiveIndex, validatePhotoShard } from "./archiveSchema.js";
import { assertNotShrinking, indexRecords, shardRecords } from "./writeGuard.js";
import { env } from "./env.js";
import { markDirty, markSynced } from "./syncStore.js";

/**
 * The archive is split across files rather than kept in one archive.json:
 *
 *   index.json            nav + day structure only, no PhotoRecords (small)
 *   photos/<yyyy-mm>.json every PhotoRecord for that month
 *
 * At 10k photos a single archive.json runs ~7MB minified, and every run that
 * added a handful of photos re-uploaded all of it — plus the app had to pull
 * the whole thing before it could paint anything. Sharding by month means a
 * scan touches only the months it actually saw, and the app fetches one
 * ~200-400KB shard when you open a tab.
 */

const INDEX_FILE = "index.json";
const SEARCH_FILE = "search.json";
const HOME_FILE = "home.json";
const shardFile = (month: string) => `photos/${month}.json`;

function emptyIndex(): ArchiveIndexFile {
  return { schemaVersion: SCHEMA_VERSION, generatedAt: new Date().toISOString(), months: [], sections: [] };
}

/** Mirrors everything written to OneDrive under pipeline/data/, pretty-printed for reading. */
async function writeLocal(fileName: string, data: unknown): Promise<void> {
  const localPath = dataFile(fileName);
  // Atomic: a crash mid-write must not leave a truncated index.json, because
  // this local copy is what the next start reads. See atomicWrite.ts.
  await writeFileAtomic(localPath, JSON.stringify(data, null, 2));
}

/** As writeLocal, without the indentation — for files that are read by machines only. */
async function writeLocalCompact(fileName: string, data: unknown): Promise<void> {
  const localPath = dataFile(fileName);
  await writeFileAtomic(localPath, JSON.stringify(data));
}

/**
 * Brings an older index forward rather than making the user delete their
 * metadata to recover from a version bump.
 *
 * Every field added since v2 is either derived (recomputed by `scan` from the
 * shards) or defaulted, so migration is just filling in placeholders. Counts
 * for months this run doesn't rescan stay approximate until it next covers
 * them — harmless, since they only drive display and cost estimates. Shard
 * records need no migration at all: `scan`'s `merge()` already rebuilds each
 * record from fresh Graph data while preserving prior AI output.
 */
function migrate(index: ArchiveIndexFile): ArchiveIndexFile {
  return {
    ...index,
    schemaVersion: SCHEMA_VERSION,
    months: index.months.map((month) => ({
      ...month,
      representativeCount: month.representativeCount ?? month.photoCount,
    })),
  };
}

export async function loadIndex(token: string): Promise<ArchiveIndexFile> {
  const existing = await downloadMetadataJson<unknown>(token, env.metadataFolder, INDEX_FILE);
  if (!existing) return emptyIndex();

  const index = validateArchiveIndex(existing, `${env.metadataFolder}/${INDEX_FILE}`);
  if (index.schemaVersion < SCHEMA_VERSION) {
    console.log(`Migrating index from schema v${index.schemaVersion} to v${SCHEMA_VERSION}...`);
    return migrate(index);
  }
  return index;
}

export async function saveIndex(token: string, index: ArchiveIndexFile): Promise<void> {
  index.schemaVersion = SCHEMA_VERSION;
  index.generatedAt = new Date().toISOString();
  // Before anything is written: a body of records that suddenly shrank is a bug,
  // not an edit. See writeGuard.ts.
  await assertNotShrinking(INDEX_FILE, indexRecords(index), indexRecords);
  await writeLocal(INDEX_FILE, index);
  // Local first, then upload, then record. If the upload throws, `dirty` is
  // left set and the next sync knows the replica holds something OneDrive does
  // not — which is the whole reason the flag exists, since writes normally
  // upload immediately and nothing would otherwise be out of step.
  await markDirty();
  const etag = await uploadMetadataJson(token, env.metadataFolder, INDEX_FILE, index);
  await markSynced(etag);
}

/**
 * The search index — derived data, so no dirty/synced bookkeeping: losing it
 * costs one rebuild, and marking the replica dirty for it would make every
 * collect look like an unsynced change. Returns the size written.
 */
export async function saveSearchIndex(token: string, file: SearchIndexFile): Promise<number> {
  await writeLocalCompact(SEARCH_FILE, file);
  await uploadMetadataJson(token, env.metadataFolder, SEARCH_FILE, file);
  return Buffer.byteLength(JSON.stringify(file));
}

/** The map index — derived data, same terms as the search index above. */
export async function saveHomeIndex(token: string, file: HomeIndexFile): Promise<number> {
  await writeLocalCompact(HOME_FILE, file);
  await uploadMetadataJson(token, env.metadataFolder, HOME_FILE, file);
  return Buffer.byteLength(JSON.stringify(file));
}

/**
 * A shard for a **write** path: the mirror when it is provably safe, Graph otherwise.
 *
 * `loadShard` downloads from OneDrive every time, which is the right default —
 * a mirror can be stale. But on a whole-library analyze, 913 photos spread over
 * 80 months cost 80 downloads *and* 80 uploads of shards holding one or two
 * changed photos, and that I/O dwarfs the model calls. This keeps the safety of
 * the Graph path while paying a fraction of it:
 *
 *   - no mirror copy, or no remote copy → Graph (nothing to trust);
 *   - remote `lastModifiedDateTime` **after** the mirror's own mtime → someone
 *     else wrote it, so Graph (this is the single-writer check that makes the
 *     shortcut safe);
 *   - otherwise the mirror is the newest copy and is used as-is.
 *
 * One small metadata request replaces one full download. Uploads still go to
 * Graph, so the remote stays authoritative.
 */
export async function loadShardForWriting(token: string, month: string): Promise<PhotoShard> {
  const local = await readLocalShard(shardFile(month), month);
  if (!local) return loadShard(token, month);
  if (!(await mirrorIsFresh(token, shardFile(month)))) return loadShard(token, month);
  return local;
}

/**
 * Whether the mirror's copy of `fileName` is provably current: OneDrive has not
 * moved since it was written.
 *
 * This is the single-writer check the mirror-first write loads rest on, and it
 * costs one small metadata request rather than a full download. True also when
 * the remote cannot be asked about — a file never uploaded, or gone: the mirror
 * is then all there is. False when there is no mirror time to compare, or the
 * remote is *clearly* newer (a few seconds of clock skew is normal).
 */
async function mirrorIsFresh(token: string, fileName: string): Promise<boolean> {
  const meta = await fetchItemMeta(token, env.metadataFolder, fileName);
  if (!meta) return true;
  const localMtime = await fileMtime(fileName);
  const remote = meta.lastModifiedDateTime ? Date.parse(meta.lastModifiedDateTime) : 0;
  return !!localMtime && remote <= localMtime + 5000;
}

/**
 * The index for a **write** path: the mirror when it is provably safe, Graph
 * otherwise. The index counterpart of `loadShardForWriting`, and for the same
 * reason.
 *
 * `loadIndex` downloads the whole of `index.json` — several MB, measured
 * 1–3s — and a write then uploads it again. So every interactive single-day
 * write (rewrite this day, correct a note, rename a stop) paid a full round
 * trip down *and* up to change one field, while this server was the only writer
 * and held the identical bytes in the mirror.
 *
 * The safety is exactly `loadShardForWriting`'s: the mirror is trusted only
 * when OneDrive has not moved since it was written. If another machine wrote in
 * the meantime, the remote is clearly newer and the full download happens as
 * before; the upload still goes to Graph, so the remote stays authoritative.
 *
 * A mirror from an older schema is not trusted either: it is `loadIndex`'s
 * `migrate` that knows how to bring one forward, and writing it as-is would
 * skip that.
 */
export async function loadIndexForWriting(token: string): Promise<ArchiveIndexFile> {
  const local = await readLocalIndex(INDEX_FILE);
  if (!local) return loadIndex(token);
  if (local.schemaVersion !== SCHEMA_VERSION) return loadIndex(token);
  if (!(await mirrorIsFresh(token, INDEX_FILE))) return loadIndex(token);
  return local;
}

/** The mirror file's own modification time, ms since epoch, or null when absent. */
async function fileMtime(fileName: string): Promise<number | null> {
  try {
    return (await stat(dataFile(fileName))).mtimeMs;
  } catch {
    return null;
  }
}

/** One month's photo records. Returns an empty shard if that month has never been scanned. */
export async function loadShard(token: string, month: string): Promise<PhotoShard> {
  const existing = await downloadMetadataJson<unknown>(token, env.metadataFolder, shardFile(month));
  if (!existing) return { month, generatedAt: new Date().toISOString(), photos: {} };
  return validatePhotoShard(existing, `${env.metadataFolder}/${shardFile(month)}`, month);
}

/**
 * One month's records, to the mirror and then OneDrive.
 *
 * `upload: false` writes the mirror and stops. `scan` uses it for a month whose
 * records came back identical: a full re-scan changes nothing in most months,
 * yet re-uploaded every shard — 143 of them — which is what made the write
 * phase of a whole-library scan crawl. The mirror is still refreshed, so the
 * read paths that trust it stay current.
 */
export async function saveShard(token: string, shard: PhotoShard, opts: { upload?: boolean } = {}): Promise<void> {
  shard.generatedAt = new Date().toISOString();
  // Same circuit breaker as the index: a month that loses most of its photos in
  // one write is a bug. See writeGuard.ts.
  await assertNotShrinking(shardFile(shard.month), shardRecords(shard), shardRecords);
  await writeLocal(shardFile(shard.month), shard);
  if (opts.upload === false) return;
  await uploadMetadataJson(token, env.metadataFolder, shardFile(shard.month), shard);
}

/**
 * A metadata file from the local mirror, parsed JSON only, or null when it is
 * not there. A corrupt mirror is an error naming the file, never "missing".
 *
 * `saveIndex` and `saveShard` write local first and upload second, so anything
 * this machine has written is here — the same guarantee `/archive/index` in
 * serve.ts already relies on to serve the app. Used only on **read-only**
 * paths: a write path must keep going through Graph, because a mirror made
 * stale by a run on another machine would otherwise be merged onto and
 * uploaded over the newer copy.
 */
async function readLocalJson(fileName: string): Promise<unknown | null> {
  let text: string;
  try {
    text = await readFile(dataFile(fileName), "utf-8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
  return parseArchiveJson(text, `data/${fileName}`);
}

async function readLocalIndex(fileName: string): Promise<ArchiveIndexFile | null> {
  const raw = await readLocalJson(fileName);
  return raw === null ? null : validateArchiveIndex(raw, `data/${fileName}`);
}

async function readLocalShard(fileName: string, month: string): Promise<PhotoShard | null> {
  const raw = await readLocalJson(fileName);
  return raw === null ? null : validatePhotoShard(raw, `data/${fileName}`, month);
}

/* --- Content in a second language (see TranslationFile) ------------------ */

/** `index` for day and trip text; otherwise a `yyyy-mm` month of captions. */
const translationFile = (lang: string, part: string) =>
  part === "index" ? `i18n/${lang}/index.json` : `i18n/${lang}/photos/${part}.json`;

export function emptyTranslations(lang: string, part: string): TranslationFile {
  const file: TranslationFile = { lang, sourceLang: "en", generatedAt: new Date().toISOString(), entries: {} };
  if (part === "index") {
    file.parts = [];
    file.owner = {};
  }
  return file;
}

/** For write paths: from Graph, like `loadShard`. Empty when the file does not exist yet. */
export async function loadTranslations(token: string, lang: string, part: string): Promise<TranslationFile> {
  const existing = await downloadMetadataJson<TranslationFile>(token, env.metadataFolder, translationFile(lang, part));
  return existing ?? emptyTranslations(lang, part);
}

/** The mirror's copy alone, or null — for a read that must not cost a round trip per file. */
export async function readTranslationsLocal(lang: string, part: string): Promise<TranslationFile | null> {
  const raw = await readLocalJson(translationFile(lang, part));
  return raw === null ? null : (raw as TranslationFile);
}

/** Read-only load: the mirror if it has it, Graph if not. */
export async function loadTranslationsForReading(token: string, lang: string, part: string): Promise<TranslationFile> {
  return (await readTranslationsLocal(lang, part)) ?? (await loadTranslations(token, lang, part));
}

/**
 * A translation file for a **write** path, mirror-first, on the same terms as
 * `loadIndexForWriting`.
 *
 * `saveNativeText` runs at the end of every organize — including a single-day
 * rewrite — and `editDay` on every save, and each loaded the whole file from
 * Graph and uploaded it back. Against a provably current mirror that download
 * was pure waste; the upload still happens, because the file is changing.
 */
export async function loadTranslationsForWriting(
  token: string,
  lang: string,
  part: string,
): Promise<TranslationFile> {
  const local = await readTranslationsLocal(lang, part);
  if (!local) return loadTranslations(token, lang, part);
  if (!(await mirrorIsFresh(token, translationFile(lang, part)))) return loadTranslations(token, lang, part);
  return local;
}

/** Local first, then upload — the same order as `saveShard`, so the mirror is never behind OneDrive. */
export async function saveTranslations(token: string, lang: string, part: string, file: TranslationFile): Promise<void> {
  file.generatedAt = new Date().toISOString();
  await writeLocal(translationFile(lang, part), file);
  await uploadMetadataJson(token, env.metadataFolder, translationFile(lang, part), file);
}

/**
 * The months that actually have a caption file for `lang`, from OneDrive and
 * the mirror together.
 *
 * `TranslationFile.parts` was an accumulated list a translate run carried
 * forward and only ever appended to. A run that started from an index without
 * the list — an upload that failed, a mirror re-created from scratch — wrote a
 * *shorter* list, and the months it dropped stopped loading in the app (118 of
 * 123 here; the app only fetches a month's captions when `parts` names it).
 * Deriving it from the files themselves is the only version that cannot lose
 * them.
 */
export async function translationParts(token: string, lang: string): Promise<string[]> {
  const months = new Set<string>();
  try {
    for (const name of await listFolderFileNames(token, `${env.metadataFolder}/i18n/${lang}/photos`)) {
      const match = /^(\d{4}-\d{2})\.json$/.exec(name);
      if (match) months.add(match[1]);
    }
  } catch {
    // OneDrive unreachable: the mirror below still answers.
  }
  try {
    for (const name of await readdir(dataFile(`i18n/${lang}/photos`))) {
      const match = /^(\d{4}-\d{2})\.json$/.exec(name);
      if (match) months.add(match[1]);
    }
  } catch {
    // No mirror folder yet.
  }
  return [...months].sort();
}

/** Read-only shard load: the mirror if it has it, Graph if not. */
export async function loadShardForReading(token: string, month: string): Promise<PhotoShard> {
  const local = await readLocalShard(shardFile(month), month);
  return local ?? (await loadShard(token, month));
}

/**
 * The mirror's copy of a shard, or null — **never** a Graph round trip.
 *
 * For the planning step of a pass, which runs over every month before any work
 * starts. `loadShardForReading` falls back to OneDrive, so a pass whose mirror
 * is cold fires one request per month while it is only trying to *count* — 123
 * of them for a whole library, enough to earn a 429 for no useful data. A month
 * with no mirror copy is one this machine has never written, so its captions
 * are not the ones the plan needs anyway.
 */
export async function readShardMirror(month: string): Promise<PhotoShard | null> {
  return readLocalShard(shardFile(month), month);
}

/** Read-only index load: the mirror if it has it, Graph if not. */
export async function loadIndexForReading(token: string): Promise<ArchiveIndexFile> {
  const local = await readLocalIndex(INDEX_FILE);
  return local ?? (await loadIndex(token));
}

/**
 * Every shard named in the index, loaded at once. Only for whole-archive
 * passes (organize) — the whole point of sharding is that scan and analyze
 * don't need this.
 *
 * **From the mirror, and in parallel.** This used to download all of them from
 * OneDrive one at a time: at 123 months that is 123 sequential round trips
 * before the pass could begin, which is what "Loading 123 month shard(s)..."
 * sat on for over a minute. Reading a shard locally is a few milliseconds
 * against ~650ms over the network.
 *
 * The count itself is not reducible: `organize` rebuilds `index.sections` from
 * the full set of days, so loading only the months in `--only` would drop every
 * other month's day pages from the index.
 */
const SHARD_READ_CONCURRENCY = 8;

export async function loadAllShards(token: string, index: ArchiveIndexFile): Promise<Map<string, PhotoShard>> {
  const shards = new Map<string, PhotoShard>();
  const months = index.months.map((m) => m.month);
  let next = 0;
  const worker = async () => {
    while (next < months.length) {
      const month = months[next++];
      shards.set(month, await loadShardForReading(token, month));
    }
  };
  await Promise.all(Array.from({ length: Math.min(SHARD_READ_CONCURRENCY, months.length) }, worker));
  return shards;
}
