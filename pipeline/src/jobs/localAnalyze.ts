import { readFile } from "node:fs/promises";
import type { AnalyzePlan, PhotoRecord, PhotoShard } from "@travel-archive/shared";
import { analysisTargets } from "../duplicates.js";
import { env } from "../env.js";
import { assertGazetteerReady } from "../geocodeOffline.js";
import { invalidateThumbs } from "../thumbStore.js";
import { loadLocalIndex, loadLocalShard, saveLocalIndex, saveLocalShard } from "../localArchiveStore.js";
import { resolveLocalPhotoFile } from "../localMedia.js";
import { fingerprintBytes, fingerprintVideoLike } from "../localFingerprint.js";
import { renderCapability, renderImageThumbnail, renderVideoPoster, BOX } from "../localThumb.js";
import { mayBeAnalyzed } from "../screenshots.js";
import { assignLocalDuplicates } from "./localScan.js";
import { buildLocalSearchIndex } from "./localSearchIndex.js";
import { buildLocalHomeIndex } from "./localHomeIndex.js";
import {
  captionContextFor,
  contextSources,
  geocodeBeforeCaptioning,
  inheritToDuplicates,
  pooled,
  TOKENS_IN_PER_PHOTO,
  TOKENS_OUT_PER_PHOTO,
  type ProgressFn,
} from "./analyze.js";
import { getProvider } from "../providers/index.js";
import { isSystemicProviderError } from "../providers/errors.js";
import type { AiProvider, CaptionPhotoInput, CaptionResult } from "../providers/types.js";

/**
 * Consecutive provider-wide failures tolerated before a local analysis stops.
 * Three failed requests in a row (wrong key, endpoint down, model that cannot
 * be loaded) will not fix itself on photo 5,000; stopping after a few photos
 * keeps the failure report readable and leaves the rest for the next run.
 */
const MAX_CONSECUTIVE_PROVIDER_FAILURES = 3;

export interface LocalAnalyzeOptions {
  sourceId: string;
  from?: string | null;
  to?: string | null;
  limit?: number;
}

export interface LocalAnalyzeResult extends Record<string, number> {
  analyzed: number;
  failed: number;
  skipped: number;
  needsFfmpeg: number;
  inherited: number;
  geocoded: number;
  stale: number;
}

export interface LocalAnalyzeDependencies {
  /** Test seam. Production calls use the configured provider only when the job runs. */
  provider?: Pick<AiProvider, "captionPhoto"> & Partial<Pick<AiProvider, "captionPhotos" | "batchSize" | "prepare">>;
  assertGazetteerReady?: () => Promise<void>;
  /** Test seam; defaults to env.analyzeConcurrency (2 for local providers). */
  concurrency?: number;
}

type LocalImage =
  | { kind: "ready"; bytes: Buffer }
  | { kind: "changed"; fingerprint: string }
  | { kind: "missing"; needsFfmpeg: boolean }
  | { kind: "offline"; label: string };

function inRange(takenAt: string | null, from: string | null, to: string | null): boolean {
  if (!takenAt) return false;
  const day = takenAt.slice(0, 10);
  if (from && day < from.slice(0, 10)) return false;
  if (to && day.slice(0, to.length) > to) return false;
  return true;
}

function selectTargets(shard: PhotoShard, sourceId: string, opts: LocalAnalyzeOptions): PhotoRecord[] {
  const sourcePhotos = Object.values(shard.photos).filter(
    (photo) => photo.source?.kind === "local" && photo.source.sourceId === sourceId,
  );
  return analysisTargets(sourcePhotos)
    .filter(mayBeAnalyzed)
    .filter((photo) => !(photo.source?.kind === "local" && photo.source.pendingFingerprint))
    .filter((photo) => !photo.analyzedAt)
    .filter((photo) => inRange(photo.takenAt, opts.from ?? null, opts.to ?? null))
    .sort((a, b) => (a.takenAt ?? "").localeCompare(b.takenAt ?? ""));
}

async function localTargets(
  opts: LocalAnalyzeOptions,
): Promise<{ index: Awaited<ReturnType<typeof loadLocalIndex>>; months: { month: string; targets: PhotoRecord[] }[] }> {
  const index = await loadLocalIndex(opts.sourceId);
  const summaries = index.months.filter(
    (month) =>
      (!opts.from || month.month >= opts.from.slice(0, 7)) &&
      (!opts.to || month.month <= opts.to.slice(0, 7)),
  );
  const months: { month: string; targets: PhotoRecord[] }[] = [];
  for (const summary of summaries) {
    const shard = await loadLocalShard(opts.sourceId, summary.month);
    const targets = selectTargets(shard, opts.sourceId, opts);
    if (targets.length) months.push({ month: summary.month, targets });
  }
  return { index, months };
}

