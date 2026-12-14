import { lstat, readdir, readFile, stat } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { dataFile } from "./paths.js";
import { writeFileAtomic } from "./atomicWrite.js";
import type { ArchiveIndexFile, HomeIndexFile, PhotoShard, SearchIndexFile, TranslationFile } from "@travel-archive/shared";
import { CONTENT_LANGUAGES, SCHEMA_VERSION } from "@travel-archive/shared";
import { assertNotShrinking, indexRecords, shardRecords } from "./writeGuard.js";
import { HOME_SCHEMA } from "./homeSchema.js";
import { ensureRegistryVersionForSource, isSourceId } from "./localSources.js";
import { mirrorLocalFile } from "./localMirror.js";

/**
 * The local photo source's own store, under `data/local/`.
 *
 * This is deliberately a separate store from the OneDrive archive: nothing here
 * is uploaded, synced, or allowed to mark the OneDrive replica dirty. A local
 * source's index, shards and search data must never be merged into the shared
 * `index.json`, `photos/<month>.json` or `search.json` — a combined view is a
 * response, never a file this module writes.
 *
 * Layout:
 *
 *   data/local/sources.json                  registered source identities
 *   data/local/sources/<sourceId>/index.json  one source's nav + day structure
 *   data/local/sources/<sourceId>/photos/     that source's monthly shards
 *   data/local/sources/<sourceId>/search.json that source's search index
 *   data/local/sources/<sourceId>/home.json   that source's map and day-outs
 *   data/local/sources/<sourceId>/trips.json  that source's trip definitions
 *   data/local/sources/<sourceId>/i18n/       that source's translations
 *
 * Only `dataFile("local", ...)` is ever used, every path is checked to stay
 * inside that directory, and every write is atomic (`writeFileAtomic`) because
 * a truncated local index is data loss, not a disposable cache.
 *
 * A missing file is an empty local archive. A file that exists but cannot be
 * read or parsed is an error: treating corruption as "no data" is how a later
 * scan rewrites a populated store from nothing.
 */

export const LOCAL_INDEX_FILE = "index.json";
export const LOCAL_HOME_FILE = "home.json";
export const LOCAL_SEARCH_FILE = "search.json";
export const LOCAL_PHOTOS_DIR = "photos";
export const LOCAL_SOURCES_DIR = "sources";

const MONTH_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;

/** The local store's root, `data/local`. */
function localDir(): string {
  return dataFile("local");
}

/**
 * A path inside `data/local`, or a throw.
 *
 * Segments are joined and resolved, then checked against the root so a caller
 * that reaches this helper with `..` or an absolute segment cannot write (or
 * read) outside the local store. Month validation below is the first gate; this
 * is the one that holds even if a future caller forgets it.
 */
function localPath(...segments: string[]): string {
  const root = resolve(localDir());
  const target = resolve(dataFile("local", ...segments));
  if (target !== root && !target.startsWith(root.endsWith(sep) ? root : root + sep)) {
    throw new Error(`Refusing a local archive path outside ${root}: ${target}`);
  }
  return target;
}

/** A source ID is a path component only after validation against the registry contract. */
export function validateLocalSourceId(sourceId: string): string {
  if (!isSourceId(sourceId)) throw new Error(`Invalid local source ID ${JSON.stringify(sourceId)}.`);
  return sourceId;
}

function sourceRoot(sourceId: string): string {
  return localPath(LOCAL_SOURCES_DIR, validateLocalSourceId(sourceId));
}

function sourcePath(sourceId: string, ...segments: string[]): string {
  const root = resolve(sourceRoot(sourceId));
  const target = resolve(dataFile("local", LOCAL_SOURCES_DIR, validateLocalSourceId(sourceId), ...segments));
  if (target !== root && !target.startsWith(root.endsWith(sep) ? root : root + sep)) {
    throw new Error(`Refusing a local source path outside ${root}: ${target}`);
  }
  return target;
}

