import type { ArchiveIndexFile, MonthSummary, PhotoRecord, PhotoShard } from "@travel-archive/shared";
import { analysisTargets, assignDuplicates } from "../duplicates.js";
import { flagGpsOutliersByDay } from "../geo.js";
import { formatMonthLabel } from "../util.js";
import { loadScreenshotAllowlist, mayBeAnalyzed } from "../screenshots.js";
import { invalidateThumbs } from "../thumbStore.js";
import {
  emptyLocalShard,
  loadLocalIndex,
  loadLocalShard,
  saveLocalIndex,
  saveLocalShard,
} from "../localArchiveStore.js";
import { scanLocalFiles, type LocalFileScanResult, type LocalScanMode } from "../localFileScan.js";
import { buildLocalHomeIndex } from "./localHomeIndex.js";
import { mirrorLocalArchive } from "../localMirror.js";
import type { ProgressFn } from "./analyze.js";

export interface LocalScanSource {
  sourceId: string;
  label: string;
  rootPath: string;
  /** Defaults to full for direct callers; the HTTP route defaults to incremental. */
  mode?: LocalScanMode;
  ignore?: (relativePath: string) => boolean;
}

export interface LocalScanResult extends Record<string, number> {
  scanned: number;
  indexed: number;
  removed: number;
  undated: number;
  failed: number;
  months: number;
}

