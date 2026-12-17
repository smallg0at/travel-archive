import { lstat, readdir, readFile, realpath, stat, unlink } from "node:fs/promises";
import { basename, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { SCHEMA_VERSION } from "@travel-archive/shared";
import type { ArchiveIndexFile, PhotoShard } from "@travel-archive/shared";
import { writeFileAtomic } from "./atomicWrite.js";
import { dataFile } from "./paths.js";
import { HOME_SCHEMA } from "./homeSchema.js";
import {
  MIRROR_DIR,
  mirrorWriteErrorCode,
  writeMirrorFileStrict,
} from "./localMirror.js";
import { hashMirrorText, readMirrorBaseline, updateMirrorBaseline } from "./localMirrorState.js";
import {
  defaultRegistryPath,
  inspectSourceMarker,
  isInside,
  isSourceId,
  readRegistry,
  recordMirrorResult,
  registerSource,
  type LocalSourceRegistration,
} from "./localSources.js";

const MONTH_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;
const MAX_FILES = 4096;
const MAX_FILE_BYTES = 64 * 1024 * 1024;
const MAX_TOTAL_BYTES = 512 * 1024 * 1024;

export interface UsbMirrorSummary {
  sourceId: string;
  label: string;
  months: number;
  photos: number;
  schemaVersion: number;
  generatedAt: string | null;
}

export type UsbMirrorInspection =
  | { kind: "register"; label: string }
  | { kind: "import"; mirror: UsbMirrorSummary }
  | { kind: "sync"; mirror: UsbMirrorSummary };

export type UsbMirrorErrorCode =
  | "invalid-path"
  | "directory-missing"
  | "marker-invalid"
  | "mirror-incomplete"
  | "mirror-corrupt"
  | "mirror-unsupported"
  | "mirror-source-mismatch"
  | "mirror-too-large"
  | "not-a-mirror"
  | "sync-conflict"
  | "mirror-disabled"
  | "mirror-write-failed";

export class UsbMirrorError extends Error {
  readonly code: UsbMirrorErrorCode;
  readonly detail: string;
  readonly conflicts?: string[];
  readonly canPreferLocal?: boolean;

  constructor(
    code: UsbMirrorErrorCode,
    detail = "",
    extra: { conflicts?: string[]; canPreferLocal?: boolean } = {},
  ) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = "UsbMirrorError";
    this.code = code;
    this.detail = detail;
    this.conflicts = extra.conflicts;
    this.canPreferLocal = extra.canPreferLocal;
  }
}

interface LoadedFile {
  text: string;
  hash: string;
}

interface LoadedMirror {
  sourceId: string;
  label: string;
  directoryPath: string;
  volumeRoot: string;
  relativeDir: string;
  files: Map<string, LoadedFile>;
  summary: UsbMirrorSummary;
}

type DirectoryInspection =
  | { kind: "register"; label: string; directoryPath: string }
  | ({ kind: "mirror" } & LoadedMirror);

export interface UsbMirrorApplyResult {
  action: "imported" | "synced";
  source: LocalSourceRegistration;
  mirror: UsbMirrorSummary;
  pulled: number;
  pushed: number;
  unchanged: number;
  localOnly: number;
  mirrorError: string | null;
}

function folderLabel(directory: string): string {
  return basename(directory) || "Local source";
}

function safeRelative(rel: string): boolean {
  if (!rel || rel.startsWith("/") || rel.includes("\\") || rel.endsWith("/")) return false;
  return rel.split("/").every((segment) => {
    if (!segment || segment === "." || segment === ".." || segment.startsWith(".")) return false;
    return !/[:]/.test(segment);
  });
}

function relativeFromText(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw) return null;
  const normalized = raw.replace(/\\/g, "/");
  if (normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) return null;
  const segments = normalized.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === ".." || segment.includes(":"))) return null;
  return normalized;
}

function parseJson(text: string, rel: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new UsbMirrorError("mirror-corrupt", `${rel} is not valid JSON`);
  }
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