function assertIndexSource(index: ArchiveIndexFile, sourceId: string): void {
  const prefix = `local:${sourceId}:`;
  for (const section of index.sections) {
    for (const day of section.days) {
      if (day.photoIds.some((id) => !id.startsWith(prefix))) {
        throw new Error(`Local index for ${sourceId} contains a photo ID from another source.`);
      }
    }
  }
}

function assertShardSource(shard: PhotoShard, sourceId: string): void {
  for (const photo of Object.values(shard.photos)) {
    if (photo.source?.kind !== "local" || photo.source.sourceId !== sourceId) {
      throw new Error(`Local shard for ${sourceId} contains a record from another source.`);
    }
  }
}

/**
 * Throws unless `month` is exactly `yyyy-mm`, and returns it.
 *
 * The month is part of a file name, so this is a path-safety check as much as a
 * format check: `../index`, `2025-4` and `2025-13` are all refused rather than
 * silently normalized into a path that points somewhere else.
 */
export function validateLocalMonth(month: string): string {
  if (typeof month !== "string" || !MONTH_PATTERN.test(month)) {
    throw new Error(`Invalid local archive month ${JSON.stringify(month)}: expected yyyy-mm, e.g. 2025-04.`);
  }
  return month;
}

/** The shard file for a validated month. */
function shardPath(sourceId: string, month: string): string {
  return sourcePath(sourceId, LOCAL_PHOTOS_DIR, `${validateLocalMonth(month)}.json`);
}

