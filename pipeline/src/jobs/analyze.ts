import type {
  AnalyzePlan,
  ArchiveIndexFile,
  JobProgress,
  PhotoRecord,
  PhotoShard,
  TripRecord,
} from "@travel-archive/shared";
import type { CaptionPhotoInput, CaptionResult, CaptionContext } from "../providers/types.js";
import { getAccessToken } from "../auth.js";
import { downloadThumbnailBuffer } from "../graph.js";
import { offlinePlace, placeString, assertGazetteerReady } from "../geocodeOffline.js";
import { getProvider } from "../providers/index.js";
import { env } from "../env.js";
import {
  loadIndex,
  loadIndexForReading,
  loadShard,
  loadShardForReading,
  loadShardForWriting,
  saveIndex,
  saveShard,
} from "../archiveStore.js";
import { mediaTypeFor } from "../util.js";
import { renderCapability } from "../localThumb.js";
import { analysisTargets } from "../duplicates.js";
import { mayBeAnalyzed } from "../screenshots.js";

/**
 * The AI pass, as a callable function rather than a script.
 *
 * The CLI (../analyze.ts) and the job server both run this, which is the point:
 * the awkward parts — the `analyzedAt`-null work queue, per-month shard saves
 * so an interrupt keeps what it finished, the concurrency pool, geocoding
 * rate-limited separately — took real effort to get right, and having two
 * copies of them drift apart would be the obvious way to lose that.
 *
 * Progress goes to a callback instead of `console.log`, so the CLI can print
 * it and the server can stream it to a browser.
 */

/**
 * The caption path saves to the **mirror** per caption and uploads a shard once
 * at its month's end. That split is the whole reason a cancel or a kill no
 * longer discards paid work: the local copy is always current, so the next run
 * resumes from it, and OneDrive sees one upload per month instead of one per
 * caption. (Uploads used to ride a `SAVE_EVERY` counter, which meant a run that
 * ended mid-month had saved nothing at all.)
 */


/**
 * Per photo, measured on this library. Output+thinking ~250. Input was ~1,227
 * at the default image resolution with no context; with the context block and
 * low resolution (gemini.ts, `CAPTION_RESOLUTION`) it measured 628 across 24
 * photos, rounded up here.
 */
export const TOKENS_IN_PER_PHOTO = 640;
export const TOKENS_OUT_PER_PHOTO = 250;

export interface AnalyzeOptions {
  from: string | null;
  to: string | null;
  limit: number;
}

export interface AnalyzeResult {
  analyzed: number;
  failed: number;
  /**
   * No image to send — OneDrive will not render it and this machine could not
   * either. Counted separately so `failed` means "the model or the network let
   * us down", which is the half worth acting on.
   */
  skipped: number;
  /**
   * Of those, the ones skipped only because no `ffmpeg` was found: they are a
   * program install away from working, where the rest are OneDrive's own
   * cached failure and nothing here can fix them. Surfaced in the job message
   * because "40 photos had no thumbnail" hides an action the user could take.
   */
  needsFfmpeg: number;
  inherited: number;
  geocoded: number;
}

export type { AnalyzePlan };

export type ProgressFn = (progress: Partial<JobProgress> & { message?: string }) => void;

/**
 * Range bounds may be a month or a day. Comparing ISO strings by prefix makes
 * both work: "2026-09-01" >= "2026-09" is true, and a `to` of "2026-09-03"
 * must not exclude a photo taken at 14:22 that day, so the upper bound is
 * padded before comparison.
 */
function inRange(takenAt: string | null, from: string | null, to: string | null): boolean {
  if (!takenAt) return false;
  const day = takenAt.slice(0, 10);
  if (from && day < from.slice(0, 10)) return false;
  if (to && day.slice(0, to.length) > to) return false;
  return true;
}

/**
 * The photos this run should pay for, in order. Three filters, each of which
 * exists for its own reason:
 *  - not already analyzed, so re-runs are cheap
 *  - a duplicate representative, so three copies of one file cost one call
 *  - allowed by the screenshot policy, which is what keeps private screenshots
 *    (WeChat, mail, banking) off the wire entirely
 */
export function selectTargets(shard: PhotoShard, opts: AnalyzeOptions): PhotoRecord[] {
  return analysisTargets(Object.values(shard.photos))
    .filter(mayBeAnalyzed)
    .filter((p) => !p.analyzedAt)
    .filter((p) => inRange(p.takenAt, opts.from, opts.to))
    .sort((a, b) => (a.takenAt ?? "").localeCompare(b.takenAt ?? ""));
}

