import type { ArchiveIndexFile, HomeIndexFile, PhotoShard, SearchIndexFile } from "@travel-archive/shared";
import { DEFAULT_METADATA_FOLDER, SCHEMA_VERSION } from "@travel-archive/shared";
import { getAccessToken, TokenRenewalError } from "./msAuth";
import { GRAPH_BYTES_TIMEOUT_MS, graphFetch } from "./graphHttp";
import { hasJobServer, isLocalMachine } from "./backend";
import { canReadGraphDirect } from "./metadataAccess";
import { fetchLocalArchiveFile, localArchiveJson } from "./backend";
import type { TranslationFile } from "@travel-archive/shared";
import {
  contentLanguage,
  translatedMonths,
  useAllSourceIndexTranslations,
  useIndexTranslations,
  useMonthTranslations,
  useSourceMonthTranslations,
} from "./contentLang";
import { currentArchiveSource, currentArchiveSourceKey } from "./archiveSource";

/**
 * Archive metadata is read straight from OneDrive at runtime, not bundled.
 *
 * The app already holds a Files.Read token to fetch photo bytes, so the
 * index and shards ride the same mechanism — which means a pipeline run
 * shows up in the app immediately, with no rebuild and no `cap sync`. It
 * also keeps the app bundle flat: only the month you actually open gets
 * downloaded, rather than a single multi-megabyte archive.json shipping
 * inside the binary.
 */

const GRAPH_BASE = "https://graph.microsoft.com/v1.0";
const METADATA_FOLDER = import.meta.env.VITE_ONEDRIVE_METADATA_FOLDER || DEFAULT_METADATA_FOLDER;

export class SignInRequiredError extends Error {
  constructor() {
    super("SIGN_IN_REQUIRED");
  }
}

/**
 * This device reads the archive through the local job server, and the server
 * did not answer. The message is kept as a type so a view can report it as
 * itself — reporting it as "nothing to search yet" would send the reader to go
 * run Analyze while their archive sits full of text on a machine that is off.
 */
export class ServerUnavailableError extends Error {
  constructor(fileName: string) {
    super(
      `The archive server at ${location.hostname} did not answer for ${fileName}. ` +
        `This device reads the archive through it, so it has to be running.`,
    );
  }
}

const MAX_ATTEMPTS = 3;
const DEFAULT_BACKOFF_MS = 5000;

/**
 * Whether an error means "this reader is signed out" — no account, or MSAL
 * saying the session is unusable and interactive sign-in is needed.
 *
 * **Deliberately narrow.** A renewal that merely *failed* — a renewal iframe
 * that timed out, a throttled endpoint, no network — is `TokenRenewalError`,
 * and the code that produced it (`fetchMetadataJson`'s "could not renew") is
 * explicit that signing in again would not help. Telling a reader who is still
 * signed in to sign in again sends them to do something pointless: it did,
 * exactly that, on the phone while the account was perfectly fine. Those
 * failures are a "try again", which is what `ui.search.retry` says.
 */