function cappedMonths(
  months: { month: string; targets: PhotoRecord[] }[],
  limit: number,
): { month: string; targets: PhotoRecord[] }[] {
  let budget = Math.max(0, Math.floor(limit));
  const capped: { month: string; targets: PhotoRecord[] }[] = [];
  for (const month of months) {
    if (budget <= 0) break;
    const targets = month.targets.slice(0, budget);
    if (targets.length) capped.push({ month: month.month, targets });
    budget -= targets.length;
  }
  return capped;
}

/** Counts work from `data/local/` only. It never authenticates or calls a provider. */
export async function planLocalAnalyze(opts: LocalAnalyzeOptions): Promise<AnalyzePlan> {
  const { months } = await localTargets(opts);
  const capped = cappedMonths(months, opts.limit ?? Number.MAX_SAFE_INTEGER);
  const total = capped.reduce((sum, month) => sum + month.targets.length, 0);
  return {
    total,
    months: capped.map((month) => ({ month: month.month, count: month.targets.length })),
    estimatedInputTokens: total * TOKENS_IN_PER_PHOTO,
    estimatedOutputTokens: total * TOKENS_OUT_PER_PHOTO,
  };
}

async function prepareImage(photo: PhotoRecord): Promise<LocalImage> {
  if (photo.source?.kind !== "local") return { kind: "missing", needsFfmpeg: false };
  const local = await resolveLocalPhotoFile(photo.id);
  if (local.kind === "offline") return { kind: "offline", label: local.label };
  if (local.kind !== "file") return { kind: "missing", needsFfmpeg: false };

  if (local.mediaKind === "video") {
    const before = await fingerprintVideoLike(local.path, photo.source.fingerprint);
    if (before !== photo.source.fingerprint) return { kind: "changed", fingerprint: before };
    const bytes = await renderVideoPoster(local.path, BOX.large);
    const after = await fingerprintVideoLike(local.path, photo.source.fingerprint);
    if (after !== before) return { kind: "changed", fingerprint: after };
    if (bytes) return { kind: "ready", bytes };
    return { kind: "missing", needsFfmpeg: !(await renderCapability()).ffmpeg };
  }

  const original = await readFile(local.path);
  const fingerprint = fingerprintBytes(original);
  if (fingerprint !== photo.source.fingerprint) return { kind: "changed", fingerprint };
  const bytes = await renderImageThumbnail(original, BOX.large);
  return bytes ? { kind: "ready", bytes } : { kind: "missing", needsFfmpeg: false };
}

function clearStaleDescription(photo: PhotoRecord, pendingFingerprint: string): PhotoRecord {
  if (photo.source?.kind !== "local") return photo;
  return {
    ...photo,
    source: { ...photo.source, pendingFingerprint },
    analyzedAt: null,
    contentType: null,
    caption: null,
    tags: [],
    extractedText: null,
    notable: false,
    quality: null,
    visibility: null,
    place: null,
    placeNames: null,
    near: null,
    gps: null,
    gpsSuspect: false,
    sensitive: null,
    inheritedFrom: null,
    duplicateGroupId: null,
    duplicateKind: null,
    isDuplicateRepresentative: false,
  };
}

/**
 * Describes one registered source and writes every result to local shards.
 * The route requires an explicit confirmation before this function is called,
 * because a cloud provider receives each rendered image.
 */