export interface LocalScanOutcome {
  result: LocalScanResult;
  complete: boolean;
  canPrune: boolean;
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stable(object[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function summarize(shard: PhotoShard): MonthSummary {
  const photos = Object.values(shard.photos);
  const sorted = [...photos].sort((a, b) => (a.takenAt ?? "").localeCompare(b.takenAt ?? ""));
  return {
    month: shard.month,
    label: formatMonthLabel(shard.month),
    photoCount: photos.length,
    representativeCount: analysisTargets(photos).filter(mayBeAnalyzed).length,
    analyzedCount: photos.filter((photo) => photo.analyzedAt).length,
    coverPhotoId: sorted[0]?.id ?? null,
  };
}

export function assignLocalDuplicates(photos: PhotoRecord[]): void {
  const bySource = new Map<string, PhotoRecord[]>();
  for (const photo of photos) {
    const sourceId = photo.source?.kind === "local" ? photo.source.sourceId : "legacy";
    const group = bySource.get(sourceId) ?? [];
    group.push(photo);
    bySource.set(sourceId, group);
  }
  for (const group of bySource.values()) assignDuplicates(group);
}

/**
 * Scans one resolved local source into the isolated local store.
 *
 * This function does not resolve or discover mounts and never runs by itself:
 * the caller must pass a source already resolved from the local registry after
 * an explicit scan request.
 */
export async function runLocalScan(
  source: LocalScanSource,
  onProgress: ProgressFn,
  signal?: AbortSignal,
): Promise<LocalScanOutcome> {
  onProgress({ phase: "loading", message: `Loading local index for ${source.label}...` });
  const index = await loadLocalIndex(source.sourceId);
  const priorShards = new Map<string, PhotoShard>();
  const priorById = new Map<string, PhotoRecord>();

  for (const summary of index.months) {
    const shard = await loadLocalShard(source.sourceId, summary.month);
    priorShards.set(summary.month, shard);
    for (const [id, photo] of Object.entries(shard.photos)) priorById.set(id, photo);
  }

  const allowlist = await loadScreenshotAllowlist();
  const mode: LocalScanMode = source.mode ?? "full";
  onProgress({
    phase: "listing",
    message: `Scanning local source ${source.label} (${mode === "incremental" ? "incremental: unchanged files are reused by size and modification time" : "full: every file is fingerprinted again"})...`,
  });
  const scan: LocalFileScanResult = await scanLocalFiles({
    sourceId: source.sourceId,
    rootPath: source.rootPath,
    allowlist,
    ignore: source.ignore,
    priorById,
    scanMode: mode,
    signal,
    onProgress: ({ done, total, relativePath }) =>
      onProgress({ phase: "listing", done, total, message: `[${done}/${total}] ${relativePath}` }),
  });

  for (const photo of scan.photos) {
    const prior = priorById.get(photo.id);
    if (
      prior?.source?.kind === "local" &&
      photo.source?.kind === "local" &&
      prior.source.fingerprint !== photo.source.fingerprint
    ) {
      await invalidateThumbs(photo.id);
    }
  }

  const freshById = new Map(scan.photos.map((photo) => [photo.id, photo] as const));
  const freshByMonth = new Map<string, PhotoRecord[]>();
  for (const photo of scan.photos) {
    const list = freshByMonth.get(photo.month) ?? [];
    list.push(photo);
    freshByMonth.set(photo.month, list);
  }

  const summaries = new Map(index.months.map((month) => [month.month, month] as const));
  let removed = 0;
  let changed = false;

  onProgress({
    phase: "saving",
    done: 0,
    total: freshByMonth.size,
    message: scan.canPrune
      ? `Saving local source ${source.label}...`
      : `Saving additions only; scan was incomplete or empty, so existing records are protected.`,
  });

  // Persist current locations before pruning old ones. If a capture date moved
  // a record to another month and a later write fails, this ordering leaves a
  // duplicate temporarily rather than losing the only copy.
  for (const [i, month] of [...freshByMonth.keys()].sort().entries()) {
    if (signal?.aborted) break;
    const shard = priorShards.get(month) ?? (await loadLocalShard(source.sourceId, month)) ?? emptyLocalShard(month);
    const before = stable(shard.photos);
    for (const photo of freshByMonth.get(month) ?? []) shard.photos[photo.id] = photo;
    const photos = Object.values(shard.photos);
    // Both are derived from the current shard; neither is carried across a
    // source scan or allowed to affect the OneDrive store.
    assignLocalDuplicates(photos);
    flagGpsOutliersByDay(photos);

    if (stable(shard.photos) === before) {
      summaries.set(month, summarize(shard));
      continue;
    }

    await saveLocalShard(source.sourceId, shard);
    summaries.set(month, summarize(shard));
    changed = true;
    onProgress({
      phase: "saving",
      done: i + 1,
      total: freshByMonth.size,
      message: `Wrote local ${month}`,
    });
  }

  if (scan.canPrune && !signal?.aborted) {
    const oldMonths = index.months.map((month) => month.month);
    for (const month of oldMonths) {
      const shard = priorShards.get(month);
      if (!shard) continue;
      const before = stable(shard.photos);
      for (const [id, photo] of Object.entries(shard.photos)) {
        if (photo.source?.kind !== "local" || photo.source.sourceId !== source.sourceId) continue;
        if (
          scan.ignoredPaths.some(
            (ignored) => photo.source?.kind === "local" &&
              (photo.source.relativePath === ignored || photo.source.relativePath.startsWith(`${ignored}/`)),
          )
        ) {
          continue;
        }
        const fresh = freshById.get(id);
        if (!fresh || fresh.month !== month) {
          delete shard.photos[id];
          removed++;
        }
      }
      if (stable(shard.photos) === before) continue;
      const photos = Object.values(shard.photos);
      assignLocalDuplicates(photos);
      flagGpsOutliersByDay(photos);
      await saveLocalShard(source.sourceId, shard);
      summaries.set(month, summarize(shard));
      changed = true;
    }
  }

  if (signal?.aborted) {
    onProgress({ phase: "cancelled", message: "Cancelled while saving; already written local months remain intact." });
  }

  const nextIndex: ArchiveIndexFile = {
    ...index,
    months: [...summaries.values()].filter((month) => month.photoCount > 0).sort((a, b) => a.month.localeCompare(b.month)),
  };
  const indexChanged = stable(nextIndex.months) !== stable(index.months) || changed;
  if (indexChanged) {
    await saveLocalIndex(source.sourceId, nextIndex);
  }
  await buildLocalHomeIndex(source.sourceId, onProgress);
  // Backfill the source-folder mirror on a full scan, first enable/recovery;
  // incremental runs changed months are already mirrored by each store save.
  if (!signal?.aborted) await mirrorLocalArchive(source.sourceId, { force: mode === "full" });

  onProgress({
    phase: "done",
    done: scan.scanned,
    total: scan.scanned,
    message:
      `Scanned ${scan.scanned} local media file(s); indexed ${scan.photos.length}` +
      (removed ? `, removed ${removed} missing record(s)` : "") +
      (scan.undated ? `, skipped ${scan.undated} without a month` : "") +
      (scan.failed ? `, ${scan.failed} failed` : "") +
      (scan.canPrune ? "." : ". Existing records were kept because the scan was not safe to prune."),
  });

  return {
    result: {
      scanned: scan.scanned,
      indexed: scan.photos.length,
      removed,
      undated: scan.undated,
      failed: scan.failed,
      months: nextIndex.months.length,
    },
    complete: scan.complete,
    canPrune: scan.canPrune,
  };
}