export function needsSignIn(err: unknown): boolean {
  return err instanceof SignInRequiredError;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Graph throttles this app in normal use — browsing a large month issues
 * enough thumbnail lookups to earn a 429, and the penalty applies to the
 * whole app, metadata reads included. So an index or shard fetch that lands
 * during a penalty window has to wait it out rather than surfacing "failed to
 * load archive" over what is really just backpressure.
 */
async function fetchMetadataJson<T>(fileName: string, localPath: string): Promise<T | null> {
  const source = currentArchiveSource();
  if (source.kind !== "onedrive") {
    const path = `local/view/${localPath}?source=${encodeURIComponent(currentArchiveSourceKey())}`;
    const result = await fetchLocalArchiveFile<T>(path);
    if (!result.reachable) throw new ServerUnavailableError(fileName);
    return result.data;
  }

  // The local server keeps a byte-identical mirror of everything the pipeline
  // writes, so ask it first. `index.json` is 2.4MB and blocks the whole render
  // — the months a trip spans are unknown until it arrives — and over Graph it
  // measured between 1,237ms and 3,289ms against a few ms from disk.
  //
  // Tried before the health check rather than after, because loadIndex runs
  // first: an absent server refuses the connection immediately, which is the
  // phone's normal path and costs nothing.
  const local = await localArchiveJson<T>(localPath);
  if (local) return local;

  // Another machine has no way to read this from OneDrive: MSAL cannot
  // initialise without `crypto.subtle`, which `http://192.168.x.y` does not
  // have, so the attempt would fail as `crypto_nonexistent` rather than as a
  // sign-in prompt. Say the true thing instead — the server this page came from
  // is the only source, and it is not answering.
  if (!canReadGraphDirect(isLocalMachine, hasJobServer)) {
    throw new ServerUnavailableError(fileName);
  }

  const path = encodeURI(`${METADATA_FOLDER}/${fileName}`);

  for (let attempt = 1; ; attempt++) {
    let token: string;
    try {
      token = await getAccessToken();
    } catch (err) {
      // A renewal that failed for a reason a sign-in cannot fix gets the same
      // one more try as a throttled Graph — a renewal iframe that timed out
      // usually succeeds on the next attempt — and then reads as a failed
      // load. Saying "your session has expired" to a reader whose session is
      // fine sends them to sign in again for nothing.
      if (!(err instanceof TokenRenewalError)) throw new SignInRequiredError();
      if (attempt < MAX_ATTEMPTS) {
        await sleep(DEFAULT_BACKOFF_MS * attempt);
        continue;
      }
      throw new Error(`Failed to load ${fileName}: could not renew the Microsoft token`);
    }

    // The download this bounds is index.json — 3.7MB and the whole first
    // screen — and a stalled connection used to be able to hold it until the
    // browser's own multi-minute TCP give-up. Bounded now, like every Graph
    // fetch (graphHttp.ts).
    const res = await graphFetch(`${GRAPH_BASE}/me/drive/root:/${path}:/content`, token, GRAPH_BYTES_TIMEOUT_MS);

    if (res.status === 404) return null;
    if (res.ok) return (await res.json()) as T;

    if ((res.status === 429 || res.status === 503) && attempt < MAX_ATTEMPTS) {
      const after = Number(res.headers.get("Retry-After"));
      await sleep(Number.isFinite(after) && after > 0 ? after * 1000 : DEFAULT_BACKOFF_MS * attempt);
      continue;
    }
    throw new Error(`Failed to load ${fileName}: ${res.status} ${res.statusText}`);
  }
}

/**
 * Any metadata file from the archive, read the way every other one is read.
 *
 * The local mirror first, then OneDrive — the same order `index.json` and the
 * shards use, and the same reason: a file the pipeline has already written is
 * on the disk, and asking OneDrive for it again costs a round trip.
 *
 * Exported because the archive now holds a file that is not JSON in the usual
 * sense — the encrypted screenshot descriptions — and the reader needs it
 * through exactly the same path as everything else, so that the phone (no
 * server) and the desktop (server, mirror) read it identically.
 */
export function loadMetadataFile<T>(fileName: string, localPath: string): Promise<T | null> {
  return fetchMetadataJson<T>(fileName, localPath);
}

/**
 * Held for the session, like the shards.
 *
 * It used to be fetched on every call, and the album, the home page and search
 * each call it: 34ms from the mirror, but on a phone a second 3.7MB Graph
 * download the first time anyone searched. Every reload after a job goes
 * through `loadAndRender`, which forgets it first — see `forgetIndex`.
 */
let indexPromise: Promise<ArchiveIndexFile> | null = null;

/** Where `index.json` is read from when the Graph fetch cannot be made; null for the plain fetch. */
let indexFallback: (() => Promise<ArchiveIndexFile | null>) | null = null;

/**
 * A layer that keeps its own copy of `index.json` for when there is no
 * signal. The phone does — see `mobile/cache.ts` — and without it the archive
 * it painted from at launch was unreadable by anything that asks `loadIndex`
 * directly (the search box, for one), so search failed offline even though the
 * data was in hand.
 */
export function setIndexFallback(fallback: (() => Promise<ArchiveIndexFile | null>) | null): void {
  indexFallback = fallback;
}

export function loadIndex(): Promise<ArchiveIndexFile> {
  if (!indexPromise) {
    const pending = fetchIndex();
    indexPromise = pending;
    // A failure is not kept: the usual one is "sign in first", and caching it
    // would make signing in change nothing until a reload.
    pending.catch(() => {
      if (indexPromise === pending) indexPromise = null;
    });
  }
  return indexPromise;
}

/** After a job, or anything else that rewrote the archive: the next read fetches again. */
export function forgetIndex(): void {
  indexPromise = null;
}

async function fetchIndex(): Promise<ArchiveIndexFile> {
  let index: ArchiveIndexFile | null;
  try {
    index = await fetchMetadataJson<ArchiveIndexFile>("index.json", "index");
  } catch (err) {
    // A layer that keeps its own copy — the phone does (mobile/cache.ts). No
    // signal is not the same as no archive: the copy it painted from at launch
    // is right here, and search cannot ask any question without an index.
    const kept = indexFallback ? await indexFallback().catch(() => null) : null;
    if (!kept) throw err;
    index = kept;
  }
  if (!index) {
    throw new Error(
      `No index.json in OneDrive:/${METADATA_FOLDER}. Run "npm run --workspace pipeline scan" to build it.`,
    );
  }
  if (index.schemaVersion !== SCHEMA_VERSION) {
    throw new Error(
      `Archive is schema v${index.schemaVersion} but this app expects v${SCHEMA_VERSION}. Re-run the pipeline.`,
    );
  }
  return index;
}

// Shards are held for the session so flipping back to a month tab is
// instant. They're a few hundred KB each; a browsing session touches a
// handful, so there's no need for eviction at this scale.
const shardCache = new Map<string, Promise<PhotoShard>>();

/**
 * Drops cached months so the next read sees what the server just wrote.
 *
 * The cache is what makes flipping between month tabs instant, and it is also
 * why a change written through the server does not show: reloading re-fetches
 * `index.json`, but a photo record lives in its month *shard*, which is still
 * the copy held from earlier in the session. Correcting a photo's time and
 * watching the old time stay put is that cache, not a failed write.
 *
 * Called with the months a write actually touched, rather than clearing the
 * lot, so a correction in one month does not throw away every other month a
 * long browsing session has loaded.
 */
export function forgetAllMonths(): void {
  shardCache.clear();
  translationCache.clear();
}

/**
 * Drops these months' cached shards. `forgetAllMonths` above is the same for a
 * job that does not report which months it touched — a batch collect writes
 * captions into thirty at once, and without this the reload after it fetched a
 * fresh index but kept serving the uncaptioned shards until a page refresh.
 */
export function forgetMonths(months: string[]): void {
  const sourceKey = currentArchiveSourceKey();
  for (const month of months) {
    shardCache.delete(month);
    translationCache.delete(`${sourceKey}:${month}`);
  }
}

/**
 * The archive's searchable text (see pipeline/src/jobs/searchIndex.ts).
 *
 * ~5MB for 27,000 photos, fetched once and kept for the session: search is
 * typed at, and a fetch per keystroke — or even per visit — would make it
 * useless. Null when the archive has never been organized, which is not an
 * error: the search view says so rather than throwing.
 */
let searchIndex: Promise<SearchIndexFile | null> | null = null;

/** Where `search.json` comes from when a layer keeps its own copy; null for the plain Graph fetch. */
let searchIndexSource: (() => Promise<SearchIndexFile | null>) | null = null;
export function loadSearchIndex(): Promise<SearchIndexFile | null> {
  if (searchIndex) return searchIndex;
  const load = searchIndexSource ?? (() => fetchMetadataJson<SearchIndexFile>("search.json", "search"));
  // Everything is propagated rather than swallowed. `fetchMetadataJson` returns
  // null only for a missing file — "never organized", which is the one thing
  // worth calling a wrong answer; a failure to fetch has a *cause* the view can
  // name (signed out, offline, this server down, or "not right now"), and
  // every one of those was being reported as "run Analyze first".
  const pending = load();
  searchIndex = pending;
  // A rejection is not kept: the usual cause is a token that failed to renew,
  // and a retry after signing in has to reach this promise again.
  pending.catch(() => {
    if (searchIndex === pending) searchIndex = null;
  });
  return searchIndex;
}

/**
 * A layer that keeps its own copy of `search.json`.
 *
 * The phone does — see `mobile/cache.ts`: the file is 6.5MB over Graph, and a
 * reader who opens Search on a phone wants the answer in milliseconds and with
 * no signal, not a download that costs the same as the photo bytes they came
 * for. Set before the view mounts; nothing else changes.
 */
export function setSearchIndexSource(source: (() => Promise<SearchIndexFile | null>) | null): void {
  searchIndexSource = source;
}

/** After a job that rewrote captions or summaries. */
export function forgetSearchIndex(): void {
  searchIndex = null;
}

/**
 * Where the library has been (see pipeline/src/jobs/homeIndex.ts).
 *
 * ~100KB for 515 places, so unlike the search index this is cheap enough to
 * fetch whenever the home page opens; it is cached for the session anyway
 * because returning to the home page is the common move.
 */
let homeIndex: Promise<HomeIndexFile | null> | null = null;

export function loadHomeIndex(): Promise<HomeIndexFile | null> {
  homeIndex ??= fetchMetadataJson<HomeIndexFile>("home.json", "home").catch(() => null);
  return homeIndex;
}

/** After a job that moved photos or re-placed them. */
export function forgetHomeIndex(): void {
  homeIndex = null;
}

/** Where a day lives and what it says, from the index the app already holds. */
export interface DayMeta {
  place: string | null;
  summary: string | null;
  /** The page that holds this day, for opening it. */
  section: { kind: "trip" | "month"; id: string } | null;
}

/**
 * Lives here rather than in a view because search and the home page both ask
 * it, and neither should have to import the other to find out where a date
 * belongs.
 */
export function dayMeta(index: ArchiveIndexFile, date: string): DayMeta {
  for (const section of index.sections) {
    const day = section.days.find((d) => d.date === date);
    if (day) {
      return {
        place: day.place,
        summary: day.summary,
        // A month section's id is "month-2026-04", but the nav — which is what
        // opening a day clicks — keys month rows by "2026-04". Passing the
        // section id through meant every ordinary day in search, by heading or
        // by thumbnail, clicked a row that did not exist and did nothing; only
        // trip days, whose ids do match, ever opened.
        section:
          section.kind === "trip" ? { kind: "trip", id: section.id } : { kind: "month", id: date.slice(0, 7) },
      };
    }
  }
  // A day newer than the last organize belongs to no section yet — 2026-09-17
  // did, the day after a sync — but its month page is built from the shard,
  // not from sections, so the day is there to open. Without this, search
  // listed it and clicking it did nothing.
  return { place: null, summary: null, section: /^\d{4}-\d{2}/.test(date) ? { kind: "month", id: date.slice(0, 7) } : null };
}

/**
 * The second language's day and trip text, when the reader has chosen one.
 *
 * Loaded beside `index.json`, and again on every reload of it: a translate run
 * ends in exactly that reload, and the month caption files are dropped with it
 * so they are fetched fresh too. Missing is fine — the page shows the original.
 */
export async function loadContentTranslations(): Promise<void> {
  translationCache.clear();
  const lang = contentLanguage();
  if (lang === "en") {
    if (currentArchiveSource().kind === "all") useAllSourceIndexTranslations(null, {});
    else useIndexTranslations(null);
    return;
  }
  if (currentArchiveSource().kind === "all") {
    const view = await fetchMetadataJson<{ onedrive: TranslationFile | null; locals: Record<string, TranslationFile> }>(
      `i18n/${lang}/index.json`,
      `i18n/${lang}/index`,
    ).catch(() => null);
    useAllSourceIndexTranslations(view?.onedrive ?? null, view?.locals ?? {});
    return;
  }
  const file = await fetchMetadataJson<TranslationFile>(`i18n/${lang}/index.json`, `i18n/${lang}/index`).catch(
    () => null,
  );
  useIndexTranslations(file);
}

const translationCache = new Map<string, Promise<void>>();

/**
 * A month's captions in the reader's language. Only for months the language's
 * index lists: asking for the others would fall through to OneDrive for a file
 * that does not exist, once per month opened.
 */
function loadMonthTranslations(month: string): Promise<void> {
  const lang = contentLanguage();
  if (lang === "en" || !translatedMonths().includes(month)) return Promise.resolve();
  const sourceKey = currentArchiveSourceKey();
  const cacheKey = `${sourceKey}:${month}`;
  const cached = translationCache.get(cacheKey);
  if (cached) return cached;
  const pending =
    currentArchiveSource().kind === "all"
      ? fetchMetadataJson<{ onedrive: TranslationFile | null; locals: Record<string, TranslationFile> }>(
          `i18n/${lang}/photos/${month}.json`,
          `i18n/${lang}/shard/${month}`,
        ).then((view) => {
          useSourceMonthTranslations("onedrive", month, view?.onedrive ?? null);
          for (const [sourceId, file] of Object.entries(view?.locals ?? {})) {
            useSourceMonthTranslations(`local:${sourceId}`, month, file);
          }
        })
      : fetchMetadataJson<TranslationFile>(`i18n/${lang}/photos/${month}.json`, `i18n/${lang}/shard/${month}`)
          .then((file) => useMonthTranslations(month, file));
  const handled = pending
    .catch(() => {
      // Untranslated captions are a fine fallback; try again next time.
      translationCache.delete(cacheKey);
    });
  translationCache.set(cacheKey, handled);
  return handled;
}

/** A month's photos, with their captions in the reader's language when there are any. */
export function loadMonth(month: string): Promise<PhotoShard> {
  return Promise.all([loadShardFile(month), loadMonthTranslations(month)]).then(([shard]) => shard);
}

function loadShardFile(month: string): Promise<PhotoShard> {
  const cached = shardCache.get(month);
  if (cached) return cached;

  const pending = fetchMetadataJson<PhotoShard>(`photos/${month}.json`, `shard/${month}`).then(
    (shard) => shard ?? { month, generatedAt: "", photos: {} },
  );
  // Don't cache a rejection — a shard that failed because the token had
  // expired should be retried after the user signs back in.
  pending.catch(() => shardCache.delete(month));
  shardCache.set(month, pending);
  return pending;
}
