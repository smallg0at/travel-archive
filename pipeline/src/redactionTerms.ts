import { createHmac, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homeFile, dataFile } from "./paths.js";
import { writeFileAtomic } from "./atomicWrite.js";
import type {
  MaskedTerm,
  RedactionPreset,
  RedactionPresetId,
  RedactionRuleKind,
  RedactionTermsStatus,
} from "@travel-archive/shared";
import { isRedactionPresetId, REDACTION_PRESETS } from "./redactionPresets.js";

/**
 * Local redaction rules: literal terms, custom regular expressions, and named
 * presets. Raw values are used only for matching and never leave this module
 * through an API response. Reads and writes share one atomic serializer and
 * never silently overwrite an unreadable hand-edited file.
 */

export const TERMS_FILE = () => homeFile("redaction-terms.json");
const KEY_FILE = () => dataFile("privacy-terms-id.key");
export const TERMS_MALFORMED_WARNING =
  "redaction-terms.json could not be read. No terms are active from that file. Fix it by hand, or replace it with a new list.";

const MAX_TERMS = 200;
const MAX_TERM_CHARS = 120;
const MIN_TERM_CHARS = 3;
const MAX_PATTERNS = 100;
const MAX_PATTERN_CHARS = 256;

export class RedactionTermsError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
    this.name = "RedactionTermsError";
  }
}

export interface RedactionRules {
  terms: string[];
  patterns: string[];
  disabledPresets: RedactionPresetId[];
}

interface ParsedTerms extends RedactionRules {
  status: "ok" | "missing" | "malformed";
  raw: Record<string, unknown> | null;
  warning: string | null;
}

let writeQueue: Promise<unknown> = Promise.resolve();

function compilePattern(pattern: string): RegExp | null {
  try {
    return new RegExp(pattern, "gi");
  } catch {
    return null;
  }
}

function parseTermsText(text: string): ParsedTerms {
  const bad = (): ParsedTerms => ({
    status: "malformed",
    terms: [],
    patterns: [],
    disabledPresets: [],
    raw: null,
    warning: TERMS_MALFORMED_WARNING,
  });
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return bad();
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return bad();
  const object = parsed as { terms?: unknown; patterns?: unknown; disabledPresets?: unknown };
  if (!Array.isArray(object.terms)) return bad();

  const seen = new Set<string>();
  const terms: string[] = [];
  for (const entry of object.terms) {
    if (typeof entry !== "string") return bad();
    const trimmed = entry.trim();
    if (trimmed.length < MIN_TERM_CHARS || trimmed.length > MAX_TERM_CHARS) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (terms.length < MAX_TERMS) terms.push(trimmed);
  }

  if (object.patterns !== undefined && !Array.isArray(object.patterns)) return bad();
  if (object.disabledPresets !== undefined && !Array.isArray(object.disabledPresets)) return bad();
  const seenPatterns = new Set<string>();
  const patterns: string[] = [];
  for (const entry of object.patterns ?? []) {
    if (typeof entry !== "string") return bad();
    const trimmed = entry.trim();
    if (!trimmed || trimmed.length > MAX_PATTERN_CHARS || !compilePattern(trimmed)) return bad();
    if (seenPatterns.has(trimmed)) continue;
    seenPatterns.add(trimmed);
    if (patterns.length < MAX_PATTERNS) patterns.push(trimmed);
  }

  const disabled: RedactionPresetId[] = [];
  for (const entry of object.disabledPresets ?? []) {
    if (typeof entry !== "string") return bad();
    if (!isRedactionPresetId(entry)) continue;
    if (!disabled.includes(entry)) disabled.push(entry);
  }

  return {
    status: "ok",
    terms,
    patterns,
    disabledPresets: disabled,
    raw: object as Record<string, unknown>,
    warning: null,
  };
}

function readTermsSync(): ParsedTerms {
  let text: string;
  try {
    text = readFileSync(TERMS_FILE(), "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { status: "missing", terms: [], patterns: [], disabledPresets: [], raw: null, warning: null };
    }
    return {
      status: "malformed",
      terms: [],
      patterns: [],
      disabledPresets: [],
      raw: null,
      warning: TERMS_MALFORMED_WARNING,
    };
  }
  return parseTermsText(text);
}