async function walkJsonFiles(
  root: string,
  options: { strictSymlinks: boolean },
): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  let totalBytes = 0;

  const walk = async (directory: string, relativeDir: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const abs = join(directory, entry.name);
      const rel = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) {
        if (options.strictSymlinks) throw new UsbMirrorError("mirror-corrupt", `symbolic link in mirror: ${rel}`);
        continue;
      }
      if (entry.isDirectory()) {
        if (options.strictSymlinks) {
          let real: string;
          try {
            real = await realpath(abs);
          } catch {
            throw new UsbMirrorError("mirror-corrupt", `mirror directory cannot be resolved: ${rel}`);
          }
          if (!isInside(root, real)) throw new UsbMirrorError("mirror-corrupt", `mirror directory escapes its root: ${rel}`);
        }
        await walk(abs, rel);
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      if (!safeRelative(rel)) throw new UsbMirrorError("mirror-corrupt", `unsafe file path: ${rel}`);
      if (files.size >= MAX_FILES) throw new UsbMirrorError("mirror-too-large", "too many JSON files in mirror");
      const info = await lstat(abs);
      if (!info.isFile() || info.isSymbolicLink()) throw new UsbMirrorError("mirror-corrupt", `not a regular file: ${rel}`);
      if (info.size > MAX_FILE_BYTES) throw new UsbMirrorError("mirror-too-large", `${rel} is too large`);
      totalBytes += info.size;
      if (totalBytes > MAX_TOTAL_BYTES) throw new UsbMirrorError("mirror-too-large", "mirror is too large");
      const buffer = await readFile(abs);
      files.set(rel, buffer.toString("utf-8"));
    }
  };

  await walk(root, "");
  return files;
}

function validateIndex(text: string, sourceId: string): ArchiveIndexFile {
  const raw = asObject(parseJson(text, "index.json"));
  if (!raw) throw new UsbMirrorError("mirror-corrupt", "index.json is not an object");
  const schemaVersion = raw.schemaVersion;
  if (typeof schemaVersion !== "number" || !Number.isInteger(schemaVersion) || schemaVersion < 1) {
    throw new UsbMirrorError("mirror-corrupt", "index.json has no valid schemaVersion");
  }
  if (schemaVersion > SCHEMA_VERSION) {
    throw new UsbMirrorError("mirror-unsupported", `mirror schema v${schemaVersion} is newer than this build's v${SCHEMA_VERSION}`);
  }
  if (!Array.isArray(raw.months) || !Array.isArray(raw.sections)) {
    throw new UsbMirrorError("mirror-corrupt", "index.json is missing months or sections");
  }
  const prefix = `local:${sourceId}:`;
  for (const section of raw.sections) {
    const sec = asObject(section);
    if (!sec || !Array.isArray(sec.days)) throw new UsbMirrorError("mirror-corrupt", "index.json has an invalid section");
    for (const day of sec.days) {
      const record = asObject(day);
      if (!record || !Array.isArray(record.photoIds)) {
        throw new UsbMirrorError("mirror-corrupt", "index.json has a day without photoIds");
      }
      if (record.photoIds.some((id) => typeof id !== "string" || !id.startsWith(prefix))) {
        throw new UsbMirrorError("mirror-source-mismatch", `index.json references a photo outside ${sourceId}`);
      }
    }
  }
  const months = new Set<string>();
  for (const month of raw.months) {
    const entry = asObject(month);
    if (!entry || typeof entry.month !== "string" || !MONTH_PATTERN.test(entry.month)) {
      throw new UsbMirrorError("mirror-corrupt", "index.json has an invalid month entry");
    }
    if (months.has(entry.month)) throw new UsbMirrorError("mirror-corrupt", `duplicate month ${entry.month}`);
    months.add(entry.month);
  }
  return raw as unknown as ArchiveIndexFile;
}

function validateShard(text: string, rel: string, month: string, sourceId: string): number {
  const raw = asObject(parseJson(text, rel));
  if (!raw) throw new UsbMirrorError("mirror-corrupt", `${rel} is not an object`);
  if (raw.month !== month) throw new UsbMirrorError("mirror-corrupt", `${rel} claims month ${String(raw.month)}`);
  const photos = asObject(raw.photos);
  if (!photos) throw new UsbMirrorError("mirror-corrupt", `${rel} has no photos object`);
  const prefix = `local:${sourceId}:`;
  let count = 0;
  for (const [id, rawPhoto] of Object.entries(photos)) {
    const photo = asObject(rawPhoto);
    if (!photo) throw new UsbMirrorError("mirror-corrupt", `${rel} has an invalid photo record`);
    if (photo.id !== id || typeof id !== "string" || !id.startsWith(prefix)) {
      throw new UsbMirrorError("mirror-source-mismatch", `${rel} contains a photo outside ${sourceId}`);
    }
    const source = asObject(photo.source);
    if (!source || source.kind !== "local" || source.sourceId !== sourceId) {
      throw new UsbMirrorError("mirror-source-mismatch", `${rel} contains a photo from another source`);
    }
    if (!relativeFromText(source.relativePath)) {
      throw new UsbMirrorError("mirror-corrupt", `${rel} contains an unsafe photo path`);
    }
    count++;
  }
  return count;
}

