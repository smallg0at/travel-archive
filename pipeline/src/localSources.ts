import { randomBytes } from "node:crypto";
import { lstat, readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { writeFileAtomic } from "./atomicWrite.js";
import { dataFile } from "./paths.js";

/**
 * Local photo sources: the registry, the marker a card carries, and the rule
 * that decides where that card is mounted right now.
 *
 * Three boundaries shape this module, and none of them may be relaxed into a
 * caller:
 *
 *   **No identity from a drive letter.** A card is known by the random
 *   `sourceId` in `.travel-archive-source.json` in its registered directory,
 *   never by `E:\`. The registry stores the directory *relative to the volume
 *   root*; the last absolute mount is a diagnostic hint that may be stale, and
 *   looking there is only ever a fast path — the marker still has to agree.
 *
 *   **Nothing is enumerated here.** This module never scans disks, never
 *   watches volumes, and never starts a scan. `resolveSources` is pure over
 *   candidate volume roots its caller supplies, because the platform answer
 *   (`WMI`, `/Volumes`, `udev`) is a decision Phase 1 has not fixed yet. A
 *   wrong guess would attach a source to the wrong card, so "not found" and
 *   "ambiguous" are answers, not states to retry around.
 *
 *   **Only the registry is written to `data/local/`.** Reading and writing a
 *   marker touches the card; reading the registry touches this machine. No
 *   function here imports Graph, an AI provider or the scan jobs, so none of
 *   them can upload a local path or index by accident. `data/local/sources.json`
 *   is outside every OneDrive sync list and outside the LAN reader's archive.
 *
 * Paths from disk are treated as hostile: a marker's relative path never
 * becomes a file path without rejecting `..`, absolute paths, drive letters,
 * UNC roots and reparse points that resolve outside the volume root. The
 * checks are lexical *and* after `realpath`, because a junction inside a card
 * passes the first one.
 */

/** The marker at the source directory. Its presence is the card's identity. */
export const SOURCE_MARKER_FILE = ".travel-archive-source.json";

/** Registry file, relative to `dataFile()`: `data/local/sources.json`. */
export const SOURCES_FILE = "sources.json";

export const LEGACY_REGISTRY_VERSION = 1;
export const REGISTRY_VERSION = 2;
export const MARKER_VERSION = 1;

/**
 * What the card itself stores. `label` is copied to the registry for display,
 * but identity is `sourceId` alone.
 */
export interface SourceMarker {
  version: typeof MARKER_VERSION;
  sourceId: string;
  label: string;
  /** ISO timestamp of the first registration. Never rewritten. */
  createdAt: string;
}

/**
 * One source as this machine remembers it.
 *
 * `relativeDir` is POSIX-separated and relative to the volume root; `""` means
 * the root itself. `lastMountPath` is the volume root of the last successful
 * resolution — diagnostic only, and deliberately not part of the source's ID.
 */
export interface LocalSourceRegistration {
  sourceId: string;
  label: string;
  relativeDir: string;
  /** Reserved for the scanner: patterns relative to the source directory. */
  ignore: string[];
  registeredAt: string;
  lastMountPath: string | null;
  /**
   * Set only by a scan that ran to completion over the whole source. An
   * offline, partial, cancelled or failed scan leaves it alone; deletion
   * comparison must key off this proof, never off "we looked and saw less".
   */
  lastFullScanAt: string | null;
  /** Write the JSON metadata mirror into `<sourceDir>/.travel-archive/`. */
  mirror: boolean;
  /** Last successful file written to the source-side mirror. */
  mirrorLastWriteAt: string | null;
  /** Last complete host-to-source mirror walk; null until one succeeds. */
  mirrorBackfilledAt: string | null;
  /** Short reason the last mirror write failed; clears on the next success. */
  mirrorLastError: string | null;
}

export interface LocalSourcesFile {
  version: typeof LEGACY_REGISTRY_VERSION | typeof REGISTRY_VERSION;
  sources: LocalSourceRegistration[];
}

export type LocalSourceErrorCode =
  | "invalid-label"
  | "invalid-path"
  | "invalid-source-id"
  | "invalid-time"
  | "invalid-marker"
  | "registry-corrupt"
  | "unsupported-registry-version"
  | "unknown-source"
  | "duplicate-source"
  | "volume-root-missing"
  | "directory-missing"
  | "path-escape"
  | "marker-conflict"
  | "marker-unwritable";

/** A refusal a caller is meant to read, not an accident to retry. */
export class LocalSourceError extends Error {
  readonly code: LocalSourceErrorCode;
  readonly detail: string | null;

  constructor(code: LocalSourceErrorCode, detail: string | null = null) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = "LocalSourceError";
    this.code = code;
    this.detail = detail;
  }
}