async function readTerms(): Promise<ParsedTerms> {
  let text: string;
  try {
    text = await readFile(TERMS_FILE(), "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { status: "missing", terms: [], patterns: [], disabledPresets: [], raw: null, warning: null };
    }
    return {
      status: "malformed",
      terms: [],
      patterns: [],
      disabledPresets: [],
      raw: null,
      warning: TERMS_MALFORMED_WARNING,
    };
  }
  return parseTermsText(text);
}

/** Raw rules for matching only. Never serialize the return value. */
export async function loadRedactionRules(): Promise<RedactionRules> {
  const parsed = await readTerms();
  return { terms: parsed.terms, patterns: parsed.patterns, disabledPresets: parsed.disabledPresets };
}

/** Deterministic raw read for synchronous callers such as `redact`. */
export function loadRedactionRulesSync(): RedactionRules {
  const parsed = readTermsSync();
  return { terms: parsed.terms, patterns: parsed.patterns, disabledPresets: parsed.disabledPresets };
}

/** Raw literal terms only, kept for callers that do not inspect presets or regex. */
export async function loadTermsForMatching(): Promise<string[]> {
  return (await loadRedactionRules()).terms;
}

export function loadTermsForMatchingSync(): string[] {
  return loadRedactionRulesSync().terms;
}

function enqueue<T>(work: () => Promise<T>): Promise<T> {
  const run = writeQueue.then(work, work);
  writeQueue = run.catch(() => undefined);
  return run;
}

let cachedKey: { file: string; promise: Promise<Buffer> } | null = null;

async function loadOrCreateKey(file: string): Promise<Buffer> {
  try {
    const stored = (await readFile(file, "utf-8")).trim();
    const key = Buffer.from(stored, "base64");
    if (key.length >= 16) return key;
  } catch {
    // Generated below on first non-empty list.
  }
  const key = randomBytes(32);
  await writeFileAtomic(file, `${key.toString("base64")}\n`);
  return key;
}

async function idKey(): Promise<Buffer> {
  const file = KEY_FILE();
  if (!cachedKey || cachedKey.file !== file) cachedKey = { file, promise: loadOrCreateKey(file) };
  return cachedKey.promise;
}

function stableId(key: Buffer, kind: RedactionRuleKind, raw: string): string {
  const value = kind === "literal" ? raw.toLowerCase() : `${kind}:${raw.toLowerCase()}`;
  return createHmac("sha256", key).update(value).digest("hex").slice(0, 16);
}

/**
 * Masked preview with at most two leading and one trailing character.
 * Regular expressions and presets reveal no characters at all.
 */
export function maskRedactionTerm(term: string, kind: RedactionRuleKind = "literal"): string {
  const value = term.trim();
  const length = value.length;
  if (kind !== "literal") return "•".repeat(Math.min(Math.max(length, 1), 16));
  if (length <= 0) return "";
  if (length === 1) return "•";
  if (length === 2) return `${value[0]}•`;
  if (length === 3) return `${value[0]}••`;
  if (length === 4) return `${value[0]}••${value[length - 1]}`;
  const bullets = Math.min(Math.max(length - 3, 1), 24);
  return `${value.slice(0, 2)}${"•".repeat(bullets)}${value[length - 1]}`;
}

async function maskedFromParsed(parsed: ParsedTerms): Promise<RedactionTermsStatus> {
  const presets: RedactionPreset[] = REDACTION_PRESETS.map((preset) => ({
    id: preset.id,
    active: !parsed.disabledPresets.includes(preset.id),
  }));
  const activePresets = REDACTION_PRESETS.filter((preset) => !parsed.disabledPresets.includes(preset.id));
  const key: Buffer | null = parsed.terms.length > 0 || parsed.patterns.length > 0 ? await idKey() : null;

  const terms: MaskedTerm[] = [];
  for (const term of parsed.terms) {
    terms.push({
      id: key ? await stableId(key, "literal", term) : "",
      hint: maskRedactionTerm(term, "literal"),
      length: term.length,
      kind: "literal",
    });
  }
  for (const pattern of parsed.patterns) {
    terms.push({
      id: key ? await stableId(key, "regex", pattern) : "",
      hint: maskRedactionTerm(pattern, "regex"),
      length: pattern.length,
      kind: "regex",
    });
  }
  for (const preset of activePresets) {
    terms.push({
      id: `preset:${preset.id}`,
      hint: preset.label,
      length: 0,
      kind: "preset",
      preset: preset.id,
    });
  }

  return {
    file: TERMS_FILE(),
    status: parsed.status,
    warning: parsed.warning,
    count: terms.length,
    terms,
    presets,
  };
}