function validateMirrorFiles(
  files: Map<string, string>,
  directory: string,
  markerLabel: string,
  sourceId: string,
): { files: Map<string, LoadedFile>; summary: UsbMirrorSummary } {
  const indexText = files.get("index.json");
  if (indexText === undefined) throw new UsbMirrorError("mirror-incomplete", "mirror has no index.json");
  const index = validateIndex(indexText, sourceId);
  const expectedMonths = new Set(index.months.map((entry) => entry.month));
  let photoCount = 0;
  for (const [rel, text] of files) {
    if (rel.startsWith("photos/")) {
      const match = /^photos\/(\d{4}-(?:0[1-9]|1[0-2]))\.json$/.exec(rel);
      if (!match) throw new UsbMirrorError("mirror-corrupt", `unexpected shard path: ${rel}`);
      photoCount += validateShard(text, rel, match[1], sourceId);
      continue;
    }
    if (rel === "index.json") continue;
    const parsed = parseJson(text, rel);
    if (rel === "home.json") {
      const home = asObject(parsed);
      if (!home) throw new UsbMirrorError("mirror-corrupt", "home.json is not an object");
      if (typeof home.schemaVersion === "number" && home.schemaVersion > HOME_SCHEMA) {
        throw new UsbMirrorError("mirror-unsupported", `home.json schema v${home.schemaVersion} is newer than this build`);
      }
    } else if (!asObject(parsed) && !Array.isArray(parsed)) {
      throw new UsbMirrorError("mirror-corrupt", `${rel} is not valid archive metadata`);
    }
  }
  for (const month of expectedMonths) {
    if (!files.has(`photos/${month}.json`)) {
      throw new UsbMirrorError("mirror-incomplete", `mirror is missing photos/${month}.json`);
    }
  }
  const loaded = new Map<string, LoadedFile>();
  for (const [rel, text] of files) loaded.set(rel, { text, hash: hashMirrorText(text) });
  const cleanLabel = markerLabel.trim() || folderLabel(directory);
  const generatedAt = typeof index.generatedAt === "string" ? index.generatedAt : null;
  return {
    files: loaded,
    summary: {
      sourceId,
      label: cleanLabel,
      months: index.months.length,
      photos: photoCount,
      schemaVersion: index.schemaVersion,
      generatedAt,
    },
  };
}

