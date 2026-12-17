import { lstat, mkdir, readdir, readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { writeFileAtomic } from "./atomicWrite.js";
import { dataFile } from "./paths.js";
import { defaultRegistryPath, isSourceId, readRegistry, recordMirrorResult, resolveSource } from "./localSources.js";
import { hashMirrorText, updateMirrorBaseline } from "./localMirrorState.js";

/**
 * Mirror of a local source's JSON metadata beside its marker:
 * `<sourceDir>/.travel-archive/{index.json,photos/yyyy-mm.json,...}`.
 *
 * The host copy under `data/local/` remains authoritative. Mirror writes are
 * best-effort: a read-only, write-protected, disconnected or full source must
 * never discard or fail a successful host-side save. The outcome is recorded
 * on the registration for Settings to show.
 */
export const MIRROR_DIR = ".travel-archive";

const persistAt = new Map<string, number>();

export function isMirrorPath(relativePath: string): boolean {
  return relativePath === MIRROR_DIR || relativePath.startsWith(`${MIRROR_DIR}/`);
}

function inside(root: string, target: string): boolean {
  const rel = relative(resolve(root), resolve(target));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export function mirrorWriteErrorCode(error: unknown): string {
  return errorCode(error);
}

function errorCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "EROFS" || code === "EACCES" || code === "EPERM" || code === "EISDIR") return "read-only";
  if (code === "ENOSPC" || code === "EDQUOT") return "no-space";
  return (error as Error | undefined)?.message?.slice(0, 180) || "write-failed";
}

async function safeDirectory(sourceDir: string, directory: string): Promise<void> {
  const realSource = await realpath(sourceDir);
  if (!inside(realSource, directory)) throw new Error("mirror path leaves source");
  let info;
  try {
    info = await lstat(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    await mkdir(directory, { recursive: false });
    info = await lstat(directory);
  }
  if (info.isSymbolicLink() || !info.isDirectory()) throw new Error("mirror directory is not a plain folder");
  const actual = await realpath(directory);
  if (!inside(realSource, actual)) throw new Error("mirror directory resolves outside source");
}

/** Explicit USB-sync write: same path and symlink safety as automatic mirrors, but errors propagate. */
export async function writeMirrorFileStrict(
  sourceDir: string,
  segments: readonly string[],
  body: string,
): Promise<void> {
  await writeMirror(sourceDir, segments, body);
}

async function writeMirror(sourceDir: string, segments: readonly string[], body: string): Promise<void> {
  if (!segments.length || segments.some((segment) => !segment || segment === "." || segment === ".." || /[\\/:]/.test(segment))) {
    throw new Error("unsafe mirror path");
  }
  let current = resolve(sourceDir, MIRROR_DIR);
  // The mirror root and every parent below it must be real directories inside
  // the source; never follow a junction planted in the card.
  await safeDirectory(sourceDir, sourceDir);
  await safeDirectory(sourceDir, current);
  for (const segment of segments.slice(0, -1)) {
    current = join(current, segment);
    await safeDirectory(sourceDir, current);
  }
  const target = join(current, segments[segments.length - 1]);
  if (!inside(sourceDir, target) || !inside(join(sourceDir, MIRROR_DIR), target)) {
    throw new Error("mirror path leaves mirror root");
  }
  // Skip the USB write entirely when the mirror is already byte-identical.
  // Re-writing every shard on each incremental scan would make the card's
  // random write speed, not the scan, decide how long Settings says it took.
  try {
    if ((await readFile(target, "utf-8")) === body) return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  await writeFileAtomic(target, body);
}

/**
 * Best-effort mirror write. Never throws: local saves already succeeded and
 * must stay usable on a read-only card. `body` is the exact JSON text written
 * to the host copy so both copies stay byte-identical.
 */
export async function mirrorLocalFile(sourceId: string, segments: readonly string[], body: string): Promise<void> {
  let registry;
  try {
    registry = await readRegistry(defaultRegistryPath());
  } catch {
    return;
  }
  const entry = registry.sources.find((source) => source.sourceId === sourceId);
  if (!entry || entry.mirror === false) return;

  try {
    const resolved = await resolveSource(entry, { volumeRoots: [] });
    if (resolved.status !== "online") {
      await recordMirrorResult(sourceId, { mirrorLastError: resolved.status === "ambiguous" ? "ambiguous" : "offline" });
      return;
    }
    await writeMirror(resolved.absoluteDir, segments, body);
    await updateMirrorBaseline(sourceId, { [segments.join("/")]: hashMirrorText(body) }).catch(() => {});
    const now = Date.now();
    const previous = persistAt.get(sourceId) ?? 0;
    // Do not rewrite the registry once per shard during the same second.
    if (entry.mirrorLastError !== null || now - previous > 1000 || entry.mirrorLastWriteAt === null) {
      persistAt.set(sourceId, now);
      await recordMirrorResult(sourceId, { mirrorLastWriteAt: new Date(now).toISOString(), mirrorLastError: null });
    }
  } catch (error) {
    await recordMirrorResult(sourceId, { mirrorLastError: errorCode(error) }).catch(() => {});
  }
}

async function hostJsonFiles(root: string, relativeDir = ""): Promise<string[]> {
  const out: string[] = [];
  const directory = relativeDir ? join(root, ...relativeDir.split("/")) : root;
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    const rel = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      out.push(...(await hostJsonFiles(root, rel)));
    } else if (entry.isFile() && entry.name.endsWith(".json") && !entry.name.startsWith(".")) {
      out.push(rel);
    }
  }
  return out;
}

/**
 * Full backfill used by an explicit scan. A scan with no changed months does
 * not rewrite each shard, yet turning the mirror on (or recovering from a
 * read-only card) must still copy the existing host archive to the source.
 */
export async function mirrorLocalArchive(sourceId: string, options: { force?: boolean } = {}): Promise<void> {
  if (!isSourceId(sourceId)) return;
  let registry;
  try {
    registry = await readRegistry(defaultRegistryPath());
  } catch {
    return;
  }
  const entry = registry.sources.find((source) => source.sourceId === sourceId);
  if (!entry || entry.mirror === false) return;
  // Per-file saves already mirror every month that changed. A sync with a
  // recorded success therefore needs no walk over 188 USB files on each
  // incremental scan; first enable, recovery from an error, and an explicit
  // full scan still backfill everything (and skip byte-identical writes).
  if (!options.force && entry.mirrorBackfilledAt && !entry.mirrorLastError) return;
  try {
    const resolved = await resolveSource(entry, { volumeRoots: [] });
    if (resolved.status !== "online") {
      await recordMirrorResult(sourceId, { mirrorLastError: resolved.status === "ambiguous" ? "ambiguous" : "offline" });
      return;
    }
    const hostRoot = resolve(dataFile("local", "sources", sourceId));
    const files = await hostJsonFiles(hostRoot);
    const baseline: Record<string, string> = {};
    for (const rel of files) {
      const segments = rel.split("/");
      if (segments.some((segment) => segment === "." || segment === ".." || /[\\/:]/.test(segment))) continue;
      const body = await readFile(join(hostRoot, ...segments), "utf-8");
      await writeMirror(resolved.absoluteDir, segments, body);
      baseline[rel] = hashMirrorText(body);
    }
    await updateMirrorBaseline(sourceId, baseline).catch(() => {});
    const now = new Date().toISOString();
    await recordMirrorResult(sourceId, { mirrorLastWriteAt: now, mirrorBackfilledAt: now, mirrorLastError: null });
  } catch (error) {
    await recordMirrorResult(sourceId, { mirrorLastError: errorCode(error) }).catch(() => {});
  }
}