export async function redactionTermsStatus(): Promise<RedactionTermsStatus> {
  return maskedFromParsed(await readTerms());
}

function validateNewTerm(raw: unknown): string {
  if (typeof raw !== "string") throw new RedactionTermsError("A term must be text.");
  const trimmed = raw.trim();
  if (trimmed.length < MIN_TERM_CHARS) throw new RedactionTermsError("Use at least 3 characters.", 400);
  if (trimmed.length > MAX_TERM_CHARS) throw new RedactionTermsError(`Use at most ${MAX_TERM_CHARS} characters.`, 400);
  return trimmed;
}

function validateRegex(raw: unknown): string {
  if (typeof raw !== "string") throw new RedactionTermsError("A regular expression must be text.", 400);
  const trimmed = raw.trim();
  if (!trimmed) throw new RedactionTermsError("Enter a regular expression.", 400);
  if (trimmed.length > MAX_PATTERN_CHARS) {
    throw new RedactionTermsError(`Use at most ${MAX_PATTERN_CHARS} characters.`, 400);
  }
  if (!compilePattern(trimmed)) {
    throw new RedactionTermsError("That regular expression is not valid. Check the syntax and try again.", 400);
  }
  return trimmed;
}

function cleanForWrite(terms: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const term of terms) {
    const key = term.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(term);
  }
  return out;
}

function cleanPatterns(patterns: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const pattern of patterns) {
    if (seen.has(pattern)) continue;
    seen.add(pattern);
    out.push(pattern);
  }
  return out;
}

function rawForSave(parsed: ParsedTerms): Record<string, unknown> {
  return parsed.raw ?? {};
}

async function writeParsed(
  rawFile: Record<string, unknown>,
  state: Pick<ParsedTerms, "terms" | "patterns" | "disabledPresets">,
): Promise<RedactionTermsStatus> {
  const file = {
    ...rawFile,
    terms: state.terms,
    patterns: state.patterns,
    disabledPresets: state.disabledPresets,
  };
  await writeFileAtomic(TERMS_FILE(), `${JSON.stringify(file, null, 2)}\n`);
  return maskedFromParsed({
    status: "ok",
    ...state,
    raw: file,
    warning: null,
  });
}

export async function addRedactionTerm(raw: unknown, kind: "literal" | "regex" = "literal"): Promise<RedactionTermsStatus> {
  const value = kind === "regex" ? validateRegex(raw) : validateNewTerm(raw);
  return enqueue(async () => {
    const parsed = await readTerms();
    if (parsed.status === "malformed") {
      throw new RedactionTermsError("redaction-terms.json is unreadable. Replace it before adding terms.", 400);
    }
    if (kind === "regex") {
      if (parsed.patterns.includes(value)) {
        throw new RedactionTermsError("That regular expression is already listed.", 400);
      }
      if (parsed.patterns.length >= MAX_PATTERNS) {
        throw new RedactionTermsError(`At most ${MAX_PATTERNS} regular expressions can be stored.`, 400);
      }
      return writeParsed(rawForSave(parsed), {
        terms: parsed.terms,
        patterns: [...parsed.patterns, value],
        disabledPresets: parsed.disabledPresets,
      });
    }
    if (parsed.terms.some((existing) => existing.toLowerCase() === value.toLowerCase())) {
      throw new RedactionTermsError("That term is already listed.", 400);
    }
    if (parsed.terms.length >= MAX_TERMS) {
      throw new RedactionTermsError(`At most ${MAX_TERMS} terms can be stored.`, 400);
    }
    return writeParsed(rawForSave(parsed), {
      terms: [...parsed.terms, value],
      patterns: parsed.patterns,
      disabledPresets: parsed.disabledPresets,
    });
  });
}

