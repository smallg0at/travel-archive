import type { ArchiveIndexFile, PhotoShard } from "@travel-archive/shared";
import { SCHEMA_VERSION } from "@travel-archive/shared";

/**
 * Runtime shape validation for archive JSON read at the boundary.
 *
 * `JSON.parse(...) as T` only asserts a type to the compiler; a truncated or
 * wrong-shaped file then fails much later (or silently) while the reader draws
 * it. These checks are deliberately tolerant of older schema files: fields
 * added by later versions may be absent, and local/composite source shapes are
 * accepted. Known fields are checked when present, and the core structural
 * fields needed to walk an index/shard are required.
 *
 * The validator is intentionally dependency-free and returns the input typed as
 * the archive shape so callers do not need a cast.
 */
export class ArchiveSchemaError extends Error {
  constructor(
    readonly file: string,
    readonly field: string,
    reason: string,
  ) {
    super(`Invalid archive JSON ${file}: ${field} ${reason}`);
    this.name = "ArchiveSchemaError";
  }
}

type JsonObject = Record<string, unknown>;

function kindOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "string") {
    const shown = value.length > 60 ? `${value.slice(0, 57)}...` : value;
    return `string ${JSON.stringify(shown)}`;
  }
  if (typeof value === "number" || typeof value === "boolean") return `${typeof value} ${String(value)}`;
  return typeof value;
}

function joinField(base: string, key: string): string {
  return `${base}.${key}`;
}

function itemField(base: string, index: number): string {
  return `${base}[${index}]`;
}

function keyField(base: string, key: string): string {
  return `${base}[${JSON.stringify(key)}]`;
}

function has(obj: JsonObject, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key) && obj[key] !== undefined;
}

function asObject(value: unknown, file: string, field: string): JsonObject {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ArchiveSchemaError(file, field, `must be an object (got ${kindOf(value)})`);
  }
  return value as JsonObject;
}

function asArray(value: unknown, file: string, field: string): unknown[] {
  if (!Array.isArray(value)) {
    throw new ArchiveSchemaError(file, field, `must be an array (got ${kindOf(value)})`);
  }
  return value;
}

function asString(value: unknown, file: string, field: string): string {
  if (typeof value !== "string") {
    throw new ArchiveSchemaError(file, field, `must be a string (got ${kindOf(value)})`);
  }
  return value;
}

function asNumber(value: unknown, file: string, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new ArchiveSchemaError(file, field, `must be a finite number (got ${kindOf(value)})`);
  }
  return value;
}

function asInteger(value: unknown, file: string, field: string): number {
  const number = asNumber(value, file, field);
  if (!Number.isInteger(number)) {
    throw new ArchiveSchemaError(file, field, `must be an integer (got ${kindOf(value)})`);
  }
  return number;
}

function asBoolean(value: unknown, file: string, field: string): boolean {
  if (typeof value !== "boolean") {
    throw new ArchiveSchemaError(file, field, `must be a boolean (got ${kindOf(value)})`);
  }
  return value;
}

function asStringOrNull(value: unknown, file: string, field: string): string | null {
  if (value === null) return null;
  return asString(value, file, field);
}

function asNumberOrNull(value: unknown, file: string, field: string): number | null {
  if (value === null) return null;
  return asNumber(value, file, field);
}

function asStringArray(value: unknown, file: string, field: string): string[] {
  const arr = asArray(value, file, field);
  arr.forEach((item, index) => asString(item, file, itemField(field, index)));
  return arr as string[];
}

function asRecordOfObjects(value: unknown, file: string, field: string): JsonObject {
  const obj = asObject(value, file, field);
  for (const key of Object.keys(obj)) asObject(obj[key], file, keyField(field, key));
  return obj;
}

function required(obj: JsonObject, key: string, file: string, base: string): unknown {
  if (!has(obj, key)) throw new ArchiveSchemaError(file, joinField(base, key), "is missing");
  return obj[key];
}

function optional(obj: JsonObject, key: string, check: (value: unknown, field: string) => void, file: string, base: string): void {
  if (!has(obj, key)) return;
  check(obj[key], joinField(base, key));
}

function requireString(obj: JsonObject, key: string, file: string, base: string): string {
  return asString(required(obj, key, file, base), file, joinField(base, key));
}

function requireArray(obj: JsonObject, key: string, file: string, base: string): unknown[] {
  return asArray(required(obj, key, file, base), file, joinField(base, key));
}

function optionalString(obj: JsonObject, key: string, file: string, base: string): void {
  optional(obj, key, (value, field) => asString(value, file, field), file, base);
}

function optionalNumber(obj: JsonObject, key: string, file: string, base: string): void {
  optional(obj, key, (value, field) => asNumber(value, file, field), file, base);
}