/** A marker read is one of three facts, and the middle one must not be lost. */
export type MarkerInspection =
  | { state: "missing" }
  | { state: "invalid"; reason: string }
  | { state: "valid"; marker: SourceMarker };

export type OfflineReason =
  | "not-found"
  | "invalid-registration"
  | "marker-mismatch"
  | "marker-invalid"
  | "symlink-escape"
  | "not-a-directory";

export interface SourceLocation {
  sourceId: string;
  /** The candidate root exactly as the caller supplied it, resolved. */
  volumeRoot: string;
  relativeDir: string;
  /** Real path of the source directory, inside the real volume root. */
  absoluteDir: string;
  matchedBy: "volume-root" | "last-mount-path";
}

export type SourceResolution =
  | ({ status: "online" } & SourceLocation)
  | { status: "offline"; sourceId: string; reason: OfflineReason; detail: string | null }
  | {
      status: "ambiguous";
      sourceId: string;
      reason: "multiple-mounts";
      candidates: SourceLocation[];
      detail: string;
    };

export interface ResolveOptions {
  /**
   * Volume roots to try, in the order given. This is the only way a volume is
   * considered: there is no platform enumeration here on purpose.
   */
  volumeRoots: readonly string[];
  /**
   * Try each registration's `lastMountPath` as well (default true). It is a
   * fast path, not evidence: the marker must still name the same source.
   */
  useLastMountPath?: boolean;
}

export interface RegistrationInput {
  /** Root of the mounted volume, e.g. `E:\` or a directory in a fixture. */
  volumeRoot: string;
  /** Directory under the root, POSIX or Windows separators; `""` for the root. */
  relativeDir: string;
  label: string;
  /** Reuse an existing identity (re-registering the same card). */
  sourceId?: string;
  ignore?: string[];
  /** Deterministic clock for tests. */
  now?: string;
}

const SOURCE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{7,63}$/;
const MAX_LABEL = 120;

const WINDOWS = process.platform === "win32";

/** The registry this machine owns; never a OneDrive path. */
export function defaultRegistryPath(): string {
  return dataFile("local", SOURCES_FILE);
}

/* ------------------------------------------------------------------ paths */

/**
 * Turn a stored relative path into the one spelling the registry may hold.
 *
 * Everything that could leave the volume root is refused rather than
 * sanitised: a `..` that gets removed silently turns a hostile path into a
 * plausible one, which is exactly the failure this module exists to prevent.
 */
export function normalizeRelativeDir(raw: string): string {
  if (typeof raw !== "string") throw new LocalSourceError("invalid-path", "relative directory is not a string");
  if (raw.includes("\0")) throw new LocalSourceError("invalid-path", "NUL in relative directory");

  const slashed = raw.replace(/\\/g, "/");
  if (slashed.startsWith("/")) throw new LocalSourceError("invalid-path", `absolute path: ${raw}`);
  if (/^[A-Za-z]:/.test(slashed)) throw new LocalSourceError("invalid-path", `drive-qualified path: ${raw}`);

  const segments: string[] = [];
  for (const segment of slashed.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") throw new LocalSourceError("invalid-path", `parent traversal: ${raw}`);
    // `name:stream` is an NTFS alternate data stream; `:` is never a folder
    // character we accept.
    if (segment.includes(":")) throw new LocalSourceError("invalid-path", `stream or drive syntax: ${raw}`);
    segments.push(segment);
  }
  const normalized = segments.join("/");
  if (normalized.length > 1024) throw new LocalSourceError("invalid-path", "relative directory is too long");
  return normalized;
}

/**
 * Lexical containment: the joined path must still sit under the root. This is
 * the cheap half; callers that touch the disk must also check `realpath`.
 */
export function sourceDir(root: string, relativeDir: string): string {
  if (!isAbsolute(root)) throw new LocalSourceError("invalid-path", `volume root is not absolute: ${root}`);
  const normalized = normalizeRelativeDir(relativeDir);
  const base = resolve(root);
  const target = resolve(base, normalized.split("/").join(sep));
  if (canonicalKey(base) !== canonicalKey(target) && !isInside(base, target)) {
    throw new LocalSourceError("path-escape", `${relativeDir} escapes ${root}`);
  }
  return target;
}

/** Whether `target` is `root` or below it, case-insensitively on Windows. */
export function isInside(root: string, target: string): boolean {
  const rel = relative(canonicalKey(resolve(root)), canonicalKey(resolve(target)));
  if (rel === "") return true;
  if (isAbsolute(rel) || rel === "..") return false;
  return !rel.startsWith(`..${sep}`);
}