async function inspectDirectory(rawPath: string): Promise<DirectoryInspection> {
  if (typeof rawPath !== "string" || !rawPath.trim() || !isAbsolute(rawPath.trim())) {
    throw new UsbMirrorError("invalid-path", "folder path must be absolute");
  }
  let directory: string;
  try {
    directory = await realpath(resolve(rawPath.trim()));
  } catch {
    throw new UsbMirrorError("directory-missing", rawPath);
  }
  try {
    if (!(await stat(directory)).isDirectory()) throw new UsbMirrorError("directory-missing", "not a directory");
  } catch (error) {
    if (error instanceof UsbMirrorError) throw error;
    throw new UsbMirrorError("directory-missing", rawPath);
  }

  const marker = await inspectSourceMarker(directory);
  const mirrorPath = join(directory, MIRROR_DIR);
  let mirrorStat = null;
  try {
    mirrorStat = await lstat(mirrorPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" && (error as NodeJS.ErrnoException).code !== "ENOTDIR") throw error;
  }

  if (!mirrorStat) {
    if (marker.state === "invalid") throw new UsbMirrorError("marker-invalid", marker.reason);
    return {
      kind: "register",
      label: marker.state === "valid" ? marker.marker.label.trim() || folderLabel(directory) : folderLabel(directory),
      directoryPath: directory,
    };
  }
  if (marker.state !== "valid") {
    throw new UsbMirrorError(
      "marker-invalid",
      marker.state === "invalid" ? marker.reason : "mirror exists without a source marker",
    );
  }
  if (mirrorStat.isSymbolicLink() || !mirrorStat.isDirectory()) {
    throw new UsbMirrorError("mirror-incomplete", ".travel-archive is not a plain directory");
  }
  let realMirror: string;
  try {
    realMirror = await realpath(mirrorPath);
  } catch {
    throw new UsbMirrorError("mirror-incomplete", ".travel-archive cannot be read");
  }
  if (!isInside(directory, realMirror)) {
    throw new UsbMirrorError("mirror-incomplete", ".travel-archive resolves outside the source folder");
  }

  const sourceId = marker.marker.sourceId;
  if (!isSourceId(sourceId)) throw new UsbMirrorError("marker-invalid", "source id is not valid");
  let rawFiles: Map<string, string>;
  try {
    rawFiles = await walkJsonFiles(realMirror, { strictSymlinks: true });
  } catch (error) {
    if (error instanceof UsbMirrorError) throw error;
    throw new UsbMirrorError("mirror-incomplete", (error as Error).message);
  }
  const validated = validateMirrorFiles(rawFiles, directory, marker.marker.label, sourceId);
  const volumeRoot = parse(directory).root;
  let relativeDir = relative(volumeRoot, directory).split(sep).join("/");
  if (relativeDir.startsWith("..")) relativeDir = "";
  return {
    kind: "mirror",
    sourceId,
    label: validated.summary.label,
    directoryPath: directory,
    volumeRoot,
    relativeDir,
    files: validated.files,
    summary: validated.summary,
  };
}

/** Read-only inspection used by the Settings confirmation step. Never writes anything. */
export async function inspectUsbMirror(directoryPath: string): Promise<UsbMirrorInspection> {
  const inspected = await inspectDirectory(directoryPath);
  if (inspected.kind === "register") return { kind: "register", label: inspected.label };
  const registry = await readRegistry(defaultRegistryPath());
  const registered = registry.sources.some((entry) => entry.sourceId === inspected.sourceId);
  return { kind: registered ? "sync" : "import", mirror: inspected.summary };
}

async function readHostFiles(sourceId: string): Promise<Map<string, LoadedFile>> {
  const root = dataFile("local", "sources", sourceId);
  const raw = await walkJsonFiles(root, { strictSymlinks: false });
  const out = new Map<string, LoadedFile>();
  for (const [rel, text] of raw) out.set(rel, { text, hash: hashMirrorText(text) });
  return out;
}

function hostPath(sourceId: string, rel: string): string {
  if (!safeRelative(rel)) throw new UsbMirrorError("mirror-corrupt", `unsafe metadata path: ${rel}`);
  const root = resolve(dataFile("local", "sources", sourceId));
  const target = resolve(root, ...rel.split("/"));
  if (!isInside(root, target)) throw new UsbMirrorError("mirror-corrupt", `metadata path escapes host store: ${rel}`);
  return target;
}

async function importFreshMirror(loaded: LoadedMirror): Promise<{ importedFiles: number }> {
  const existingHost = await readHostFiles(loaded.sourceId);
  for (const [rel, file] of loaded.files) {
    await writeFileAtomic(hostPath(loaded.sourceId, rel), file.text);
  }
  for (const rel of existingHost.keys()) {
    if (!loaded.files.has(rel)) await unlink(hostPath(loaded.sourceId, rel)).catch(() => {});
  }
  const oldBaseline = await readMirrorBaseline(loaded.sourceId);
  const updates: Record<string, string | null> = {};
  for (const rel of Object.keys(oldBaseline)) if (!loaded.files.has(rel)) updates[rel] = null;
  for (const [rel, file] of loaded.files) updates[rel] = file.hash;
  await updateMirrorBaseline(loaded.sourceId, updates);
  return { importedFiles: loaded.files.size };
}

interface SyncOutcome {
  source: LocalSourceRegistration;
  pulled: number;
  pushed: number;
  unchanged: number;
  localOnly: number;
  mirrorError: string | null;
}

async function syncExistingMirror(
  loaded: LoadedMirror,
  entry: LocalSourceRegistration,
  resolution: "local" | "mirror" | undefined,
): Promise<SyncOutcome> {
  const host = await readHostFiles(loaded.sourceId);
  const baseline = await readMirrorBaseline(loaded.sourceId);
  const mirrorEnabled = entry.mirror !== false;
  const rels = new Set<string>([...host.keys(), ...loaded.files.keys(), ...Object.keys(baseline)]);
  type Op =
    | { rel: string; kind: "pull"; file: LoadedFile }
    | { rel: string; kind: "push"; file: LoadedFile }
    | { rel: string; kind: "unchanged"; hash: string }
    | { rel: string; kind: "skip" }
    | { rel: string; kind: "conflict" }
    | { rel: string; kind: "drop" };
  const ops: Op[] = [];
  const conflicts: string[] = [];

  for (const rel of [...rels].sort()) {
    if (!safeRelative(rel)) continue;
    const h = host.get(rel);
    const m = loaded.files.get(rel);
    const b = baseline[rel];
    if (!h && !m) {
      ops.push({ rel, kind: "drop" });
      continue;
    }
    if (h && m && h.hash === m.hash) {
      ops.push({ rel, kind: "unchanged", hash: h.hash });
      continue;
    }
    if (!h && m) {
      ops.push({ rel, kind: "pull", file: m });
      continue;
    }
    if (h && !m) {
      ops.push(mirrorEnabled ? { rel, kind: "push", file: h } : { rel, kind: "skip" });
      continue;
    }
    if (h && m) {
      if (b && h.hash === b) {
        ops.push({ rel, kind: "pull", file: m });
      } else if (b && m.hash === b) {
        ops.push(mirrorEnabled ? { rel, kind: "push", file: h } : { rel, kind: "skip" });
      } else if (resolution === "mirror") {
        ops.push({ rel, kind: "pull", file: m });
      } else if (resolution === "local") {
        if (!mirrorEnabled) throw new UsbMirrorError("mirror-disabled", "mirror writes are off for this source");
        ops.push({ rel, kind: "push", file: h });
      } else {
        ops.push({ rel, kind: "conflict" });
        conflicts.push(rel);
      }
    }
  }

  if (conflicts.length > 0) {
    throw new UsbMirrorError("sync-conflict", "the same files changed on this computer and the USB mirror", {
      conflicts,
      canPreferLocal: mirrorEnabled,
    });
  }

  let pulled = 0;
  let pushed = 0;
  let unchanged = 0;
  let localOnly = 0;
  let mirrorError: string | null = null;
  let mirrorWriteFailed = false;
  const baselineUpdates: Record<string, string | null> = {};

  for (const op of ops) {
    if (op.kind === "drop") {
      baselineUpdates[op.rel] = null;
    } else if (op.kind === "unchanged") {
      unchanged++;
      baselineUpdates[op.rel] = op.hash;
    } else if (op.kind === "skip") {
      localOnly++;
    } else if (op.kind === "pull") {
      await writeFileAtomic(hostPath(loaded.sourceId, op.rel), op.file.text);
      pulled++;
      baselineUpdates[op.rel] = op.file.hash;
    } else if (op.kind === "push") {
      try {
        await writeMirrorFileStrict(loaded.directoryPath, op.rel.split("/"), op.file.text);
        pushed++;
        baselineUpdates[op.rel] = op.file.hash;
      } catch (error) {
        mirrorWriteFailed = true;
        mirrorError = mirrorWriteErrorCode(error);
      }
    }
  }
  if (Object.keys(baselineUpdates).length > 0) await updateMirrorBaseline(loaded.sourceId, baselineUpdates);

  const source = await registerSource({
    volumeRoot: loaded.volumeRoot,
    relativeDir: loaded.relativeDir,
    label: entry.label,
    sourceId: loaded.sourceId,
    ignore: entry.ignore,
  });
  if (pushed > 0 && !mirrorWriteFailed) {
    await recordMirrorResult(loaded.sourceId, {
      mirrorLastWriteAt: new Date().toISOString(),
      mirrorLastError: null,
    });
  } else if (mirrorWriteFailed && mirrorError) {
    await recordMirrorResult(loaded.sourceId, { mirrorLastError: mirrorError });
  }
  return { source, pulled, pushed, unchanged, localOnly, mirrorError };
}

/**
 * Confirm step after inspection: either imports a mirror on a computer that has
 * never registered the source, or syncs it with the existing host copy.
 */
export async function applyUsbMirror(
  directoryPath: string,
  options: { resolution?: "local" | "mirror" } = {},
): Promise<UsbMirrorApplyResult> {
  const inspected = await inspectDirectory(directoryPath);
  if (inspected.kind === "register") {
    throw new UsbMirrorError("not-a-mirror", "this folder has no .travel-archive mirror");
  }
  const registry = await readRegistry(defaultRegistryPath());
  const entry = registry.sources.find((item) => item.sourceId === inspected.sourceId);
  if (!entry) {
    await importFreshMirror(inspected);
    const source = await registerSource({
      volumeRoot: inspected.volumeRoot,
      relativeDir: inspected.relativeDir,
      label: inspected.label,
      sourceId: inspected.sourceId,
    });
    return {
      action: "imported",
      source,
      mirror: inspected.summary,
      pulled: inspected.files.size,
      pushed: 0,
      unchanged: 0,
      localOnly: 0,
      mirrorError: null,
    };
  }

  const synced = await syncExistingMirror(inspected, entry, options.resolution);
  return {
    action: "synced",
    source: synced.source,
    mirror: inspected.summary,
    pulled: synced.pulled,
    pushed: synced.pushed,
    unchanged: synced.unchanged,
    localOnly: synced.localOnly,
    mirrorError: synced.mirrorError,
  };
}