export async function runLocalAnalyze(
  opts: LocalAnalyzeOptions,
  onProgress: ProgressFn,
  signal?: AbortSignal,
  deps: LocalAnalyzeDependencies = {},
): Promise<LocalAnalyzeResult> {
  onProgress({ phase: "planning", message: `Planning local analysis for ${opts.sourceId}...` });
  await (deps.assertGazetteerReady ?? assertGazetteerReady)();
  const { index, months } = await localTargets(opts);
  const plan = cappedMonths(months, opts.limit ?? Number.MAX_SAFE_INTEGER);
  const total = plan.reduce((sum, month) => sum + month.targets.length, 0);
  const result: LocalAnalyzeResult = { analyzed: 0, failed: 0, skipped: 0, needsFfmpeg: 0, inherited: 0, geocoded: 0, stale: 0 };
  if (total === 0) {
    onProgress({ phase: "done", done: 0, total: 0, message: "Nothing to analyze in this local source." });
    return result;
  }

  const provider = deps.provider ?? getProvider();
  if (provider.prepare) {
    try {
      await provider.prepare(signal, (message) => onProgress({ message }));
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new Error(`Could not prepare the AI provider: ${(error as Error).message}`);
    }
  }
  const sources = contextSources(index);
  const concurrency = Math.max(1, Math.floor(deps.concurrency ?? env.analyzeConcurrency));
  const batchSize = provider.captionPhotos ? Math.max(1, Math.floor(provider.batchSize ?? 1)) : 1;
  let anyChanged = false;
  let sourceOffline = false;
  let fatalError: Error | null = null;
  let consecutiveProviderFailures = 0;
  const noteSystemicFailure = (error: unknown) => {
    consecutiveProviderFailures++;
    if (!fatalError && consecutiveProviderFailures >= MAX_CONSECUTIVE_PROVIDER_FAILURES) {
      fatalError = new Error(
        `Stopped local analysis after ${consecutiveProviderFailures} consecutive provider failures: ${(error as Error).message}`,
      );
    }
  };
  onProgress({
    phase: "analyzing",
    done: 0,
    total,
    message:
      `Analyzing ${total} local photo(s), ${concurrency} request(s) at a time` +
      (batchSize > 1 ? `, up to ${batchSize} photos per request` : "") +
      `; rendered image data goes to the configured AI provider.`,
  });

  for (const { month, targets } of plan) {
    if (signal?.aborted || sourceOffline || fatalError) break;
    let monthChanged = false;
    const shard = await loadLocalShard(opts.sourceId, month);
    const geocoded = await geocodeBeforeCaptioning(shard, targets, onProgress, signal);
    if (geocoded) {
      result.geocoded += geocoded;
      await saveLocalShard(opts.sourceId, shard);
      monthChanged = true;
      anyChanged = true;
    }

    // Provider calls may run in parallel, but shard mutations and writes are
    // serialized so concurrent captions cannot clobber each other's results.
    let shardQueue: Promise<unknown> = Promise.resolve();
    const withShard = <T>(work: () => Promise<T> | T): Promise<T> => {
      const run = shardQueue.then(work);
      shardQueue = run.then(() => undefined, () => undefined);
      return run;
    };

    type Prepared = { current: PhotoRecord; bytes: Buffer; context: CaptionPhotoInput["context"] };
    const acceptCaption = async (entry: Prepared, caption: CaptionResult | undefined) => {
      if (!caption) {
        result.skipped++;
        onProgress({ message: `no caption returned: ${entry.current.fileName}` });
        return;
      }
      let applied = false;
      await withShard(async () => {
        const latest = shard.photos[entry.current.id];
        if (!latest) return;
        const updated: PhotoRecord = {
          ...latest,
          analyzedAt: new Date().toISOString(),
          contentType: caption.contentType,
          caption: caption.caption,
          tags: caption.tags,
          extractedText: caption.extractedText,
          notable: caption.notable,
        };
        shard.photos[entry.current.id] = updated;
        result.inherited += inheritToDuplicates(shard, updated);
        await saveLocalShard(opts.sourceId, shard);
        monthChanged = true;
        anyChanged = true;
        applied = true;
      });
      if (applied) {
        result.analyzed++;
        onProgress({ phase: "analyzing", done: result.analyzed, total });
      }
    };

    // One request's worth of records from the same month: several images go
    // together when the provider supports captionPhotos, just like the shared
    // OneDrive analyze path. Chunks run through the concurrency pool.
    const chunks: PhotoRecord[][] = [];
    for (let i = 0; i < targets.length; i += batchSize) chunks.push(targets.slice(i, i + batchSize));

    await pooled(chunks, concurrency, async (chunk) => {
      if (fatalError || signal?.aborted || sourceOffline) return;
      const settled: Prepared[] = [];
      for (const target of chunk) {
        if (signal?.aborted || sourceOffline) return;
        const current = shard.photos[target.id];
        if (!current) continue;

        let prepared: LocalImage;
        try {
          prepared = await prepareImage(current);
        } catch (error) {
          result.failed++;
          onProgress({ message: `failed ${current.fileName}: ${(error as Error).message}` });
          continue;
        }

        if (prepared.kind === "offline") {
          onProgress({ message: `source offline: ${prepared.label}; connect it and retry.` });
          result.failed++;
          sourceOffline = true;
          return;
        }
        if (prepared.kind === "missing") {
          result.skipped++;
          if (prepared.needsFfmpeg) {
            result.needsFfmpeg++;
            onProgress({ message: `no poster (ffmpeg not found): ${current.fileName}` });
          } else {
            onProgress({ message: `no local preview: ${current.fileName}` });
          }
          continue;
        }
        if (prepared.kind === "changed") {
          await withShard(async () => {
            const latest = shard.photos[current.id];
            if (!latest) return;
            shard.photos[current.id] = clearStaleDescription(latest, prepared.fingerprint);
            assignLocalDuplicates(Object.values(shard.photos));
            await invalidateThumbs(current.id);
            await saveLocalShard(opts.sourceId, shard);
            monthChanged = true;
            anyChanged = true;
          });
          result.stale++;
          result.skipped++;
          onProgress({ message: `file changed since scan: ${current.fileName}; rescan before analyzing it.` });
          continue;
        }
        if (signal?.aborted || sourceOffline) return;
        settled.push({
          current,
          bytes: prepared.bytes,
          context: captionContextFor(shard.photos[current.id] ?? current, sources),
        });
      }
      if (settled.length === 0) return;

      const batchCaption = provider.captionPhotos;
      const inputFor = (entry: Prepared): CaptionPhotoInput => ({
        imageBase64: entry.bytes.toString("base64"),
        mediaType: "image/jpeg",
        context: entry.context,
      });
      let captions: (CaptionResult | undefined)[] | null = null;

      if (batchCaption) {
        try {
          captions = await batchCaption(settled.map(inputFor), signal);
          if (signal?.aborted) return;
          if (!Array.isArray(captions) || captions.length === 0) {
            throw new Error("provider returned no captions for the batch");
          }
          consecutiveProviderFailures = 0;
        } catch (error) {
          if (signal?.aborted) return;
          if (isSystemicProviderError(error)) {
            result.failed += settled.length;
            onProgress({ message: `batch failed (${settled.length}): ${(error as Error).message}` });
            noteSystemicFailure(error);
            return;
          }
          // A request-level rejection of the batch should not lose the whole
          // group: retry each photo alone so only the bad image fails.
          onProgress({
            message: `batch of ${settled.length} failed (${(error as Error).message}); retrying one photo at a time`,
          });
          captions = null;
        }
      }

      if (captions === null) {
        captions = [];
        for (const entry of settled) {
          if (signal?.aborted || sourceOffline || fatalError) return;
          try {
            const caption = await provider.captionPhoto(inputFor(entry), signal);
            captions.push(caption);
            consecutiveProviderFailures = 0;
          } catch (error) {
            if (signal?.aborted) return;
            captions.push(undefined);
            result.failed++;
            onProgress({ message: `failed ${entry.current.fileName}: ${(error as Error).message}` });
            if (isSystemicProviderError(error)) {
              noteSystemicFailure(error);
              if (fatalError) return;
            }
          }
        }
      }

      for (const [i, entry] of settled.entries()) {
        if (signal?.aborted || sourceOffline) return;
        await acceptCaption(entry, captions[i]);
      }
    });

    if (monthChanged) {
      const summary = index.months.find((entry) => entry.month === month);
      if (summary) summary.analyzedCount = Object.values(shard.photos).filter((photo) => photo.analyzedAt).length;
      await saveLocalIndex(opts.sourceId, index);
    }
    if (fatalError) break;
  }

  if (anyChanged) {
    await buildLocalSearchIndex(opts.sourceId, onProgress);
    await buildLocalHomeIndex(opts.sourceId, onProgress);
  }
  const fatal = fatalError as Error | null;
  if (fatal) {
    onProgress({ message: fatal.message });
    throw fatal;
  }
  onProgress({
    phase: signal?.aborted ? "cancelled" : "done",
    done: result.analyzed,
    total,
    message:
      `Analyzed ${result.analyzed} local photo(s)` +
      (result.stale ? `, ${result.stale} changed since scan and need rescanning` : "") +
      (result.skipped ? `, ${result.skipped} skipped` : "") +
      (result.failed ? `, ${result.failed} failed` : "") +
      `. Local results stayed under data/local/.`,
  });
  return result;
}