function canonicalKey(path: string): string {
  const resolved = resolve(path);
  return WINDOWS ? resolved.toLowerCase() : resolved;
}

/* ----------------------------------------------------------------- marker */

export function sourceMarkerPath(dir: string): string {
  return join(dir, SOURCE_MARKER_FILE);
}

/**
 * Read one marker without trusting it.
 *
 * A missing file is `missing`; unreadable JSON, an unsupported version, a
 * non-regular file or a bad id is `invalid` with the reason. `invalid` is
 * never folded into `missing`, because a caller that treats a corrupt identity
 * as "no marker" will happily overwrite it.
 */
export async function inspectSourceMarker(dir: string): Promise<MarkerInspection> {
  const file = sourceMarkerPath(dir);
  let info;
  try {
    info = await lstat(file);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { state: "missing" };
    return { state: "invalid", reason: `marker cannot be inspected (${code ?? "error"})` };
  }
  // A symlink here could make the marker a view of a file outside the card;
  // the marker must be a file we can name and replace on the card itself.
  if (!info.isFile()) return { state: "invalid", reason: "marker is not a regular file" };
  // The marker is four small fields. A file of another size under this name is
  // not ours, and reading it whole would be the only cost of finding that out.
  if (info.size > 64 * 1024) return { state: "invalid", reason: "marker is too large" };

  let text: string;
  try {
    text = await readFile(file, "utf-8");
  } catch (error) {
    return { state: "invalid", reason: `marker cannot be read (${(error as NodeJS.ErrnoException).code ?? "error"})` };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { state: "invalid", reason: "marker is not JSON" };
  }
  const marker = asMarker(raw);
  return marker
    ? { state: "valid", marker }
    : { state: "invalid", reason: "marker does not carry a valid version and source id" };
}

/** Convenience read: a valid marker, or null. Use `inspect` when why matters. */
export async function readSourceMarker(dir: string): Promise<SourceMarker | null> {
  const inspection = await inspectSourceMarker(dir);
  return inspection.state === "valid" ? inspection.marker : null;
}

/**
 * Write a marker atomically beside itself, so a card yanked during
 * registration still holds either the old marker or the new one.
 */
export async function writeSourceMarker(dir: string, marker: SourceMarker): Promise<SourceMarker> {
  const parsed = asMarker(marker);
  if (!parsed) throw new LocalSourceError("invalid-marker", "source id or version is not valid");
  const clean: SourceMarker = {
    version: MARKER_VERSION,
    sourceId: parsed.sourceId,
    label: cleanLabel(parsed.label),
    createdAt: isoTime(parsed.createdAt),
  };
  await writeFileAtomic(sourceMarkerPath(dir), `${JSON.stringify(clean, null, 2)}\n`);
  return clean;
}

function asMarker(raw: unknown): SourceMarker | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (record.version !== MARKER_VERSION) return null;
  if (typeof record.sourceId !== "string" || !SOURCE_ID.test(record.sourceId)) return null;
  return {
    version: MARKER_VERSION,
    sourceId: record.sourceId,
    label: typeof record.label === "string" ? record.label.trim().slice(0, MAX_LABEL) : "",
    createdAt: typeof record.createdAt === "string" ? record.createdAt : "",
  };
}

/* --------------------------------------------------------------- registry */

/**
 * Read the registry. Absent is a normal fresh install; corrupt is an error.
 *
 * The difference matters: returning an empty list for a corrupt file and then
 * writing it back is how every registration disappears at once. This is the
 * same rule `loadTripDefinitions` learned.
 */
export async function readRegistry(file = defaultRegistryPath()): Promise<LocalSourcesFile> {
  let text: string;
  try {
    text = await readFile(file, "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { version: REGISTRY_VERSION, sources: [] };
    }
    throw new LocalSourceError("registry-corrupt", `cannot read ${file}`);
  }

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new LocalSourceError("registry-corrupt", `${file} is not JSON`);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new LocalSourceError("registry-corrupt", `${file} is not an object`);
  }
  const record = raw as Record<string, unknown>;
  if (record.version !== LEGACY_REGISTRY_VERSION && record.version !== REGISTRY_VERSION) {
    if (typeof record.version === "number" && record.version > REGISTRY_VERSION) {
      throw new LocalSourceError("unsupported-registry-version", `version ${record.version}`);
    }
    throw new LocalSourceError("registry-corrupt", `missing or invalid version in ${file}`);
  }
  if (!Array.isArray(record.sources)) throw new LocalSourceError("registry-corrupt", `sources is not an array in ${file}`);

  const seen = new Set<string>();
  const sources = record.sources.map((entry, index) => {
    const source = validateEntry(entry, index);
    if (seen.has(source.sourceId)) {
      throw new LocalSourceError("registry-corrupt", `duplicate source id ${source.sourceId} in ${file}`);
    }
    seen.add(source.sourceId);
    return source;
  });
  return { version: record.version, sources };
}

