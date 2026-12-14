import type { DateSource, GeoPoint, PhotoRecord, PhotoSourceRef, VideoMeta } from "@travel-archive/shared";
import { isScreenshot, screenshotPolicyFor } from "./screenshots.js";

/** Metadata read from a local file after its path and content have been checked. */
export interface LocalPhotoSnapshot {
  sourceId: string;
  /** Canonical, slash-separated path relative to the registered source root. */
  relativePath: string;
  fingerprint: string;
  fileName: string;
  month: string;
  takenAt: string | null;
  dateSource: DateSource;
  timeSuspect: boolean;
  width: number | null;
  height: number | null;
  bytes: number;
  gps: GeoPoint | null;
  video: VideoMeta | null;
  /** Scanner cache key for incremental runs; absent on pre-cache records. */
  fileMtimeMs?: number;
}

/**
 * Builds a source-namespaced record. Derived work survives only when the exact
 * source file fingerprint is unchanged; matching path or byte length is not
 * enough to carry a caption forward.
 */
export function localPhotoRecord(
  snapshot: LocalPhotoSnapshot,
  allowlist: string[],
  prior?: PhotoRecord,
): PhotoRecord {
  const id = `local:${snapshot.sourceId}:${snapshot.relativePath}`;
  const source: PhotoSourceRef = {
    kind: "local",
    sourceId: snapshot.sourceId,
    relativePath: snapshot.relativePath,
    fingerprint: snapshot.fingerprint,
    ...(snapshot.fileMtimeMs !== undefined ? { fileMtimeMs: snapshot.fileMtimeMs } : {}),
  };
  const unchanged =
    prior?.id === id &&
    prior.source?.kind === "local" &&
    prior.source.sourceId === snapshot.sourceId &&
    prior.source.relativePath === snapshot.relativePath &&
    prior.source.fingerprint === snapshot.fingerprint;

  const fresh: PhotoRecord = {
    id,
    fileName: snapshot.fileName,
    oneDrivePath: "",
    source,
    month: snapshot.month,
    takenAt: snapshot.takenAt,
    dateSource: snapshot.dateSource,
    timeSuspect: snapshot.timeSuspect,
    width: snapshot.width,
    height: snapshot.height,
    bytes: snapshot.bytes,
    video: snapshot.video,
    gps: snapshot.gps,
    place: null,
    gpsSuspect: false,
    duplicateGroupId: null,
    duplicateKind: null,
    isDuplicateRepresentative: false,
    analyzedAt: null,
    contentType: null,
    caption: null,
    tags: [],
    extractedText: null,
    notable: false,
    quality: null,
    visibility: null,
    screenshot: !snapshot.video && isScreenshot(snapshot.fileName) ? screenshotPolicyFor(snapshot.fileName, allowlist) : null,
    sensitive: null,
    inheritedFrom: null,
  };

  if (!unchanged) return fresh;
  return {
    ...fresh,
    place: prior.place,
    placeNames: prior.placeNames,
    near: prior.near,
    analyzedAt: prior.analyzedAt,
    contentType: prior.contentType,
    caption: prior.caption,
    tags: prior.tags,
    extractedText: prior.extractedText,
    notable: prior.notable,
    quality: prior.quality,
    visibility: prior.visibility,
    sensitive: prior.sensitive,
    inheritedFrom: prior.inheritedFrom,
  };
}
