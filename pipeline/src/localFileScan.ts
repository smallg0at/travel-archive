import { lstat, readdir, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { PhotoRecord } from "@travel-archive/shared";
import { extractExifFile } from "./exif.js";
import { fingerprintFile } from "./localFingerprint.js";
import { localMediaKind } from "./localMediaTypes.js";
import { isMirrorPath } from "./localMirror.js";
import { localPhotoRecord } from "./localRecord.js";
import { resolveCaptureTime } from "./util.js";

const FILE_READ_CONCURRENCY = 2;

export interface LocalFileScanOptions {
  sourceId: string;
  rootPath: string;
  allowlist: string[];
  priorById?: ReadonlyMap<string, PhotoRecord>;
  signal?: AbortSignal;
  ignore?: (relativePath: string) => boolean;
  onProgress?: (progress: { done: number; total: number; relativePath: string }) => void;
}

export interface LocalFileScanResult {
  photos: PhotoRecord[];
  scanned: number;
  undated: number;
  failed: number;
  complete: boolean;
  canPrune: boolean;
  ignoredPaths: string[];
  errors: string[];
}

interface CandidateFile {
  absolutePath: string;
  relativePath: string;
  fileName: string;
  video: boolean;
}

function isInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function monthFromFolders(relativePath: string): string | null {
  const parts = relativePath.split("/");
  for (let i = 0; i < parts.length; i++) {
    const flat = /^(\d{4})-(\d{2})$/.exec(parts[i]);
    if (flat && Number(flat[2]) >= 1 && Number(flat[2]) <= 12) return parts[i];
    if (/^\d{4}$/.test(parts[i]) && i + 1 < parts.length && /^(0[1-9]|1[0-2])$/.test(parts[i + 1])) {
      return `${parts[i]}-${parts[i + 1]}`;
    }
  }
  return null;
}

async function imageDimensions(filePath: string): Promise<{ width: number | null; height: number | null }> {
  try {
    const imported = await import("sharp");
    const metadata = await imported.default(filePath).metadata();
    return { width: metadata.width ?? null, height: metadata.height ?? null };
  } catch {
    // A missing optional decoder leaves dimensions unknown, not the scan broken.
    return { width: null, height: null };
  }
}

async function listCandidates(
  root: string,
  ignore: LocalFileScanOptions["ignore"],
  errors: string[],
  ignoredPaths: string[],
): Promise<CandidateFile[]> {
  const files: CandidateFile[] = [];

  const visit = async (directory: string, relativeDirectory: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      errors.push(`${relativeDirectory || "."}: ${(error as Error).message}`);
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      const rel = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name;
      // The mirror lives beside the photos and is never scanned as media.
      if (isMirrorPath(rel)) continue;
      // Do not follow symlinks or Windows junctions. Their targets may be
      // outside the registered source, or may cause a recursive scan loop.
      // Treat their presence as an incomplete scan so a skipped old record is
      // not mistaken for a deletion.
      if (entry.isSymbolicLink()) {
        errors.push(`${rel}: symbolic links are not traversed`);
        continue;
      }
      if (ignore?.(rel)) {
        ignoredPaths.push(rel);
        continue;
      }
      const absolutePath = resolve(directory, entry.name);
      if (entry.isDirectory()) {
        await visit(absolutePath, rel);
        continue;
      }
      if (!entry.isFile()) continue;

      const kind = localMediaKind(entry.name);
      if (!kind) continue;
      const video = kind === "video";
      files.push({ absolutePath, relativePath: rel, fileName: entry.name, video });
    }
  };

  await visit(root, "");
  return files;
}

async function scanCandidate(
  file: CandidateFile,
  root: string,
  options: LocalFileScanOptions,
): Promise<PhotoRecord | null> {
  const actualPath = await realpath(file.absolutePath);
  if (!isInside(root, actualPath)) throw new Error("resolved path leaves the registered source");

  const before = await stat(actualPath);
  const fingerprint = await fingerprintFile(actualPath);
  const exif = file.video ? { takenAt: null, gps: null } : await extractExifFile(actualPath);
  const dimensions = file.video ? { width: null, height: null } : await imageDimensions(actualPath);
  const after = await stat(actualPath);
  if (before.size !== after.size || before.mtimeMs !== after.mtimeMs) {
    throw new Error("file changed while it was being scanned");
  }

  const createdAt =
    Number.isFinite(before.birthtimeMs) && before.birthtimeMs > 0 ? before.birthtime.toISOString() : null;
  const capture = resolveCaptureTime(file.fileName, exif.takenAt, createdAt);
  const month = capture.takenAt?.slice(0, 7) ?? monthFromFolders(file.relativePath);
  if (!month) return null;

  const snapshot = {
      sourceId: options.sourceId,
      relativePath: file.relativePath,
      fingerprint,
      fileName: file.fileName,
      month,
      takenAt: capture.takenAt,
      dateSource: capture.dateSource,
      timeSuspect: capture.timeSuspect,
      width: dimensions.width,
      height: dimensions.height,
      bytes: after.size,
      gps: exif.gps,
      video: file.video ? { durationMs: null, width: null, height: null, fourCC: null } : null,
    };
  const id = `local:${snapshot.sourceId}:${snapshot.relativePath}`;
  return localPhotoRecord(snapshot, options.allowlist, options.priorById?.get(id));
}

/**
 * Lists and fingerprints one already-resolved source. It never writes archive
 * data; callers may persist additions only after this result is understood,
 * and may prune only when `complete` is true.
 */
export async function scanLocalFiles(options: LocalFileScanOptions): Promise<LocalFileScanResult> {
  const result: LocalFileScanResult = {
    photos: [],
    scanned: 0,
    undated: 0,
    failed: 0,
    complete: true,
    canPrune: false,
    ignoredPaths: [],
    errors: [],
  };
  let root: string;
  try {
    if ((await lstat(options.rootPath)).isSymbolicLink()) {
      throw new Error("registered source root must not be a symbolic link");
    }
    root = await realpath(options.rootPath);
    if (!(await stat(root)).isDirectory()) throw new Error("registered source is not a directory");
  } catch (error) {
    return {
      ...result,
      complete: false,
      failed: 1,
      ignoredPaths: [],
      errors: [`source root: ${(error as Error).message}`],
    };
  }

  const candidates = await listCandidates(root, options.ignore, result.errors, result.ignoredPaths);
  if (result.errors.length) result.complete = false;
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (cursor < candidates.length && !options.signal?.aborted) {
      const file = candidates[cursor++];
      try {
        const record = await scanCandidate(file, root, options);
        if (record) result.photos.push(record);
        else {
          result.undated++;
          result.complete = false;
          result.errors.push(`${file.relativePath}: no recoverable month`);
        }
      } catch (error) {
        result.failed++;
        result.complete = false;
        result.errors.push(`${file.relativePath}: ${(error as Error).message}`);
      } finally {
        result.scanned++;
        options.onProgress?.({ done: result.scanned, total: candidates.length, relativePath: file.relativePath });
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(FILE_READ_CONCURRENCY, candidates.length) }, () => worker()),
  );
  if (options.signal?.aborted) result.complete = false;
  // An empty or partly unindexable source is not enough evidence to clear all
  // its old records. A separate, explicit source-forget action can do that.
  result.canPrune = result.complete && result.scanned > 0 && result.undated === 0;
  return result;
}
