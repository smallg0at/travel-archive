import { createHmac, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homeFile, dataFile } from "./paths.js";
import { writeFileAtomic } from "./atomicWrite.js";
import type { MaskedTerm, RedactionTermsStatus } from "@travel-archive/shared";

/**
 * Local redaction terms: raw values are used only for matching and never leave
 * this module through an API response. Reads and writes share one atomic
 * serializer and never silently overwrite an unreadable hand-edited file.
 */

export const TERMS_FILE = () => homeFile("redaction-terms.json");
const KEY_FILE = () => dataFile("privacy-terms-id.key");
export const TERMS_MALFORMED_WARNING =
  "redaction-terms.json could not be read. No terms are active from that file. Fix it by hand, or replace it with a new list.";

const MAX_TERMS = 200;
const MAX_TERM_CHARS = 120;
const MIN_TERM_CHARS = 3;

export class RedactionTermsError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
    this.name = "RedactionTermsError";
  }
}

interface ParsedTerms {
  status: "ok" | "missing" | "malformed";
  terms: string[];
  raw: Record<string, unknown> | null;
  warning: string | null;
}

let writeQueue: Promise<unknown> = Promise.resolve();

function parseTermsText(text: string): ParsedTerms {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { status: "malformed", terms: [], raw: null, warning: TERMS_MALFORMED_WARNING };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { status: "malformed", terms: [], raw: null, warning: TERMS_MALFORMED_WARNING };
  }
  const object = parsed as { terms?: unknown };
  if (!Array.isArray(object.terms)) {
    return { status: "malformed", terms: [], raw: null, warning: TERMS_MALFORMED_WARNING };
  }
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const entry of object.terms) {
    if (typeof entry !== "string") {
      return { status: "malformed", terms: [], raw: null, warning: TERMS_MALFORMED_WARNING };
    }
    const trimmed = entry.trim();
    if (trimmed.length < MIN_TERM_CHARS || trimmed.length > MAX_TERM_CHARS) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (terms.length < MAX_TERMS) terms.push(trimmed);
  }
  return { status: "ok", terms, raw: object as Record<string, unknown>, warning: null };
}

function readTermsSync(): ParsedTerms {
  let text: string;
  try {
    text = readFileSync(TERMS_FILE(), "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { status: "missing", terms: [], raw: null, warning: null };
    }
    return { status: "malformed", terms: [], raw: null, warning: TERMS_MALFORMED_WARNING };
  }
  return parseTermsText(text);
}

async function readTerms(): Promise<ParsedTerms> {
  let text: string;
  try {
    text = await readFile(TERMS_FILE(), "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { status: "missing", terms: [], raw: null, warning: null };
    }
    return { status: "malformed", terms: [], raw: null, warning: TERMS_MALFORMED_WARNING };
  }
  return parseTermsText(text);
}

/** Raw terms for matching only. Never serialize the return value. */
export async function loadTermsForMatching(): Promise<string[]> {
  return (await readTerms()).terms;
}