/** Runs `worker` over `items` with a fixed number of workers pulling from a shared cursor. */
export async function pooled<T>(items: T[], limit: number, worker: (item: T) => Promise<void>): Promise<void> {
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const item = items[cursor++];
      await worker(item);
    }
  });
  await Promise.all(runners);
}

/**
 * Copies a representative's description onto the duplicate copies that were
 * never sent to the model. Without this, the siblings would stay uncaptioned
 * forever and the album would show blanks beside a described photo.
 */
export function inheritToDuplicates(shard: PhotoShard, representative: PhotoRecord): number {
  if (!representative.duplicateGroupId) return 0;

  let count = 0;
  for (const photo of Object.values(shard.photos)) {
    if (photo.duplicateGroupId !== representative.duplicateGroupId) continue;
    if (photo.id === representative.id) continue;

    shard.photos[photo.id] = {
      ...photo,
      contentType: representative.contentType,
      caption: representative.caption,
      tags: representative.tags,
      extractedText: representative.extractedText,
      notable: representative.notable,
      quality: representative.quality,
      place: representative.place,
      // The names travel with the place — see scan.ts's merge() for what
      // happens when they do not.
      placeNames: representative.placeNames,
      near: representative.near,
      inheritedFrom: representative.id,
    };
    count++;
  }
  return count;
}

/**
 * Reverse-geocodes after captioning rather than during it. Nominatim's usage
 * policy allows one request a second, which four concurrent workers would
 * breach immediately, so this runs serially over the photos that ended up
 * needing it. The lookup itself caches per ~100m grid cell, so a day spent in
 * one city costs a handful of requests rather than hundreds.
 *
 * Suspect coordinates are skipped: a fix that contradicts the rest of its day
 * would otherwise name the day after a place the user was never in.
 *
 * Scans the **whole shard**, not just the photos this run captioned. Anything
 * that ends this loop early — a cancel, a network failure, a crash — would
 * otherwise strand those photos forever: they now have `analyzedAt` set, so the
 * next run's target selection skips them and nothing ever comes back for their
 * place. Observed exactly that way, cancelling a run mid-flight left 8 photos
 * captioned with no location. Sweeping the shard makes the pass self-healing.
 */
async function geocodePending(
  shard: PhotoShard,
  onProgress: ProgressFn,
  signal?: AbortSignal,
): Promise<number> {
  const needing = Object.values(shard.photos).filter((p) => p.analyzedAt && p.gps && !p.gpsSuspect && !p.place);
  let count = 0;
  for (const [i, photo] of needing.entries()) {
    if (signal?.aborted) break;
    if (i % 20 === 0) onProgress({ phase: "geocoding", done: i, total: needing.length });
    const found = await offlinePlace(photo.gps!);
    if (!found) continue;
    shard.photos[photo.id] = {
      ...shard.photos[photo.id],
      place: placeString(found),
      placeNames: { en: placeString(found, "en"), zh: found.locality.zh ? placeString(found, "zh") : null },
    };
    count++;
  }
  return count;
}

/**
 * What a run would cost, without spending anything. The server exposes this so
 * the app can show a confirmation before starting an hour-long job, and the CLI
 * prints it for the same reason — this is the only step that costs money.
 */
export async function planAnalyze(opts: AnalyzeOptions): Promise<AnalyzePlan> {
  const token = await getAccessToken();
  // Read-only, so it reads the mirror: this is the "what would it cost"
  // button, and it was downloading index.json plus one shard per month in
  // range from OneDrive to answer — 3.3s for a two-month range, 7.2s for nine,
  // and well over a minute for the whole library.
  const index = await loadIndexForReading(token);

  const months = index.months.filter(
    (m) => (!opts.from || m.month >= opts.from.slice(0, 7)) && (!opts.to || m.month <= opts.to.slice(0, 7)),
  );

  const counted: { month: string; count: number }[] = [];
  for (const summary of months) {
    const shard = await loadShardForReading(token, summary.month);
    const count = selectTargets(shard, opts).length;
    if (count > 0) counted.push({ month: summary.month, count });
  }

  // Capped cumulatively, so the per-month breakdown adds up to `total`. Without
  // this a `--limit 2` run reported "2 photo(s) to analyze" above a line
  // reading "2025-04: 25", which is the month's backlog rather than the plan.
  let budget = opts.limit;
  const capped: { month: string; count: number }[] = [];
  for (const m of counted) {
    if (budget <= 0) break;
    const count = Math.min(m.count, budget);
    budget -= count;
    capped.push({ month: m.month, count });
  }

  const total = capped.reduce((n, m) => n + m.count, 0);
  return {
    total,
    months: capped,
    estimatedInputTokens: total * TOKENS_IN_PER_PHOTO,
    estimatedOutputTokens: total * TOKENS_OUT_PER_PHOTO,
  };
}