function optionalBoolean(obj: JsonObject, key: string, file: string, base: string): void {
  optional(obj, key, (value, field) => asBoolean(value, file, field), file, base);
}

function optionalStringOrNull(obj: JsonObject, key: string, file: string, base: string): void {
  optional(obj, key, (value, field) => asStringOrNull(value, file, field), file, base);
}

function optionalNumberOrNull(obj: JsonObject, key: string, file: string, base: string): void {
  optional(obj, key, (value, field) => asNumberOrNull(value, file, field), file, base);
}

function optionalStringArray(obj: JsonObject, key: string, file: string, base: string): void {
  optional(obj, key, (value, field) => asStringArray(value, file, field), file, base);
}

function optionalEnum(obj: JsonObject, key: string, values: readonly string[], file: string, base: string): void {
  optional(obj, key, (value, field) => {
    const text = asString(value, file, field);
    if (!values.includes(text)) {
      throw new ArchiveSchemaError(file, field, `must be one of ${values.join(", ")} (got ${JSON.stringify(text)})`);
    }
  }, file, base);
}

function validateTripEdits(value: unknown, file: string, field: string): void {
  const edits = asObject(value, file, field);
  optionalString(edits, "narrative", file, field);
  optionalString(edits, "name", file, field);
}

function validateStopEdit(value: unknown, file: string, field: string): void {
  const edit = asObject(value, file, field);
  requireString(edit, "anchorPhotoId", file, field);
  optionalString(edit, "title", file, field);
  optionalStringOrNull(edit, "summary", file, field);
}

function validateDayEdits(value: unknown, file: string, field: string): void {
  const edits = asObject(value, file, field);
  optionalString(edits, "summary", file, field);
  optional(edits, "stops", (value, stopsField) => {
    const stops = asArray(value, file, stopsField);
    stops.forEach((stop, index) => validateStopEdit(stop, file, itemField(stopsField, index)));
  }, file, field);
}

function validateHighlight(value: unknown, file: string, field: string): void {
  const highlight = asObject(value, file, field);
  optionalEnum(highlight, "size", ["full", "half", "normal"], file, field);
  optionalString(highlight, "title", file, field);
  optionalStringOrNull(highlight, "description", file, field);
  optionalStringArray(highlight, "photoIds", file, field);
  optionalStringArray(highlight, "documentPhotoIds", file, field);
  optionalStringOrNull(highlight, "documentTranslation", file, field);
}

function validateSegment(value: unknown, file: string, field: string): void {
  const segment = asObject(value, file, field);
  requireString(segment, "id", file, field);
  optionalEnum(segment, "kind", ["place", "transit"], file, field);
  optionalString(segment, "title", file, field);
  optionalStringOrNull(segment, "summary", file, field);
  optionalString(segment, "startTime", file, field);
  optionalString(segment, "endTime", file, field);
  optionalStringArray(segment, "photoIds", file, field);
  optional(segment, "highlights", (value, highlightsField) => {
    const highlights = asArray(value, file, highlightsField);
    highlights.forEach((highlight, index) => validateHighlight(highlight, file, itemField(highlightsField, index)));
  }, file, field);
}

function validateSegmentArray(value: unknown, file: string, field: string): void {
  const segments = asArray(value, file, field);
  segments.forEach((segment, index) => validateSegment(segment, file, itemField(field, index)));
}

function validateSourceGroup(value: unknown, file: string, field: string): void {
  const group = asObject(value, file, field);
  const kind = requireString(group, "kind", file, field);
  if (kind !== "onedrive" && kind !== "local") {
    throw new ArchiveSchemaError(file, joinField(field, "kind"), `must be onedrive or local (got ${JSON.stringify(kind)})`);
  }
  if (kind === "local") requireString(group, "sourceId", file, field);
  optionalString(group, "sectionId", file, field);
  optionalEnum(group, "sectionKind", ["trip", "month"], file, field);
  optionalString(group, "sectionName", file, field);
  optionalStringOrNull(group, "place", file, field);
  optionalStringOrNull(group, "summary", file, field);
  optionalStringOrNull(group, "note", file, field);
  optionalStringOrNull(group, "summarizedNote", file, field);
  optional(group, "edits", (value, editsField) => {
    if (value !== null) validateDayEdits(value, file, editsField);
  }, file, field);
  optional(group, "segments", (value, segmentsField) => validateSegmentArray(value, file, segmentsField), file, field);
  optionalStringArray(group, "photoIds", file, field);
  optionalStringArray(group, "summarizedPhotoIds", file, field);
}

