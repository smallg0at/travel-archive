import { lstat, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import {
  isSourceId,
  defaultRegistryPath,
  normalizeRelativeDir,
  readRegistry,
  resolveSource,
  type LocalSourceRegistration,
  type SourceLocation,
  type SourceResolution,
} from "./localSources.js";
import { enumerateVolumeRoots } from "./localVolumes.js";
import { localMediaKind } from "./localMediaTypes.js";

const ROOTS_TTL_MS = 5_000;

export type LocalPhotoId =
  | { kind: "not-local" }
  | { kind: "invalid"; reason: string }
  | { kind: "local"; sourceId: string; relativePath: string };

export type LocalFileResolution =
  | {
      kind: "file";
      sourceId: string;
      label: string;
      relativePath: string;
      path: string;
      mediaKind: "image" | "video";
    }
  | { kind: "offline"; sourceId: string; label: string; reason: string; detail: string | null }
  | { kind: "missing"; sourceId: string; label: string; relativePath: string }
  | { kind: "invalid"; sourceId: string; label: string; reason: string };

let registryCache: { path: string; until: number; sources: LocalSourceRegistration[] } | null = null;
let volumeRootsCache: { until: number; promise: Promise<string[]> } | null = null;

/** Call after a registry mutation or a successful mount resolution. */
export function invalidateLocalMediaCache(): void {
  registryCache = null;
  volumeRootsCache = null;
}

export function parseLocalPhotoId(id: string): LocalPhotoId {
  if (!id.startsWith("local:")) return { kind: "not-local" };
  const separator = id.indexOf(":", "local:".length);
  if (separator < 0) return { kind: "invalid", reason: "missing relative path" };
  const sourceId = id.slice("local:".length, separator);
  const relativePath = id.slice(separator + 1);
  if (!isSourceId(sourceId)) return { kind: "invalid", reason: "invalid source id" };
  if (!relativePath) return { kind: "invalid", reason: "empty relative path" };
  try {
    if (normalizeRelativeDir(relativePath) !== relativePath) {
      return { kind: "invalid", reason: "relative path is not canonical" };
    }
  } catch {
    return { kind: "invalid", reason: "unsafe relative path" };
  }
  return { kind: "local", sourceId, relativePath };
}

async function sourceEntry(sourceId: string): Promise<LocalSourceRegistration | null> {
  const path = defaultRegistryPath();
  if (!registryCache || registryCache.path !== path || registryCache.until < Date.now()) {
    const registry = await readRegistry(path);
    registryCache = { path, until: Date.now() + ROOTS_TTL_MS, sources: registry.sources };
  }
  return registryCache.sources.find((source) => source.sourceId === sourceId) ?? null;
}

async function roots(): Promise<string[]> {
  if (volumeRootsCache && volumeRootsCache.until > Date.now()) return volumeRootsCache.promise;
  const promise = enumerateVolumeRoots();
  volumeRootsCache = { until: Date.now() + ROOTS_TTL_MS, promise };
  return promise;
}

async function sourceLocation(
  entry: LocalSourceRegistration,
  explicitRoots?: readonly string[],
): Promise<SourceResolution> {
  if (explicitRoots) return resolveSource(entry, { volumeRoots: explicitRoots });

  // The verified last mount is the hot path for thumbnails. Enumerate other
  // mounted volumes only when that hint no longer carries the source. The
  // marker is re-read for every cache miss so a reused drive letter can never
  // make an unrelated volume appear to be this source.
  const hint = await resolveSource(entry, { volumeRoots: [] });
  return hint.status === "online" ? hint : resolveSource(entry, { volumeRoots: await roots() });
}

function inside(root: string, target: string): boolean {
  const rel = relative(resolve(root), resolve(target));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

async function filePath(location: SourceLocation, relativePath: string): Promise<
  | { kind: "file"; path: string; mediaKind: "image" | "video" }
  | { kind: "missing" }
  | { kind: "invalid"; reason: string }
> {
  const target = resolve(location.absoluteDir, ...relativePath.split("/"));
  if (!isAbsolute(target) || !inside(location.absoluteDir, target)) {
    return { kind: "invalid", reason: "path leaves registered source" };
  }
  try {
    if ((await lstat(target)).isSymbolicLink()) return { kind: "invalid", reason: "symbolic links are not served" };
    const actual = await realpath(target);
    if (!inside(location.absoluteDir, actual)) return { kind: "invalid", reason: "resolved path leaves registered source" };
    if (!(await stat(actual)).isFile()) return { kind: "missing" };
    const mediaKind = localMediaKind(relativePath);
    if (!mediaKind) return { kind: "invalid", reason: "unsupported local media type" };
    return { kind: "file", path: actual, mediaKind };
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return { kind: "missing" };
    return { kind: "invalid", reason: (error as Error).message };
  }
}

/**
 * Resolves one local photo ID to an existing file inside its registered source.
 * Disk cache hits should be checked before calling this so cached thumbnails
 * remain available while the source is offline.
 */
export async function resolveLocalPhotoFile(
  id: string,
  options: { volumeRoots?: readonly string[] } = {},
): Promise<LocalFileResolution | { kind: "not-local" }> {
  const parsed = parseLocalPhotoId(id);
  if (parsed.kind === "not-local") return parsed;
  if (parsed.kind === "invalid") return { kind: "invalid", sourceId: "", label: "", reason: parsed.reason };

  const entry = await sourceEntry(parsed.sourceId);
  if (!entry) {
    return { kind: "offline", sourceId: parsed.sourceId, label: "", reason: "unregistered", detail: null };
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    const resolution = await sourceLocation(entry, attempt > 0 ? undefined : options.volumeRoots);
    if (resolution.status !== "online") {
      return {
        kind: "offline",
        sourceId: parsed.sourceId,
        label: entry.label,
        reason: resolution.status === "ambiguous" ? "ambiguous" : resolution.reason,
        detail: resolution.detail,
      };
    }

    const file = await filePath(resolution, parsed.relativePath);
    if (file.kind === "file") {
      return {
        kind: "file",
        sourceId: parsed.sourceId,
        label: entry.label,
        relativePath: parsed.relativePath,
        path: file.path,
        mediaKind: file.mediaKind,
      };
    }
    if (file.kind === "invalid") {
      return {
        kind: "invalid",
        sourceId: parsed.sourceId,
        label: entry.label,
        reason: file.reason,
      };
    }

    // A missing file and a removed volume look alike until the registered root
    // itself is checked. Refresh the mount lookup once only when that root died.
    try {
      await stat(resolution.absoluteDir);
      return {
        kind: "missing",
        sourceId: parsed.sourceId,
        label: entry.label,
        relativePath: parsed.relativePath,
      };
    } catch {
      invalidateLocalMediaCache();
    }
  }

  return {
    kind: "offline",
    sourceId: parsed.sourceId,
    label: entry.label,
    reason: "not-found",
    detail: "source root is no longer mounted",
  };
}