/** What the caption context reads from the index, gathered once per run. */
export interface ContextSources {
  trips: { name: string; startDate: string; endDate: string }[];
  /** The owner's day notes, by date. */
  notes: Map<string, string>;
}

export function contextSources(index: ArchiveIndexFile): ContextSources {
  const trips = index.sections
    .filter((s): s is TripRecord => s.kind === "trip")
    .map((t) => ({ name: t.name, startDate: t.startDate, endDate: t.endDate }));
  const notes = new Map<string, string>();
  for (const section of index.sections) {
    for (const day of section.days) if (day.note?.trim()) notes.set(day.date, day.note.trim());
  }
  return { trips, notes };
}

/**
 * The camera's clock in words. `takenAt` is that clock read in this machine's
 * zone and stored as an instant (exif.ts), so formatting it back in the same
 * zone returns what the camera showed — on a trip, local time wherever the
 * phone was set. Words rather than an ISO string: "Tuesday … 21:40" says
 * evening, where "2025-01-01T20:40:00.000Z" says nothing a model reliably uses.
 */
const CLOCK = new Intl.DateTimeFormat("en-GB", {
  weekday: "long",
  day: "numeric",
  month: "long",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});
const DATE_ONLY = new Intl.DateTimeFormat("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric" });

/**
 * Where and when this photo was taken, in fields that can name something —
 * see `CaptionContext` for why these and not the town-and-neighbours of the
 * first version.
 *
 * `timeSuspect` photos give the date without the clock. Their day is right and
 * their hour is not (phone clock drift, and filenames that carry a date only),
 * so offering "14:32" would be inventing precision the record does not have.
 */
export function captionContextFor(record: PhotoRecord, sources: ContextSources): CaptionContext | null {
  const day = record.takenAt?.slice(0, 10) ?? null;
  const context: CaptionContext = {
    takenAt: record.takenAt ? (record.timeSuspect ? DATE_ONLY : CLOCK).format(new Date(record.takenAt)) : null,
    trip: day ? (sources.trips.find((t) => t.startDate <= day && day <= t.endDate)?.name ?? null) : null,
    place: record.place ?? null,
    venue: record.near?.venue ?? null,
    street: record.near?.street ?? null,
    dayNote: day ? (sources.notes.get(day) ?? null) : null,
    isVideo: Boolean(record.video),
  };
  return Object.values(context).some(Boolean) ? context : null;
}

/**
 * Looks up the town and the street-level place for photos about to be
 * captioned, so the prompt can carry them — before captioning now, where it
 * used to run after (`geocodePending` is still the sweep for anything missed).
 *
 * Answered from the local gazetteer (geocodeOffline.ts) — no network, ~57µs a
 * photo, so a round of 4,000 is a second rather than the ~40 minutes Nominatim
 * took at the one request a second its policy allows. Street-level detail is
 * no longer looked up at all: it reached 9% of captions and cost a second
 * request per photo.
 *
 * Replaces the records in `shard.photos`; a caller holding the old objects
 * must read them back from the shard.
 */
export async function geocodeBeforeCaptioning(
  shard: PhotoShard,
  targets: PhotoRecord[],
  onProgress: ProgressFn,
  signal?: AbortSignal,
): Promise<number> {
  const needing = targets.filter((t) => {
    const p = shard.photos[t.id];
    return p?.gps && !p.gpsSuspect && !p.place;
  });
  let located = 0;
  for (const [i, target] of needing.entries()) {
    if (signal?.aborted) break;
    if (i % 200 === 0) onProgress({ phase: "geocoding", done: i, total: needing.length });
    const photo = shard.photos[target.id];
    const found = await offlinePlace(photo.gps!);
    if (!found) continue;
    shard.photos[target.id] = {
      ...photo,
      place: placeString(found),
      placeNames: { en: placeString(found, "en"), zh: found.locality.zh ? placeString(found, "zh") : null },
    };
    located++;
  }
  return located;
}

