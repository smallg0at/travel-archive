import type { OrganizeContextOverflow, OrganizeContextPreflight, PhotoRecord } from "@travel-archive/shared";
import { DEFAULT_LOCAL_CONTEXT_TOKENS, env } from "../env.js";
import { presetById } from "../providers/index.js";
import { DAY_PROMPT_CHARS_PER_TOKEN, estimateDaySummaryPromptTokens } from "../providers/summarise.js";
import type { SummarizeDayInput } from "../providers/types.js";
import { DEFAULT_UNSLOTH_MAX_SEQ_LENGTH } from "../providers/unslothLoader.js";
import { detectStops } from "../stops.js";

/**
 * Local-model context preflight for organize / day summaries (LO34).
 *
 * A local day summary overflows the loaded context because organize sends the
 * whole day's captions at once. This does not fix the context window and does
 * not truncate or skip days: it only estimates each day's prompt up front and
 * says loudly, before any model call, which days are likely not to fit. Cloud
 * providers are deliberately untouched — their context is large, the warning
 * would only be noise, and a false alarm must never hold up a paid run.
 */

export const CONTEXT_PREFLIGHT_METHOD = `ceil(prompt chars / ${DAY_PROMPT_CHARS_PER_TOKEN}); conservative estimate, not an exact tokenizer count`;

/** Same cap as the plan's day list; the warning line shows fewer examples. */
export const CONTEXT_OVERFLOW_CAP = 300;

const WARNING_EXAMPLES = 8;

export type LocalContextSource = "env" | "unsloth-loader" | "assumed";

export interface LocalContextInfo {
  providerId: string;
  tokens: number;
  /** False when `tokens` is only our default assumption for an unverified local server. */
  known: boolean;
  source: LocalContextSource;
}

export interface ContextOverride {
  providerId?: string;
  tokens?: number;
  known?: boolean;
}

export interface PromptCandidate {
  date: string;
  analyzed: number;
  input: SummarizeDayInput;
}

/**
 * Context window for a provider, or null for cloud providers (no preflight).
 *
 * Precedence: an explicit override (used by tests / config), then
 * `LOCAL_CONTEXT_TOKENS`, then the Unsloth loader's enforced 8192, then the
 * 8192 assumption marked uncertain for every other local service. The pipeline
 * has no way to ask Ollama or LM Studio what their loaded window is, so we do
 * not pretend it is known.
 */
export function localContextInfo(providerId: string, override?: { tokens?: number; known?: boolean }): LocalContextInfo | null {
  const preset = presetById(providerId);
  if (!preset || preset.scope !== "local") return null;

  if (override?.tokens !== undefined && Number.isFinite(override.tokens) && override.tokens >= 256) {
    const known = override.known ?? true;
    return {
      providerId,
      tokens: Math.floor(override.tokens),
      known,
      source: known ? "env" : "assumed",
    };
  }

  if (env.localContextTokensOverride !== null) {
    return { providerId, tokens: env.localContextTokensOverride, known: true, source: "env" };
  }

  if (providerId === "unsloth") {
    // providers/index.ts builds the Unsloth loader without maxSeqLength, so it
    // loads with this default and reloads a model loaded at any other context.
    return { providerId, tokens: DEFAULT_UNSLOTH_MAX_SEQ_LENGTH, known: true, source: "unsloth-loader" };
  }

  return { providerId, tokens: DEFAULT_LOCAL_CONTEXT_TOKENS, known: false, source: "assumed" };
}

/**
 * The exact SummarizeDayInput both the preflight and the summarize call use,
 * so the estimate cannot drift from what is sent. Also centralises stop
 * detection and the metadata flags that were copy-pasted in two jobs.
 */