function isNotFound(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

/**
 * Reads JSON, returning null only when the file genuinely does not exist.
 *
 * Any other read error and any parse error are rethrown. `metadataRead.test.ts`
 * records why: a failed read that became "nothing there" once let a scan rewrite
 * a 33,059-record index from a single month. Local data deserves the same rule.
 */
async function readJson<T>(file: string): Promise<T | null> {
  let text: string;
  try {
    text = await readFile(file, "utf-8");
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }

  try {
    return JSON.parse(text) as T;
  } catch (error) {
    throw new Error(`Local archive file is not valid JSON: ${file}`, { cause: error });
  }
}

/** Refuse an unpartitioned authoritative file instead of presenting it as an empty source. */
export async function assertNoLegacyLocalFile(...segments: string[]): Promise<void> {
  const file = localPath(...segments);
  let exists = false;
  try {
    await lstat(file);
    exists = true;
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }
  if (exists) {
    throw new Error(
      `Legacy flat local archive data at data/local/${segments.join("/")} requires an explicit migration. Existing files were left untouched.`,
    );
  }
}

/** An empty local index — no months and no sections until a local scan writes them. */
export function emptyLocalIndex(): ArchiveIndexFile {
  return { schemaVersion: SCHEMA_VERSION, generatedAt: new Date().toISOString(), months: [], sections: [] };
}

/** An empty shard for `month`, used when that month has never been scanned. */
export function emptyLocalShard(month: string): PhotoShard {
  return { month: validateLocalMonth(month), generatedAt: new Date().toISOString(), photos: {} };
}

/** The local index, or an empty one when no local source has been indexed yet. */
export async function loadLocalIndex(sourceId: string): Promise<ArchiveIndexFile> {
  const existing = await readJson<ArchiveIndexFile>(sourcePath(sourceId, LOCAL_INDEX_FILE));
  if (!existing) {
    await assertNoLegacyLocalFile(LOCAL_INDEX_FILE);
    await assertNoLegacyLocalFile(LOCAL_PHOTOS_DIR);
    await assertNoLegacyLocalFile("trips.json");
    await assertNoLegacyLocalFile("i18n");
    return emptyLocalIndex();
  }

  if (existing.schemaVersion > SCHEMA_VERSION) {
    throw new Error(
      `data/local/${LOCAL_SOURCES_DIR}/${sourceId}/${LOCAL_INDEX_FILE} is schema v${existing.schemaVersion}, newer than this build's v${SCHEMA_VERSION}. ` +
        `Update the pipeline rather than overwriting the local store.`,
    );
  }
  assertIndexSource(existing, sourceId);
  return existing;
}

/** Writes the local index atomically. Never touches the shared archive. */
export async function saveLocalIndex(sourceId: string, index: ArchiveIndexFile): Promise<void> {
  const validSourceId = validateLocalSourceId(sourceId);
  assertIndexSource(index, validSourceId);
  await assertNotShrinking(`local/${LOCAL_SOURCES_DIR}/${validSourceId}/${LOCAL_INDEX_FILE}`, indexRecords(index), indexRecords);
  index.schemaVersion = SCHEMA_VERSION;
  index.generatedAt = new Date().toISOString();
  await ensureRegistryVersionForSource(validSourceId);
  const body = JSON.stringify(index, null, 2);
  await writeFileAtomic(sourcePath(validSourceId, LOCAL_INDEX_FILE), body);
  await mirrorLocalFile(validSourceId, [LOCAL_INDEX_FILE], body);
}

/** The local map index, or null until local place data has been derived. */
export async function loadLocalHomeIndex(sourceId: string): Promise<HomeIndexFile | null> {
  const existing = await readJson<HomeIndexFile>(sourcePath(sourceId, LOCAL_HOME_FILE));
  if (existing && existing.schemaVersion > HOME_SCHEMA) {
    throw new Error(
      `data/local/${LOCAL_SOURCES_DIR}/${sourceId}/${LOCAL_HOME_FILE} is schema v${existing.schemaVersion}, newer than this build's v${HOME_SCHEMA}.`,
    );
  }
  return existing;
}

/** Writes only the local derived home data. It has no upload or dirty path. */
export async function saveLocalHomeIndex(sourceId: string, file: HomeIndexFile): Promise<number> {
  if (file.schemaVersion > HOME_SCHEMA) {
    throw new Error(`Cannot save local home schema v${file.schemaVersion}; this build supports v${HOME_SCHEMA}.`);
  }
  file.builtAt = new Date().toISOString();
  const body = JSON.stringify(file);
  await writeFileAtomic(sourcePath(sourceId, LOCAL_HOME_FILE), body);
  await mirrorLocalFile(sourceId, [LOCAL_HOME_FILE], body);
  return Buffer.byteLength(body);
}

/** One month of local records, or an empty shard when it has never been scanned. */
export async function loadLocalShard(sourceId: string, month: string): Promise<PhotoShard> {
  const validMonth = validateLocalMonth(month);
  const existing = await readJson<PhotoShard>(shardPath(sourceId, validMonth));
  if (!existing) {
    await assertNoLegacyLocalFile(LOCAL_PHOTOS_DIR, `${validMonth}.json`);
    return emptyLocalShard(validMonth);
  }

  // A file in this month's slot that claims another month is corruption, not a
  // shard to merge: silently returning it would put records under the wrong key.
  if (existing.month !== validMonth) {
    throw new Error(
      `data/local/${LOCAL_PHOTOS_DIR}/${validMonth}.json holds month ${JSON.stringify(existing.month)}; expected ${validMonth}.`,
    );
  }
  assertShardSource(existing, sourceId);
  return existing;
}

/** Whether a shard file physically exists, independent of the local index. */
export async function hasLocalShard(sourceId: string, month: string): Promise<boolean> {
  try {
    return (await stat(shardPath(sourceId, month))).isFile();
  } catch (error) {
    if (isNotFound(error)) return false;
    throw error;
  }
}

/** Writes one local month atomically, keyed by its own `month`. Never uploaded. */
export async function saveLocalShard(sourceId: string, shard: PhotoShard): Promise<void> {
  const month = validateLocalMonth(shard.month);
  const validSourceId = validateLocalSourceId(sourceId);
  assertShardSource(shard, validSourceId);
  await assertNotShrinking(
    `local/${LOCAL_SOURCES_DIR}/${validSourceId}/${LOCAL_PHOTOS_DIR}/${month}.json`,
    shardRecords(shard),
    shardRecords,
  );
  shard.generatedAt = new Date().toISOString();
  const body = JSON.stringify(shard, null, 2);
  await writeFileAtomic(shardPath(validSourceId, month), body);
  await mirrorLocalFile(validSourceId, [LOCAL_PHOTOS_DIR, `${month}.json`], body);
}

/** The local search index, or null when it has not been built yet. */
export async function loadLocalSearchIndex(sourceId: string): Promise<SearchIndexFile | null> {
  return readJson<SearchIndexFile>(sourcePath(sourceId, LOCAL_SEARCH_FILE));
}

/**
 * Writes the local search index atomically and compactly, returning its size.
 *
 * Derived data, like the shared search index: losing it costs a rebuild, so it
 * carries no dirty flag — and being local-only, it must never be uploaded.
 */
export async function saveLocalSearchIndex(sourceId: string, file: SearchIndexFile): Promise<number> {
  const body = JSON.stringify(file);
  await writeFileAtomic(sourcePath(sourceId, LOCAL_SEARCH_FILE), body);
  await mirrorLocalFile(sourceId, [LOCAL_SEARCH_FILE], body);
  return Buffer.byteLength(body);
}

function validateLocalLanguage(lang: string): string {
  if (!(CONTENT_LANGUAGES as readonly string[]).includes(lang)) {
    throw new Error(`Unsupported local translation language ${JSON.stringify(lang)}.`);
  }
  return lang;
}

function translationPath(sourceId: string, lang: string, part: string): string {
  const validLang = validateLocalLanguage(lang);
  if (part === "index") return sourcePath(sourceId, "i18n", validLang, "index.json");
  const validMonth = validateLocalMonth(part);
  return sourcePath(sourceId, "i18n", validLang, "photos", `${validMonth}.json`);
}

export function emptyLocalTranslations(sourceId: string, lang: string, part: string): TranslationFile {
  const validLang = validateLocalLanguage(lang);
  translationPath(sourceId, validLang, part);
  const file: TranslationFile = {
    lang: validLang,
    sourceLang: "en",
    generatedAt: new Date().toISOString(),
    entries: {},
  };
  if (part === "index") {
    file.parts = [];
    file.owner = {};
    file.tripOwner = {};
  }
  return file;
}

/** Reads only `data/local/i18n`; a missing sidecar is an empty local file. */
export async function loadLocalTranslations(sourceId: string, lang: string, part: string): Promise<TranslationFile> {
  const filePath = translationPath(sourceId, lang, part);
  const file = await readJson<TranslationFile>(filePath);
  if (!file) {
    const validLang = validateLocalLanguage(lang);
    if (part === "index") await assertNoLegacyLocalFile("i18n", validLang, "index.json");
    else await assertNoLegacyLocalFile("i18n", validLang, "photos", `${validateLocalMonth(part)}.json`);
    return emptyLocalTranslations(sourceId, lang, part);
  }
  if (file.lang !== lang || file.sourceLang !== "en") {
    throw new Error(`Local translation metadata does not match ${lang}/${part}.`);
  }
  return file;
}

/** Writes a local translation sidecar atomically. No shared archive writer is involved. */
export async function saveLocalTranslations(sourceId: string, lang: string, part: string, file: TranslationFile): Promise<void> {
  validateLocalLanguage(lang);
  if (file.lang !== lang || file.sourceLang !== "en") throw new Error("Local translation metadata does not match its path.");
  file.generatedAt = new Date().toISOString();
  const body = JSON.stringify(file, null, 2);
  await writeFileAtomic(translationPath(sourceId, lang, part), body);
  const relative = part === "index" ? ["i18n", lang, "index.json"] : ["i18n", lang, "photos", `${validateLocalMonth(part)}.json`];
  await mirrorLocalFile(sourceId, relative, body);
}

/** Months with a local captions sidecar; no Graph or shared metadata reads. */
export async function localTranslationParts(sourceId: string, lang: string): Promise<string[]> {
  const validLang = validateLocalLanguage(lang);
  try {
    const files = await readdir(sourcePath(sourceId, "i18n", validLang, "photos"));
    return files
      .filter((name) => /^\d{4}-(0[1-9]|1[0-2])\.json$/.test(name))
      .map((name) => name.slice(0, -5))
      .sort();
  } catch (error) {
    if (isNotFound(error)) {
      await assertNoLegacyLocalFile("i18n", validLang, "photos");
      return [];
    }
    throw error;
  }
}