export async function runAnalyze(
  opts: AnalyzeOptions,
  onProgress: ProgressFn,
  signal?: AbortSignal,
): Promise<AnalyzeResult> {
  onProgress({ phase: "signing-in", message: "Signing in..." });
  const token = await getAccessToken();

  // Before planning or spending: every photo that needs a place reads the
  // gazetteer, and a missing copy used to surface mid-run as a bare ENOENT on
  // a file the user has no way to produce.
  await assertGazetteerReady();

  onProgress({ phase: "planning", message: "Loading index..." });
  const index = await loadIndex(token);
  const provider = getProvider();
  if (provider.prepare) await provider.prepare(signal, (message) => onProgress({ message }));
  const sources = contextSources(index);

  const months = index.months.filter(
    (m) => (!opts.from || m.month >= opts.from.slice(0, 7)) && (!opts.to || m.month <= opts.to.slice(0, 7)),
  );

  const plan: { month: string; targets: PhotoRecord[]; shard: PhotoShard }[] = [];
  let budget = opts.limit;
  for (const summary of months) {
    // Stop before loading another shard once the plan already has all the
    // photos `limit` will pay for. A whole-library run with `--limit 2` used to
    // load (and freshness-check) every month before applying the limit.
    if (budget <= 0) break;
    const shard = await loadShardForWriting(token, summary.month);
    const targets = selectTargets(shard, opts);
    if (targets.length) {
      plan.push({ month: summary.month, targets, shard });
      budget -= targets.length;
    }
  }

  const total = Math.min(
    plan.reduce((n, p) => n + p.targets.length, 0),
    opts.limit,
  );

  const result: AnalyzeResult = { analyzed: 0, failed: 0, skipped: 0, needsFfmpeg: 0, inherited: 0, geocoded: 0 };

  if (total === 0) {
    // Still sweep for missing places. The geocode pass is self-healing by
    // design — it looks for any analyzed photo with coordinates and no place —
    // but returning here made it unreachable exactly when it was needed. A
    // photo skipped as `gpsSuspect` during its original run, and later
    // un-flagged by a better outlier rule, has nothing left to caption and so
    // could never acquire a place. That is how an arrival city stayed off the map.
    for (const summary of months) {
      if (signal?.aborted) break;
      const shard = await loadShardForWriting(token, summary.month);
      const found = await geocodePending(shard, onProgress, signal);
      if (found === 0) continue;
      result.geocoded += found;
      await saveShard(token, shard);
      onProgress({ message: `${summary.month}: ${found} place(s) filled in.` });
    }
    onProgress({
      phase: "done",
      done: 0,
      total: 0,
      message:
        result.geocoded > 0
          ? `Nothing to caption; filled in ${result.geocoded} missing place(s).`
          : "Nothing to analyze in that range — already done, or filtered out as duplicates/screenshots.",
    });
    return result;
  }

  onProgress({ message: `Captioning ${env.analyzeConcurrency} at a time.` });
  onProgress({
    phase: "analyzing",
    done: 0,
    total,
    message: `${total} photo(s) across ${plan.length} month(s); ~${((total * TOKENS_IN_PER_PHOTO) / 1e6).toFixed(2)}M input tokens.`,
  });

  for (const { month, targets, shard } of plan) {
    if (result.analyzed >= opts.limit || signal?.aborted) break;
    const batch = targets.slice(0, opts.limit - result.analyzed);
    onProgress({ phase: "analyzing", message: `${month} — ${batch.length} photo(s)` });
    // Before captioning, so the prompt can name the place.
    await geocodeBeforeCaptioning(shard, batch, onProgress, signal);

    const analyzed: PhotoRecord[] = [];

    /** Writes one caption onto the shard and its records, durably. */
    const applyCaption = async (
      s: { record: PhotoRecord; current: PhotoRecord },
      caption: CaptionResult,
    ): Promise<void> => {
      const updated: PhotoRecord = {
        ...s.current,
        analyzedAt: new Date().toISOString(),
        contentType: caption.contentType,
        caption: caption.caption,
        tags: caption.tags,
        extractedText: caption.extractedText,
        notable: caption.notable,
      };
      shard.photos[s.record.id] = updated;
      analyzed.push(updated);
      result.inherited += inheritToDuplicates(shard, updated);
      result.analyzed++;
      // Mirror-only, per caption: this is the real mid-run save. A cancel reads
      // the mirror back on the next run, so work already paid for is never
      // re-sent, and nothing local is lost to a kill. Uploads stay at month
      // boundaries — see the note above.
      await saveShard(token, shard, { upload: false });
      if (result.analyzed % 5 === 0 || result.analyzed === total) {
        onProgress({ phase: "analyzing", done: result.analyzed, total });
      }
    };

    /**
     * One caption call's worth of photos, downloaded and context-resolved.
     * `captionPhotos` sends them in a single request; a provider without it
     * falls back to one at a time. Results come back in order; a slot the model
     * omitted is skipped and its photo is left for the next run.
     */
    const captionChunk = async (records: PhotoRecord[]): Promise<void> => {
      const settled: { record: PhotoRecord; current: PhotoRecord; image: Buffer; context: CaptionPhotoInput["context"] }[] = [];
      for (const record of records) {
        if (signal?.aborted) return;
        try {
          const image = await downloadThumbnailBuffer(token, record.id);
          if (!image) {
            // Not a failure: OneDrive will not render this item (a processing
            // failure it cached years ago — see localThumb.ts), and if the
            // local fallback came back empty the reason is worth naming. A
            // retry would get the same answer either way, so the photo is left
            // for the next run rather than counted against this one.
            result.skipped += 1;
            if (record.video && !(await renderCapability()).ffmpeg) {
              result.needsFfmpeg += 1;
              onProgress({ message: `no poster (ffmpeg not found): ${record.fileName}` });
            } else {
              onProgress({ message: `no thumbnail: ${record.fileName}` });
            }
            continue;
          }
          // The shard's copy, not the target list's: geocoding has since given
          // it a place, which both the prompt and the saved record need.
          const current = shard.photos[record.id] ?? record;
          settled.push({ record, current, image, context: captionContextFor(current, sources) });
        } catch (err) {
          result.failed++;
          onProgress({ message: `failed ${record.fileName}: ${(err as Error).message}` });
        }
      }
      if (settled.length === 0) return;

      if (!provider.captionPhotos) {
        await pooled(settled, env.analyzeConcurrency, async (s) => {
          await applyCaption(
            s,
            await provider.captionPhoto(
              { imageBase64: s.image.toString("base64"), mediaType: mediaTypeFor(s.record.fileName), context: s.context },
              signal,
            ),
          );
        });
        return;
      }

      let captions: (CaptionResult | undefined)[];
      try {
        captions = await provider.captionPhotos(
          settled.map((s) => ({ imageBase64: s.image.toString("base64"), mediaType: mediaTypeFor(s.record.fileName), context: s.context })),
          signal,
        );
      } catch (err) {
        if (signal?.aborted) return;
        result.failed += settled.length;
        onProgress({ message: `batch failed (${settled.length}): ${(err as Error).message}` });
        return;
      }
      for (const [i, s] of settled.entries()) {
        if (signal?.aborted) return;
        if (captions[i]) {
          await applyCaption(s, captions[i]);
        } else {
          // The model returned fewer objects than images. Not a failure of the
          // call — just this photo unanswered — so it is left for the next run
          // rather than counted as one, exactly like an omitted single result.
          result.skipped += 1;
          onProgress({ message: `no caption returned: ${s.record.fileName}` });
        }
      }
    };

    // Chunk within the month so a chunk never mixes shards, and chunks run
    // through the same concurrency pool as the old per-photo path.
    const chunkSize = provider.captionPhotos ? Math.max(1, provider.batchSize ?? 1) : 1;
    const chunks: PhotoRecord[][] = [];
    for (let i = 0; i < batch.length; i += chunkSize) chunks.push(batch.slice(i, i + chunkSize));

    await pooled(chunks, env.analyzeConcurrency, (records) => captionChunk(records));

    if (analyzed.length === 0) continue;

    result.geocoded += await geocodePending(shard, onProgress, signal);

    // Saved even when cancelled — an interrupted run must keep what it paid for.
    onProgress({ phase: "saving", message: `Saving ${month}...` });
    await saveShard(token, shard);

    const summary = index.months.find((m) => m.month === month);
    if (summary) summary.analyzedCount = Object.values(shard.photos).filter((p) => p.analyzedAt).length;
    await saveIndex(token, index);
  }

  onProgress({
    phase: "done",
    done: result.analyzed,
    total,
    message:
      `Analyzed ${result.analyzed} photo(s)` +
      (result.skipped ? `, ${result.skipped} had no thumbnail` : "") +
      (result.needsFfmpeg ? ` — ${result.needsFfmpeg} of those are videos, which need ffmpeg for a frame` : "") +
      (result.failed ? `, ${result.failed} failed` : "") +
      `.`,
  });
  return result;
}