export function buildDaySummaryInput(args: {
  date: string;
  place: string | null;
  note: string | null;
  dayPhotos: PhotoRecord[];
  analyzed: PhotoRecord[];
  alsoIn?: string | null;
}): SummarizeDayInput {
  const { date, place, note, dayPhotos, analyzed, alsoIn } = args;
  const stops = detectStops(analyzed).map((stop, index) => ({
    id: `s${index + 1}`,
    kind: stop.kind,
    startTime: stop.startTime,
    endTime: stop.endTime,
    photos: stop.photos.map((p) => ({
      id: p.id,
      caption: p.caption ?? "",
      tags: p.tags,
      contentType: p.contentType ?? "other",
    })),
  }));
  return {
    date,
    place,
    note,
    ...(alsoIn ? { alsoIn } : {}),
    timeUncertain: dayPhotos.some((p) => p.timeSuspect),
    placeFromMetadataOnly: place !== null && !analyzed.some((p) => p.contentType === "document"),
    stops,
  };
}

/** Builds the preflight from the rewrite candidates, using the actual prompt text. */
export function buildContextPreflight(info: LocalContextInfo, candidates: PromptCandidate[]): OrganizeContextPreflight {
  const overflow: OrganizeContextOverflow[] = [];
  let truncated = false;
  for (const candidate of candidates) {
    const estimatedTokens = estimateDaySummaryPromptTokens(candidate.input);
    if (estimatedTokens <= info.tokens) continue;
    if (overflow.length < CONTEXT_OVERFLOW_CAP) {
      overflow.push({ date: candidate.date, analyzed: candidate.analyzed, estimatedTokens });
    } else {
      truncated = true;
    }
  }
  return {
    provider: info.providerId,
    contextTokens: info.tokens,
    contextKnown: info.known,
    contextSource: info.source,
    method: CONTEXT_PREFLIGHT_METHOD,
    checked: candidates.length,
    overflow,
    truncated,
  };
}

/** The explicit log line(s) to emit before the first model call. Empty when nothing overflows. */
export function contextPreflightMessages(preflight: OrganizeContextPreflight): string[] {
  if (preflight.overflow.length === 0) return [];
  const shown = preflight.overflow.slice(0, WARNING_EXAMPLES);
  const listed = shown
    .map((day) => `${day.date} (~${day.estimatedTokens} estimated tokens, ${day.analyzed} photos)`)
    .join("; ");
  const extra = preflight.overflow.length - shown.length;
  const tailParts: string[] = [];
  if (extra > 0) tailParts.push(`${extra} more`);
  if (preflight.truncated) tailParts.push("more beyond the capped list");
  const tail = tailParts.length ? `; and ${tailParts.join(", ")}` : "";

  const count = `${preflight.overflow.length}${preflight.truncated ? "+" : ""}`;
  let context: string;
  if (!preflight.contextKnown) {
    context = `the assumed ${preflight.contextTokens}-token local context (actual loaded context not verified)`;
  } else if (preflight.contextSource === "unsloth-loader") {
    context = `the ${preflight.contextTokens}-token local context set by the Unsloth loader`;
  } else {
    context = `the ${preflight.contextTokens}-token local context set by LOCAL_CONTEXT_TOKENS`;
  }
  return [
    `Warning: local context preflight — ${count} of ${preflight.checked} day(s) to summarize may exceed ${context}: ${listed}${tail}. ` +
      `Estimated at ~${DAY_PROMPT_CHARS_PER_TOKEN} chars per token from each day's prompt text (conservative, not an exact tokenizer count). ` +
      `These days are still sent: the model may reject or drop them. Set LOCAL_CONTEXT_TOKENS if this local model is loaded with a different window.`,
  ];
}

/** Just-in-time reminder before an overflowing day's own call. */
export function overflowDayMessage(preflight: OrganizeContextPreflight, day: OrganizeContextOverflow): string {
  return (
    `Warning: ${day.date} may exceed the ${preflight.contextKnown ? "" : "assumed "}${preflight.contextTokens}-token local context ` +
    `(~${day.estimatedTokens} estimated tokens, ${day.analyzed} photos); still sending — the model may reject or drop this day.`
  );
}