/** Deterministic raw read for synchronous callers such as `redact`. */
export function loadTermsForMatchingSync(): string[] {
  return readTermsSync().terms;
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

function termId(key: Buffer, term: string): string {
  return createHmac("sha256", key).update(term.toLowerCase()).digest("hex").slice(0, 16);
}

/**
 * Masked preview with at most two leading and one trailing character.
 * Short terms reveal fewer characters so the full value is never returned.
 */
export function maskRedactionTerm(term: string): string {
  const value = term.trim();
  const length = value.length;
  if (length <= 0) return "";
  if (length === 1) return "•";
  if (length === 2) return `${value[0]}•`;
  if (length === 3) return `${value[0]}••`;
  if (length === 4) return `${value[0]}••${value[length - 1]}`;
  const bullets = Math.min(Math.max(length - 3, 1), 24);
  return `${value.slice(0, 2)}${"•".repeat(bullets)}${value[length - 1]}`;
}

async function maskedFromParsed(parsed: ParsedTerms): Promise<RedactionTermsStatus> {
  let key: Buffer | null = null;
  if (parsed.terms.length > 0) key = await idKey();
  const terms: MaskedTerm[] = parsed.terms.map((term) => ({
    id: key ? termId(key, term) : "",
    hint: maskRedactionTerm(term),
    length: term.length,
  }));
  return {
    file: TERMS_FILE(),
    status: parsed.status,
    warning: parsed.warning,
    count: terms.length,
    terms,
  };
}

export async function redactionTermsStatus(): Promise<RedactionTermsStatus> {
  return maskedFromParsed(await readTerms());
}

function validateNewTerm(raw: unknown): string {
  if (typeof raw !== "string") throw new RedactionTermsError("A term must be text.");
  const trimmed = raw.trim();
  if (trimmed.length < MIN_TERM_CHARS) throw new RedactionTermsError("Use at least 3 characters.");
  if (trimmed.length > MAX_TERM_CHARS) throw new RedactionTermsError(`Use at most ${MAX_TERM_CHARS} characters.`);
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

export async function addRedactionTerm(raw: unknown): Promise<RedactionTermsStatus> {
  const term = validateNewTerm(raw);
  return enqueue(async () => {
    const parsed = await readTerms();
    if (parsed.status === "malformed") {
      throw new RedactionTermsError("redaction-terms.json is unreadable. Replace it before adding terms.", 400);
    }
    if (parsed.terms.some((existing) => existing.toLowerCase() === term.toLowerCase())) {
      throw new RedactionTermsError("That term is already listed.", 400);
    }
    if (parsed.terms.length >= MAX_TERMS) {
      throw new RedactionTermsError(`At most ${MAX_TERMS} terms can be stored.`, 400);
    }
    const next = [...parsed.terms, term];
    const rawFile = parsed.raw ?? {};
    const file = { ...rawFile, terms: next };
    await writeFileAtomic(TERMS_FILE(), `${JSON.stringify(file, null, 2)}\n`);
    return maskedFromParsed({ ...parsed, status: "ok", terms: next, raw: rawFile, warning: null });
  });
}

export async function removeRedactionTerm(id: unknown): Promise<RedactionTermsStatus> {
  if (typeof id !== "string" || !id) throw new RedactionTermsError("A term id is required.");
  return enqueue(async () => {
    const parsed = await readTerms();
    if (parsed.status === "malformed") {
      throw new RedactionTermsError("redaction-terms.json is unreadable. Replace it first.", 400);
    }
    if (parsed.terms.length === 0) throw new RedactionTermsError("That term is no longer listed.", 400);
    const key = await idKey();
    const next = parsed.terms.filter((term) => termId(key, term) !== id);
    if (next.length === parsed.terms.length) throw new RedactionTermsError("That term is no longer listed.", 400);
    const rawFile = parsed.raw ?? {};
    const file = { ...rawFile, terms: next };
    await writeFileAtomic(TERMS_FILE(), `${JSON.stringify(file, null, 2)}\n`);
    return maskedFromParsed({ status: "ok", terms: next, raw: rawFile, warning: null });
  });
}

export async function replaceRedactionTerms(rawTerms: unknown): Promise<RedactionTermsStatus> {
  if (!Array.isArray(rawTerms)) throw new RedactionTermsError("terms must be an array of strings.");
  if (rawTerms.length > MAX_TERMS) throw new RedactionTermsError(`At most ${MAX_TERMS} terms can be stored.`);
  const terms: string[] = [];
  for (const raw of rawTerms) terms.push(validateNewTerm(raw));
  const cleaned = cleanForWrite(terms);
  return enqueue(async () => {
    await writeFileAtomic(TERMS_FILE(), `${JSON.stringify({ terms: cleaned }, null, 2)}\n`);
    return maskedFromParsed({ status: "ok", terms: cleaned, raw: { terms: cleaned }, warning: null });
  });
}