export async function setRedactionPreset(id: unknown, enabled: unknown): Promise<RedactionTermsStatus> {
  if (!isRedactionPresetId(id)) throw new RedactionTermsError("Unknown redaction preset.", 400);
  if (typeof enabled !== "boolean") throw new RedactionTermsError("enabled must be true or false.", 400);
  return enqueue(async () => {
    const parsed = await readTerms();
    if (parsed.status === "malformed") {
      throw new RedactionTermsError("redaction-terms.json is unreadable. Replace it first.", 400);
    }
    const disabled = new Set(parsed.disabledPresets);
    if (enabled) disabled.delete(id);
    else disabled.add(id);
    const nextDisabled = REDACTION_PRESETS.map((preset) => preset.id).filter((presetId) => disabled.has(presetId));
    return writeParsed(rawForSave(parsed), {
      terms: parsed.terms,
      patterns: parsed.patterns,
      disabledPresets: nextDisabled,
    });
  });
}

export async function removeRedactionTerm(id: unknown): Promise<RedactionTermsStatus> {
  if (typeof id !== "string" || !id) throw new RedactionTermsError("A term id is required.", 400);
  return enqueue(async () => {
    const parsed = await readTerms();
    if (parsed.status === "malformed") {
      throw new RedactionTermsError("redaction-terms.json is unreadable. Replace it first.", 400);
    }
    if (id.startsWith("preset:")) {
      const parsedPreset = id.slice("preset:".length);
      if (!isRedactionPresetId(parsedPreset)) throw new RedactionTermsError("That term is no longer listed.", 400);
      if (parsed.disabledPresets.includes(parsedPreset)) {
        throw new RedactionTermsError("That rule is no longer active.", 400);
      }
      const nextDisabled = [...parsed.disabledPresets, parsedPreset];
      return writeParsed(rawForSave(parsed), {
        terms: parsed.terms,
        patterns: parsed.patterns,
        disabledPresets: REDACTION_PRESETS.map((p) => p.id).filter((presetId) => nextDisabled.includes(presetId)),
      });
    }
    if (parsed.terms.length === 0 && parsed.patterns.length === 0) {
      throw new RedactionTermsError("That term is no longer listed.", 400);
    }
    const key = await idKey();
    const nextTerms = parsed.terms.filter((term) => stableId(key, "literal", term) !== id);
    if (nextTerms.length !== parsed.terms.length) {
      return writeParsed(rawForSave(parsed), {
        terms: nextTerms,
        patterns: parsed.patterns,
        disabledPresets: parsed.disabledPresets,
      });
    }
    const nextPatterns = parsed.patterns.filter((pattern) => stableId(key, "regex", pattern) !== id);
    if (nextPatterns.length !== parsed.patterns.length) {
      return writeParsed(rawForSave(parsed), {
        terms: parsed.terms,
        patterns: nextPatterns,
        disabledPresets: parsed.disabledPresets,
      });
    }
    throw new RedactionTermsError("That term is no longer listed.", 400);
  });
}

export async function replaceRedactionTerms(
  rawTerms: unknown,
  rawPatterns: unknown = [],
  rawDisabledPresets: unknown = [],
): Promise<RedactionTermsStatus> {
  if (!Array.isArray(rawTerms)) throw new RedactionTermsError("terms must be an array of strings.", 400);
  if (rawTerms.length > MAX_TERMS) throw new RedactionTermsError(`At most ${MAX_TERMS} terms can be stored.`, 400);
  if (!Array.isArray(rawPatterns)) throw new RedactionTermsError("patterns must be an array of strings.", 400);
  if (rawPatterns.length > MAX_PATTERNS) {
    throw new RedactionTermsError(`At most ${MAX_PATTERNS} regular expressions can be stored.`, 400);
  }
  if (!Array.isArray(rawDisabledPresets)) {
    throw new RedactionTermsError("disabledPresets must be an array of preset ids.", 400);
  }
  const terms: string[] = [];
  for (const raw of rawTerms) terms.push(validateNewTerm(raw));
  const patterns: string[] = [];
  for (const raw of rawPatterns) patterns.push(validateRegex(raw));
  const disabled = new Set<RedactionPresetId>();
  for (const id of rawDisabledPresets) {
    if (!isRedactionPresetId(id)) throw new RedactionTermsError("Unknown redaction preset.", 400);
    disabled.add(id);
  }
  const cleaned = cleanForWrite(terms);
  const cleanedPatterns = cleanPatterns(patterns);
  const cleanedDisabled = REDACTION_PRESETS.map((preset) => preset.id).filter((id) => disabled.has(id));
  return enqueue(async () => {
    return writeParsed(
      {},
      {
        terms: cleaned,
        patterns: cleanedPatterns,
        disabledPresets: cleanedDisabled,
      },
    );
  });
}