function validateDay(value: unknown, file: string, field: string): void {
  const day = asObject(value, file, field);
  requireString(day, "date", file, field);
  const photoIds = required(day, "photoIds", file, field);
  asStringArray(photoIds, file, joinField(field, "photoIds"));
  optionalStringOrNull(day, "place", file, field);
  optionalStringOrNull(day, "summary", file, field);
  optionalStringOrNull(day, "note", file, field);
  optionalStringOrNull(day, "summarizedNote", file, field);
  optional(day, "edits", (value, editsField) => {
    if (value !== null) validateDayEdits(value, file, editsField);
  }, file, field);
  optional(day, "segments", (value, segmentsField) => validateSegmentArray(value, file, segmentsField), file, field);
  optionalStringArray(day, "summarizedPhotoIds", file, field);
  optional(day, "sourceGroups", (value, groupsField) => {
    const groups = asArray(value, file, groupsField);
    groups.forEach((group, index) => validateSourceGroup(group, file, itemField(groupsField, index)));
  }, file, field);
}

function validateSection(value: unknown, file: string, field: string): void {
  const section = asObject(value, file, field);
  requireString(section, "id", file, field);
  optionalEnum(section, "kind", ["trip", "month"], file, field);
  optionalString(section, "name", file, field);
  optionalString(section, "startDate", file, field);
  optionalString(section, "endDate", file, field);
  const days = requireArray(section, "days", file, field);
  days.forEach((day, index) => validateDay(day, file, itemField(joinField(field, "days"), index)));
  optionalStringOrNull(section, "narrative", file, field);
  optionalStringArray(section, "places", file, field);
  optionalStringOrNull(section, "narrativeGeneratedAt", file, field);
  optional(section, "edits", (value, editsField) => {
    if (value !== null) validateTripEdits(value, file, editsField);
  }, file, field);
}

function validateMonthSummary(value: unknown, file: string, field: string): void {
  const month = asObject(value, file, field);
  requireString(month, "month", file, field);
  optionalString(month, "label", file, field);
  asNumber(required(month, "photoCount", file, field), file, joinField(field, "photoCount"));
  optionalNumber(month, "representativeCount", file, field);
  optionalNumber(month, "analyzedCount", file, field);
  optionalStringOrNull(month, "coverPhotoId", file, field);
}

/**
 * Validate an `index.json` (shared mirror, Graph download, local source, or
 * composed in-memory view). Accepts schema versions 1..SCHEMA_VERSION and
 * rejects a newer file before walking its shape, so the caller gets the same
 * "update the pipeline" answer as `loadIndex` always gave.
 */
export function validateArchiveIndex(raw: unknown, file: string): ArchiveIndexFile {
  const root = asObject(raw, file, "$");
  const version = asInteger(required(root, "schemaVersion", file, "$"), file, "$.schemaVersion");
  if (version < 1) {
    throw new ArchiveSchemaError(file, "$.schemaVersion", `must be >= 1 (got ${version})`);
  }
  if (version > SCHEMA_VERSION) {
    throw new ArchiveSchemaError(
      file,
      "$.schemaVersion",
      `is schema v${version}, newer than this build's v${SCHEMA_VERSION}; update the pipeline rather than downgrading the archive`,
    );
  }
  asString(required(root, "generatedAt", file, "$"), file, "$.generatedAt");

  const months = requireArray(root, "months", file, "$");
  months.forEach((month, index) => validateMonthSummary(month, file, itemField("$.months", index)));

  const sections = requireArray(root, "sections", file, "$");
  sections.forEach((section, index) => validateSection(section, file, itemField("$.sections", index)));

  optional(root, "languages", (value, field) => {
    const languages = asObject(value, file, field);
    requireString(languages, "source", file, field);
    const available = requireArray(languages, "available", file, field);
    asStringArray(available, file, joinField(field, "available"));
  }, file, "$");

  return raw as ArchiveIndexFile;
}

function validateGps(value: unknown, file: string, field: string): void {
  const gps = asObject(value, file, field);
  asNumber(required(gps, "lat", file, field), file, joinField(field, "lat"));
  asNumber(required(gps, "lon", file, field), file, joinField(field, "lon"));
}

function validatePlaceNames(value: unknown, file: string, field: string): void {
  const names = asObject(value, file, field);
  requireString(names, "en", file, field);
  optionalStringOrNull(names, "zh", file, field);
}

function validateNearPlace(value: unknown, file: string, field: string): void {
  const near = asObject(value, file, field);
  optionalStringOrNull(near, "venue", file, field);
  optionalStringOrNull(near, "street", file, field);
}

function validateVideo(value: unknown, file: string, field: string): void {
  const video = asObject(value, file, field);
  optionalNumberOrNull(video, "durationMs", file, field);
  optionalNumberOrNull(video, "width", file, field);
  optionalNumberOrNull(video, "height", file, field);
  optionalStringOrNull(video, "fourCC", file, field);
}

function validateScreenshot(value: unknown, file: string, field: string): void {
  const screenshot = asObject(value, file, field);
  optionalStringOrNull(screenshot, "sourceApp", file, field);
  optionalBoolean(screenshot, "analyzable", file, field);
}