/** Write the registry atomically; all mutations funnel through `serialised`. */
export async function writeRegistry(registry: LocalSourcesFile, file = defaultRegistryPath()): Promise<LocalSourcesFile> {
  if (!registry || registry.version !== REGISTRY_VERSION || !Array.isArray(registry.sources)) {
    throw new LocalSourceError("registry-corrupt", "refusing to write a malformed registry");
  }
  const seen = new Set<string>();
  const sources = registry.sources.map((entry, index) => {
    const source = validateEntry(entry, index);
    if (seen.has(source.sourceId)) throw new LocalSourceError("duplicate-source", source.sourceId);
    seen.add(source.sourceId);
    return source;
  });
  const next: LocalSourcesFile = { version: REGISTRY_VERSION, sources };
  await writeFileAtomic(file, `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

/** Upgrade only on an explicit source write, not when the registry is merely read. */
export function ensureRegistryVersionForSource(
  sourceId: string,
  file = defaultRegistryPath(),
): Promise<void> {
  return serialised(async () => {
    const registry = await readRegistry(file);
    if (
      registry.version === REGISTRY_VERSION ||
      !registry.sources.some((source) => source.sourceId === sourceId)
    ) return;
    await writeRegistry({ version: REGISTRY_VERSION, sources: registry.sources }, file);
  });
}

function validateEntry(entry: unknown, index: number): LocalSourceRegistration {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    throw new LocalSourceError("registry-corrupt", `entry ${index}: not an object`);
  }
  const record = entry as Record<string, unknown>;
  const fail = (why: string): never => {
    throw new LocalSourceError("registry-corrupt", `entry ${index}: ${why}`);
  };

  const sourceId = record.sourceId;
  if (typeof sourceId !== "string" || !SOURCE_ID.test(sourceId)) fail("invalid sourceId");
  if (typeof record.label !== "string") fail("invalid label");
  if (typeof record.relativeDir !== "string") fail("invalid relativeDir");

  let relativeDir = "";
  try {
    relativeDir = normalizeRelativeDir(record.relativeDir as string);
  } catch (error) {
    fail((error as Error).message);
  }
  const ignoreRaw = record.ignore === undefined ? [] : record.ignore;
  if (!Array.isArray(ignoreRaw) || !ignoreRaw.every((item) => typeof item === "string")) {
    fail("ignore is not a string array");
  }
  let ignore: string[] = [];
  try {
    ignore = (ignoreRaw as string[]).map((item) => normalizeIgnore(item));
  } catch (error) {
    fail((error as Error).message);
  }
  if (record.lastMountPath !== undefined && record.lastMountPath !== null && typeof record.lastMountPath !== "string") {
    fail("invalid lastMountPath");
  }
  if (
    record.lastFullScanAt !== undefined &&
    record.lastFullScanAt !== null &&
    typeof record.lastFullScanAt !== "string"
  ) {
    fail("invalid lastFullScanAt");
  }
  if (record.registeredAt !== undefined && typeof record.registeredAt !== "string") fail("invalid registeredAt");
  if (record.mirror !== undefined && typeof record.mirror !== "boolean") fail("invalid mirror");
  if (
    record.mirrorLastWriteAt !== undefined &&
    record.mirrorLastWriteAt !== null &&
    typeof record.mirrorLastWriteAt !== "string"
  ) {
    fail("invalid mirrorLastWriteAt");
  }
  if (
    record.mirrorLastError !== undefined &&
    record.mirrorLastError !== null &&
    typeof record.mirrorLastError !== "string"
  ) {
    fail("invalid mirrorLastError");
  }
  if (
    record.mirrorBackfilledAt !== undefined &&
    record.mirrorBackfilledAt !== null &&
    typeof record.mirrorBackfilledAt !== "string"
  ) {
    fail("invalid mirrorBackfilledAt");
  }

  return {
    sourceId: sourceId as string,
    label: (record.label as string).trim().slice(0, MAX_LABEL),
    relativeDir,
    ignore,
    registeredAt: (record.registeredAt as string | undefined) ?? "",
    lastMountPath: (record.lastMountPath as string | null | undefined) ?? null,
    lastFullScanAt: (record.lastFullScanAt as string | null | undefined) ?? null,
    mirror: (record.mirror as boolean | undefined) ?? true,
    mirrorLastWriteAt: (record.mirrorLastWriteAt as string | null | undefined) ?? null,
    mirrorBackfilledAt: (record.mirrorBackfilledAt as string | null | undefined) ?? null,
    mirrorLastError: (record.mirrorLastError as string | null | undefined) ?? null,
  };
}

function normalizeIgnore(pattern: string): string {
  const slashed = pattern.trim().replace(/\\/g, "/");
  if (!slashed) throw new LocalSourceError("invalid-path", "empty ignore pattern");
  if (slashed.includes("\0")) throw new LocalSourceError("invalid-path", "NUL in ignore pattern");
  if (slashed.startsWith("/") || /^[A-Za-z]:/.test(slashed)) {
    throw new LocalSourceError("invalid-path", `ignore pattern must be relative: ${pattern}`);
  }
  if (slashed.split("/").includes("..")) {
    throw new LocalSourceError("invalid-path", `ignore pattern escapes the source: ${pattern}`);
  }
  return slashed.replace(/^\.\//, "");
}

/* ------------------------------------------------------------- operations */

/**
 * Registry mutations are serialised in this process: read-merge-write is not
 * atomic, and two registrations racing would each write a list without the
 * other. Across processes the job server is still the only writer, as with
 * every other archive write.
 */
let writeChain: Promise<unknown> = Promise.resolve();

function serialised<T>(work: () => Promise<T>): Promise<T> {
  const next = writeChain.then(work, work);
  writeChain = next.catch(() => {});
  return next;
}

/**
 * Register a directory as a source.
 *
 * The marker is written first and the registry second. A marker left behind by
 * a failed registry write is recoverable by registering the same directory
 * again (the id is reused), while a registry entry pointing at a directory it
 * cannot identify is the state this ordering avoids. A marker that already
 * names another source is never overwritten — that would merge two cards into
 * one identity.
 *
 * This writes exactly two things: the marker on the card and
 * `data/local/sources.json`. It does not scan, hash, list photos or touch the
 * archive.
 */
export function registerSource(input: RegistrationInput, file = defaultRegistryPath()): Promise<LocalSourceRegistration> {
  return serialised(async () => {
    const label = cleanLabel(input.label);
    const relativeDir = normalizeRelativeDir(input.relativeDir);
    if (input.sourceId !== undefined && !SOURCE_ID.test(input.sourceId)) {
      throw new LocalSourceError("invalid-source-id", input.sourceId);
    }
    const now = isoTime(input.now);
    const ignore = (input.ignore ?? []).map((item) => normalizeIgnore(item));

    // An empty or relative "root" would silently become the process's cwd.
    if (!input.volumeRoot || !isAbsolute(input.volumeRoot)) {
      throw new LocalSourceError("invalid-path", `volume root must be absolute: ${input.volumeRoot}`);
    }
    let volumeRoot: string;
    try {
      volumeRoot = await realpath(resolve(input.volumeRoot));
    } catch {
      throw new LocalSourceError("volume-root-missing", input.volumeRoot);
    }
    if (!isAbsolute(volumeRoot)) throw new LocalSourceError("invalid-path", `volume root is not absolute: ${input.volumeRoot}`);

    const target = sourceDir(volumeRoot, relativeDir);
    const dir = await realDirectory(volumeRoot, target);
    if (dir.kind === "missing") throw new LocalSourceError("directory-missing", target);
    if (dir.kind === "not-a-directory") throw new LocalSourceError("directory-missing", `not a directory: ${target}`);
    if (dir.kind === "escape") throw new LocalSourceError("path-escape", `${target} resolves outside ${volumeRoot}`);

    const inspection = await inspectSourceMarker(dir.path);
    let marker: SourceMarker;
    let createdMarker = false;

    if (inspection.state === "invalid") {
      // Overwriting an unreadable marker would erase an identity that may be
      // valid on another machine; refuse and let a human look.
      throw new LocalSourceError("invalid-marker", inspection.reason);
    }
    if (inspection.state === "valid") {
      if (input.sourceId !== undefined && inspection.marker.sourceId !== input.sourceId) {
        throw new LocalSourceError(
          "marker-conflict",
          `this directory already belongs to ${inspection.marker.sourceId}`,
        );
      }
      marker = inspection.marker;
    } else {
      marker = { version: MARKER_VERSION, sourceId: input.sourceId ?? newSourceId(), label, createdAt: now };
      createdMarker = true;
    }

    const registry = await readRegistry(file);
    const existing = registry.sources.find((entry) => entry.sourceId === marker.sourceId);
    const nextMarker: SourceMarker = { ...marker, label };
    // Rewriting is only needed when the marker is new or the label changed.
    if (createdMarker || marker.label !== label) {
      try {
        await writeSourceMarker(dir.path, nextMarker);
      } catch (error) {
        throw new LocalSourceError("marker-unwritable", (error as Error).message);
      }
    }

    const entry: LocalSourceRegistration = {
      sourceId: marker.sourceId,
      label,
      relativeDir,
      ignore,
      registeredAt: existing?.registeredAt ?? now,
      lastMountPath: volumeRoot,
      // A moved or relabelled registration is not proof of a scan.
      lastFullScanAt: existing?.lastFullScanAt ?? null,
      mirror: existing?.mirror ?? true,
      mirrorLastWriteAt: existing?.mirrorLastWriteAt ?? null,
      mirrorBackfilledAt: existing?.mirrorBackfilledAt ?? null,
      mirrorLastError: existing?.mirrorLastError ?? null,
    };
    const sources = existing
      ? registry.sources.map((item) => (item.sourceId === marker.sourceId ? entry : item))
      : [...registry.sources, entry];
    await writeRegistry({ version: REGISTRY_VERSION, sources }, file);
    return entry;
  });
}

/**
 * Forget a registration. The marker, the local index and every cached
 * derivative stay exactly where they are: "remove from the list" is not
 * "delete the source's data", and this module never deletes photos.
 */
export function removeSource(sourceId: string, file = defaultRegistryPath()): Promise<LocalSourceRegistration> {
  return serialised(async () => {
    const registry = await readRegistry(file);
    const removed = registry.sources.find((entry) => entry.sourceId === sourceId);
    if (!removed) throw new LocalSourceError("unknown-source", sourceId);
    await writeRegistry(
      { version: REGISTRY_VERSION, sources: registry.sources.filter((entry) => entry.sourceId !== sourceId) },
      file,
    );
    return removed;
  });
}

/**
 * Change only the display name of a registered source. The source id, paths,
 * index and scan state stay untouched. When the source is online its marker
 * gets the same label; an offline source keeps its old marker until it is
 * reachable again, while the registry name updates immediately.
 */
export function renameSource(
  sourceId: string,
  rawLabel: string,
  markerDir: string | null = null,
  file = defaultRegistryPath(),
): Promise<LocalSourceRegistration> {
  return serialised(async () => {
    const label = cleanLabel(rawLabel);
    const registry = await readRegistry(file);
    const existing = registry.sources.find((entry) => entry.sourceId === sourceId);
    if (!existing) throw new LocalSourceError("unknown-source", sourceId);
    if (markerDir) {
      const inspection = await inspectSourceMarker(markerDir);
      if (inspection.state !== "valid" || inspection.marker.sourceId !== sourceId) {
        throw new LocalSourceError("invalid-marker", "source marker does not match this registration");
      }
      if (inspection.marker.label !== label) {
        try {
          await writeSourceMarker(markerDir, { ...inspection.marker, label });
        } catch (error) {
          throw new LocalSourceError("marker-unwritable", (error as Error).message);
        }
      }
    }
    const updated: LocalSourceRegistration = { ...existing, label };
    await writeRegistry(
      { version: REGISTRY_VERSION, sources: registry.sources.map((entry) => (entry.sourceId === sourceId ? updated : entry)) },
      file,
    );
    return updated;
  });
}

/** Record where the source answered last. Diagnostic hint, never identity. */
export function recordMount(sourceId: string, volumeRoot: string, file = defaultRegistryPath()): Promise<LocalSourceRegistration> {
  return serialised(async () => {
    if (!isAbsolute(volumeRoot)) throw new LocalSourceError("invalid-path", `volume root is not absolute: ${volumeRoot}`);
    return patchEntry(file, sourceId, { lastMountPath: resolve(volumeRoot) });
  });
}

/**
 * Record a complete, successful scan. Deliberately the only writer of
 * `lastFullScanAt`: a partial run, a cancel, an offline card and a traversal
 * error call nothing here, so their absence cannot look like deletions.
 */
export function markFullScan(sourceId: string, at?: string, file = defaultRegistryPath()): Promise<LocalSourceRegistration> {
  return serialised(async () => patchEntry(file, sourceId, { lastFullScanAt: isoTime(at) }));
}

/** Persist a short mirror outcome without touching any other source field. */
export function recordMirrorResult(
  sourceId: string,
  patch: { mirrorLastWriteAt?: string | null; mirrorBackfilledAt?: string | null; mirrorLastError?: string | null },
  file = defaultRegistryPath(),
): Promise<LocalSourceRegistration | null> {
  return serialised(async () => {
    const registry = await readRegistry(file);
    const existing = registry.sources.find((entry) => entry.sourceId === sourceId);
    if (!existing) return null;
    const updated: LocalSourceRegistration = { ...existing, ...patch };
    if (
      updated.mirrorLastWriteAt === existing.mirrorLastWriteAt &&
      updated.mirrorBackfilledAt === existing.mirrorBackfilledAt &&
      updated.mirrorLastError === existing.mirrorLastError
    ) {
      return existing;
    }
    await writeRegistry(
      { version: REGISTRY_VERSION, sources: registry.sources.map((entry) => (entry.sourceId === sourceId ? updated : entry)) },
      file,
    );
    return updated;
  });
}

/** Toggle the source-side mirror. This is a preference save: no scan and no files are written here. */
export function setSourceMirror(
  sourceId: string,
  enabled: boolean,
  file = defaultRegistryPath(),
): Promise<LocalSourceRegistration> {
  return serialised(async () => {
    if (typeof enabled !== "boolean") throw new LocalSourceError("invalid-marker", "mirror must be a boolean");
    const registry = await readRegistry(file);
    const existing = registry.sources.find((entry) => entry.sourceId === sourceId);
    if (!existing) throw new LocalSourceError("unknown-source", sourceId);
    const updated: LocalSourceRegistration = {
      ...existing,
      mirror: enabled,
      // Re-enabling schedules one full backfill on the next scan: files changed
      // while the switch was off were never written to the source folder.
      mirrorLastWriteAt: enabled && !existing.mirror ? null : existing.mirrorLastWriteAt,
      mirrorBackfilledAt: enabled && !existing.mirror ? null : existing.mirrorBackfilledAt,
      mirrorLastError: enabled && !existing.mirror ? null : existing.mirrorLastError,
    };
    await writeRegistry(
      { version: REGISTRY_VERSION, sources: registry.sources.map((entry) => (entry.sourceId === sourceId ? updated : entry)) },
      file,
    );
    return updated;
  });
}

async function patchEntry(
  file: string,
  sourceId: string,
  patch: Partial<Pick<LocalSourceRegistration, "lastMountPath" | "lastFullScanAt">>,
): Promise<LocalSourceRegistration> {
  const registry = await readRegistry(file);
  const existing = registry.sources.find((entry) => entry.sourceId === sourceId);
  if (!existing) throw new LocalSourceError("unknown-source", sourceId);
  const updated: LocalSourceRegistration = { ...existing, ...patch };
  await writeRegistry(
    { version: REGISTRY_VERSION, sources: registry.sources.map((entry) => (entry.sourceId === sourceId ? updated : entry)) },
    file,
  );
  return updated;
}

/* ------------------------------------------------------------- resolution */

/**
 * Find where one registered source is mounted now.
 *
 * Each candidate root is tried the same way: join the stored relative
 * directory, resolve it, verify the real path is still under the real root,
 * then read the marker. A marker with another id is a mismatch, not a match.
 * One match is `online`; more than one is `ambiguous` and none is chosen.
 * Nothing here searches a disk or writes to one.
 */
export async function resolveSource(entry: LocalSourceRegistration, options: ResolveOptions): Promise<SourceResolution> {
  const sourceId = entry.sourceId;
  let relativeDir: string;
  try {
    relativeDir = normalizeRelativeDir(entry.relativeDir);
  } catch {
    return { status: "offline", sourceId, reason: "invalid-registration", detail: "relativeDir is not a safe relative path" };
  }
  if (!SOURCE_ID.test(sourceId)) {
    return { status: "offline", sourceId, reason: "invalid-registration", detail: "sourceId is not a valid id" };
  }

  const candidates = candidateRoots(entry, options);
  const matches = new Map<string, SourceLocation>();
  const mismatched: string[] = [];
  let sawEscape = false;
  let sawMarkerProblem = false;
  let sawNotDirectory = false;

  for (const candidate of candidates) {
    const root = resolve(candidate.root);
    if (!isAbsolute(candidate.root)) continue;
    let target: string;
    try {
      target = sourceDir(root, relativeDir);
    } catch {
      return { status: "offline", sourceId, reason: "invalid-registration", detail: "relativeDir escapes its volume root" };
    }

    const dir = await realDirectory(root, target);
    if (dir.kind === "missing") continue;
    if (dir.kind === "not-a-directory") {
      sawNotDirectory = true;
      continue;
    }
    if (dir.kind === "escape") {
      sawEscape = true;
      continue;
    }

    const inspection = await inspectSourceMarker(dir.path);
    if (inspection.state === "missing") continue;
    if (inspection.state === "invalid") {
      sawMarkerProblem = true;
      continue;
    }
    if (inspection.marker.sourceId !== sourceId) {
      mismatched.push(inspection.marker.sourceId);
      continue;
    }

    matches.set(canonicalKey(dir.path), {
      sourceId,
      volumeRoot: root,
      relativeDir,
      absoluteDir: dir.path,
      matchedBy: candidate.origin,
    });
  }

  if (matches.size === 1) return { status: "online", ...matches.values().next().value! };
  if (matches.size > 1) {
    const found = [...matches.values()];
    return {
      status: "ambiguous",
      sourceId,
      reason: "multiple-mounts",
      candidates: found,
      detail: `the same source is mounted at ${found.map((item) => item.volumeRoot).join(", ")}`,
    };
  }
  if (mismatched.length > 0) {
    return {
      status: "offline",
      sourceId,
      reason: "marker-mismatch",
      detail: `found ${[...new Set(mismatched)].join(", ")} where ${sourceId} was expected`,
    };
  }
  if (sawEscape) {
    return {
      status: "offline",
      sourceId,
      reason: "symlink-escape",
      detail: "the registered directory resolves outside its volume root",
    };
  }
  if (sawMarkerProblem) {
    return { status: "offline", sourceId, reason: "marker-invalid", detail: "a marker exists but cannot be trusted" };
  }
  if (sawNotDirectory) {
    return { status: "offline", sourceId, reason: "not-a-directory", detail: "the registered path exists but is not a directory" };
  }
  return {
    status: "offline",
    sourceId,
    reason: "not-found",
    detail: candidates.length === 0 ? "no candidate volume roots were supplied" : "no candidate root carries this source",
  };
}

/** Resolve every registered source, in registry order. */
export async function resolveSources(
  registry: LocalSourcesFile,
  options: ResolveOptions,
): Promise<SourceResolution[]> {
  return Promise.all(registry.sources.map((entry) => resolveSource(entry, options)));
}

/** Read the registry and resolve it in one step. Never scans the archive. */
export async function resolveRegistry(
  options: ResolveOptions,
  file = defaultRegistryPath(),
): Promise<SourceResolution[]> {
  return resolveSources(await readRegistry(file), options);
}

function candidateRoots(
  entry: LocalSourceRegistration,
  options: ResolveOptions,
): Array<{ root: string; origin: SourceLocation["matchedBy"] }> {
  const out: Array<{ root: string; origin: SourceLocation["matchedBy"] }> = [];
  const seen = new Set<string>();
  const push = (root: string, origin: SourceLocation["matchedBy"]) => {
    if (!root || !isAbsolute(root)) return;
    const key = canonicalKey(root);
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ root, origin });
  };

  for (const root of options.volumeRoots) push(root, "volume-root");
  if (options.useLastMountPath !== false && entry.lastMountPath) push(entry.lastMountPath, "last-mount-path");
  return out;
}

/* ----------------------------------------------------------------- helpers */

/**
 * Resolve a directory and prove it is a real directory under a real root.
 * `realpath` is what catches a junction inside the card pointing elsewhere;
 * the lexical check in `sourceDir` cannot.
 */
async function realDirectory(
  root: string,
  target: string,
): Promise<{ kind: "ok"; path: string } | { kind: "missing" } | { kind: "not-a-directory" } | { kind: "escape" }> {
  let realRoot: string;
  let realTarget: string;
  try {
    realRoot = await realpath(root);
  } catch {
    return { kind: "missing" };
  }
  try {
    realTarget = await realpath(target);
  } catch {
    return { kind: "missing" };
  }
  try {
    if (!(await stat(realTarget)).isDirectory()) return { kind: "not-a-directory" };
  } catch {
    return { kind: "missing" };
  }
  return isInside(realRoot, realTarget) ? { kind: "ok", path: realTarget } : { kind: "escape" };
}

function newSourceId(): string {
  return `local-${randomBytes(10).toString("hex")}`;
}

function cleanLabel(raw: string): string {
  if (typeof raw !== "string") throw new LocalSourceError("invalid-label", "label is not a string");
  const label = raw.trim();
  if (!label) throw new LocalSourceError("invalid-label", "label is empty");
  if (label.length > MAX_LABEL) throw new LocalSourceError("invalid-label", `label is longer than ${MAX_LABEL} characters`);
  if (/[\u0000-\u001f\u007f]/.test(label)) throw new LocalSourceError("invalid-label", "label contains control characters");
  return label;
}

function isoTime(at?: string): string {
  if (at === undefined) return new Date().toISOString();
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) throw new LocalSourceError("invalid-time", at);
  return date.toISOString();
}

/** Exposed for callers that want to validate an id before building a ref. */
export function isSourceId(value: string): boolean {
  return SOURCE_ID.test(value);
}