function validateSensitive(value: unknown, file: string, field: string): void {
  const sensitive = asObject(value, file, field);
  optionalStringArray(sensitive, "kinds", file, field);
  optionalStringArray(sensitive, "samples", file, field);
  optionalString(sensitive, "flaggedAt", file, field);
  optionalBoolean(sensitive, "dismissed", file, field);
}

function validateSource(value: unknown, file: string, field: string): void {
  const source = asObject(value, file, field);
  const kind = requireString(source, "kind", file, field);
  if (kind !== "onedrive" && kind !== "local") {
    throw new ArchiveSchemaError(file, joinField(field, "kind"), `must be onedrive or local (got ${JSON.stringify(kind)})`);
  }
  if (kind === "local") {
    requireString(source, "sourceId", file, field);
    requireString(source, "relativePath", file, field);
    requireString(source, "fingerprint", file, field);
    optionalNumber(source, "fileMtimeMs", file, field);
    optionalString(source, "pendingFingerprint", file, field);
  }
}

function validatePhotoRecord(value: unknown, file: string, field: string): void {
  const photo = asObject(value, file, field);
  // Keep the required core minimal: very old records omitted fields added by
  // later schema versions, and local test/synthetic records may carry only an
  // identity plus source. Every known field that is present is still checked.
  requireString(photo, "id", file, field);
  optionalString(photo, "fileName", file, field);
  optionalString(photo, "oneDrivePath", file, field);
  optional(photo, "source", (value, sourceField) => validateSource(value, file, sourceField), file, field);
  optionalString(photo, "month", file, field);
  optionalStringOrNull(photo, "takenAt", file, field);
  optionalString(photo, "dateSource", file, field);
  optionalBoolean(photo, "timeSuspect", file, field);
  optionalNumberOrNull(photo, "width", file, field);
  optionalNumberOrNull(photo, "height", file, field);
  optionalNumber(photo, "bytes", file, field);
  optional(photo, "video", (value, videoField) => {
    if (value !== null) validateVideo(value, file, videoField);
  }, file, field);
  optional(photo, "gps", (value, gpsField) => {
    if (value !== null) validateGps(value, file, gpsField);
  }, file, field);
  optionalStringOrNull(photo, "place", file, field);
  optional(photo, "placeNames", (value, namesField) => {
    if (value !== null) validatePlaceNames(value, file, namesField);
  }, file, field);
  optional(photo, "near", (value, nearField) => {
    if (value !== null) validateNearPlace(value, file, nearField);
  }, file, field);
  optionalBoolean(photo, "gpsSuspect", file, field);
  optionalStringOrNull(photo, "duplicateGroupId", file, field);
  optionalStringOrNull(photo, "duplicateKind", file, field);
  optionalBoolean(photo, "isDuplicateRepresentative", file, field);
  optionalStringOrNull(photo, "analyzedAt", file, field);
  optionalStringOrNull(photo, "contentType", file, field);
  optionalStringOrNull(photo, "caption", file, field);
  optionalStringArray(photo, "tags", file, field);
  optionalStringOrNull(photo, "extractedText", file, field);
  optionalBoolean(photo, "notable", file, field);
  optionalStringOrNull(photo, "quality", file, field);
  optionalStringOrNull(photo, "visibility", file, field);
  optional(photo, "screenshot", (value, screenshotField) => {
    if (value !== null) validateScreenshot(value, file, screenshotField);
  }, file, field);
  optional(photo, "sensitive", (value, sensitiveField) => {
    if (value !== null) validateSensitive(value, file, sensitiveField);
  }, file, field);
  optionalStringOrNull(photo, "inheritedFrom", file, field);
}

/**
 * Validate a `photos/<month>.json`. When `expectedMonth` is given the file's
 * own `month` must match its slot/name — a mismatched shard is corruption.
 */
export function validatePhotoShard(raw: unknown, file: string, expectedMonth?: string): PhotoShard {
  const root = asObject(raw, file, "$");
  const month = requireString(root, "month", file, "$");
  if (expectedMonth !== undefined && month !== expectedMonth) {
    throw new ArchiveSchemaError(
      file,
      "$.month",
      `file holds month ${JSON.stringify(month)}; expected ${JSON.stringify(expectedMonth)} to match its filename`,
    );
  }
  asString(required(root, "generatedAt", file, "$"), file, "$.generatedAt");
  const photos = asRecordOfObjects(required(root, "photos", file, "$"), file, "$.photos");
  for (const key of Object.keys(photos)) {
    validatePhotoRecord(photos[key], file, keyField("$.photos", key));
  }
  return raw as PhotoShard;
}

/** Parse JSON text with the same clear file error as the shape validators. */
export function parseArchiveJson(text: string, file: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new ArchiveSchemaError(file, "$", `is not valid JSON: ${(error as Error).message}`);
  }
}
