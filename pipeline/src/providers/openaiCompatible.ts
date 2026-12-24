import type {
  AiProvider,
  CallUsage,
  CaptionPhotoInput,
  CaptionResult,
  DaySummaryResult,
  SummarizeDayInput,
  SummarizeTripInput,
  TranslateInput,
  TranslateResult,
  TripSummaryResult,
} from "./types.js";
import { captionContextBlock } from "./captionContext.js";
import { translatePrompt } from "./translatePrompt.js";
import { isModelNotLoadedBody, isSystemicProviderError, ProviderHttpError } from "./errors.js";
import type { ModelLoader } from "./unslothLoader.js";
import { DAY_JSON_SHAPE, TRIP_JSON_SHAPE, dayJsonShape, tripJsonShape, dayPrompt, parseDaySummary, parseTripSummary, tripPrompt } from "./summarise.js";
import { withAltFields } from "./altLanguage.js";
import {
  CAPTION_BATCH_SCHEMA,
  CAPTION_SCHEMA,
  DAY_PLAIN_SCHEMA,
  DAY_SCHEMA,
  TRANSLATE_SCHEMA,
  TRIP_SCHEMA,
  openAiResponseSchema,
  type OpenAiResponseSchema,
} from "./responseSchemas.js";

/** How an OpenAI-compatible request asks for JSON. */
export type JsonMode = "response_format" | "prompt" | "json_schema";

/**
 * Any OpenAI-compatible Chat Completions endpoint — see `createOpenAiCompatProvider`
 * at the bottom for why this is one module instead of one per vendor.
 *
 * The reason it exists at all is the **video poster pass**: 894 videos whose
 * poster frames have to be captioned, at volume, where a cheap image-capable
 * model with no project spend cap is what makes the pass affordable.
 *
 * **Batching is the point.** `captionPhotos` sends several poster frames in one
 * request and asks for one JSON object per image in order, which is what turns
 * 877 calls into a few dozen.
 */

const MAX_ATTEMPTS = 5;
/** Fetches and DeepSeek's own 5xx/429s are worth a retry; a 400 is not. */
const RETRYABLE =
  /(429|500|502|503|504|RESOURCE_EXHAUSTED|UNAVAILABLE|DEADLINE_EXCEEDED|INTERNAL|fetch failed|ECONNRESET|ETIMEDOUT|socket hang up)/i;

/**
 * Output ceilings, in tokens.
 *
 * These are **caps, not budgets** — nothing is charged for headroom that goes
 * unused, and JSON mode makes `max_tokens` a hard cut, so a ceiling set too low
 * does not save money; it truncates a reply and the whole call is wasted.
 * `deepseek-flash` accepts 384K of output, so these sit far above any reply
 * these prompts produce while staying nowhere near the model's own limit.
 */
const MAX_OUTPUT = {
  /** One image: a short JSON object plus reasoning. */
  captionOne: 16_384,
  /** A batch of images, one object each, plus reasoning. */
  captionBatch: 32_768,
  /** A day summary: up to 33 highlights per stop, so the longest reply here. */
  day: 65_536,
  trip: 65_536,
  /** A month of translation items. */
  translate: 32_768,
};

/**
 * Images per request.
 *
 * Not a token limit — that is above — but an alignment one: the more images a
 * single reply must keep in order, the likelier one slips. Six keeps the JSON
 * short and a bad batch cheap to re-send.
 */
const BATCH_SIZE = 6;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(() => r(), ms));

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return sleep(ms);
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error("Aborted"));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new Error("Aborted"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

interface ImagePart {
  type: "image_url";
  image_url: { url: string };
}
interface TextPart {
  type: "text";
  text: string;
}
type Part = TextPart | ImagePart;
interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string | Part[];
}

/**
 * The cataloguing brief lives in `captionPrompt.ts`. It used to sit here as a
 * second copy under a comment claiming it was "the same brief Gemini gets",
 * which is exactly the kind of sameness nothing was checking.
 */
import { briefFor, CAPTION_JSON, CAPTION_PROMPT } from "./captionPrompt.js";

/**
 * Per-call schemas for `jsonMode: "json_schema"`. Derived from the same
 * definitions Gemini enforces, so the two providers ask for the same fields.
 */
const CAPTION_RESPONSE_SCHEMA = openAiResponseSchema("caption", CAPTION_SCHEMA);
const CAPTION_BATCH_RESPONSE_SCHEMA = openAiResponseSchema("caption_batch", CAPTION_BATCH_SCHEMA);
const DAY_RESPONSE_SCHEMA = openAiResponseSchema("day_summary", DAY_SCHEMA);
const DAY_PLAIN_RESPONSE_SCHEMA = openAiResponseSchema("day_summary_plain", DAY_PLAIN_SCHEMA);
const TRIP_RESPONSE_SCHEMA = openAiResponseSchema("trip_summary", TRIP_SCHEMA);
const TRANSLATE_RESPONSE_SCHEMA = openAiResponseSchema("translation", TRANSLATE_SCHEMA);

const dayResponseSchema = (lang: string | null | undefined): OpenAiResponseSchema =>
  lang ? openAiResponseSchema("day_summary", withAltFields(DAY_SCHEMA, lang)) : DAY_RESPONSE_SCHEMA;
const dayPlainResponseSchema = (lang: string | null | undefined): OpenAiResponseSchema =>
  lang ? openAiResponseSchema("day_summary_plain", withAltFields(DAY_PLAIN_SCHEMA, lang)) : DAY_PLAIN_RESPONSE_SCHEMA;
const tripResponseSchema = (lang: string | null | undefined): OpenAiResponseSchema =>
  lang ? openAiResponseSchema("trip_summary", withAltFields(TRIP_SCHEMA, lang)) : TRIP_RESPONSE_SCHEMA;

function dataUrl(input: CaptionPhotoInput): string {
  return `data:${input.mediaType};base64,${input.imageBase64}`;
}

function usageOf(body: { usage?: Record<string, unknown> }): CallUsage {
  const u = (body.usage ?? {}) as {
    prompt_tokens?: number;
    completion_tokens?: number;
    completion_tokens_details?: { reasoning_tokens?: number };
  };
  const thoughts = u.completion_tokens_details?.reasoning_tokens ?? 0;
  return {
    promptTokens: u.prompt_tokens ?? 0,
    thoughtsTokens: thoughts,
    // DeepSeek counts reasoning inside completion_tokens; split it out the way
    // Gemini reports it so the two providers' usage lines mean the same thing.
    outputTokens: Math.max(0, (u.completion_tokens ?? 0) - thoughts),
  };
}

function backoffMs(attempt: number, retryAfter: string | null): number {
  const header = Number(retryAfter);
  if (Number.isFinite(header) && header > 0) return header * 1000;
  return Math.min(30_000, 1500 * 2 ** (attempt - 1)) * (0.7 + Math.random() * 0.6);
}

/** Endpoint settings for one OpenAI-compatible service. */
export interface OpenAiCompatConfig {
  /** Shown in errors, e.g. "DeepSeek" or "SiliconFlow". */
  label: string;
  baseUrl: string;
  apiKey: string | undefined;
  model: string;
  /** `max_tokens` (DeepSeek, most) or `max_completion_tokens` (newer OpenAI). */
  tokenParam?: "max_tokens" | "max_completion_tokens";
  /**
   * JSON mode:
   *  - `response_format` (default) — `response_format: {type:"json_object"}`;
   *  - `prompt` — send no `response_format`, rely on the prompt plus looseJson;
   *  - `json_schema` — send the call's own strict JSON Schema in
   *    `response_format: {type:"json_schema", json_schema:{name,strict,schema}}`.
   */
  jsonMode?: JsonMode;
  /**
   * What to ask a reasoning model for. Sent as `reasoning_effort`; unset sends
   * nothing at all, so a service that never heard of the field is not surprised
   * by it. See `resolveReasoningEffort` for why the local presets set "none".
   */
  reasoningEffort?: string;
  /**
   * Images per caption request. Defaults to BATCH_SIZE (6). Local presets cap
   * this lower: with a small context window and parallel slots, two full-size
   * batches must fit at once without evicting the KV cache.
   */
  batchSize?: number;
  /**
   * Optional on-demand model loader. When `chat` receives a "No model loaded"
   * rejection (Unsloth Desktop), it asks the loader to make the model resident
   * and retries the same request instead of failing the photos.
   */
  loader?: ModelLoader;
}

/** How many times one chat request may reload the model before giving up. */
const MAX_MODEL_RELOADS = 2;

async function chat(
  cfg: OpenAiCompatConfig,
  messages: ChatMessage[],
  opts: { maxTokens: number; schema: OpenAiResponseSchema; signal?: AbortSignal },
): Promise<{ text: string; usage: CallUsage }> {
  if (!cfg.apiKey) {
    throw new Error(`${cfg.label}: no API key — add one in Settings, or set the matching *_API_KEY in pipeline/.env`);
  }
  const url = `${cfg.baseUrl.replace(/\/+$/, "")}/chat/completions`;

  let modelReloads = 0;
  for (let attempt = 1; ; attempt++) {
    let res: Response;
    try {
      const payload: Record<string, unknown> = {
        model: cfg.model,
        messages,
        temperature: 0,
        [cfg.tokenParam ?? "max_tokens"]: opts.maxTokens,
      };
      // Only when a provider asked for it. An unknown field is ignored by every
      // OpenAI-compatible server, but a *known* one changes behaviour, and the
      // cloud services do not all accept the same vocabulary — so this stays
      // opt-in per preset rather than a blanket default.
      if (cfg.reasoningEffort) payload.reasoning_effort = cfg.reasoningEffort;
      // The prompts already say "one JSON object"; OpenAI keeps the rule that
      // json_object mode also needs the word JSON in the prompt, which they do.
      // Some endpoints reject the field outright, hence the switch. The
      // json_schema mode carries the per-call strict JSON Schema in the shape
      // OpenAI-compatible endpoints expect; a vendor that only speaks
      // json_object stays on the default and never sees it.
      const jsonMode = cfg.jsonMode ?? "response_format";
      if (jsonMode === "response_format") payload.response_format = { type: "json_object" };
      else if (jsonMode === "json_schema") payload.response_format = { type: "json_schema", json_schema: opts.schema };
      res = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${cfg.apiKey}`,
          "Content-Type": "application/json",
          // Ask for gzip explicitly: DeepSeek answers `Content-Encoding: br` to
          // the default `gzip, deflate` (measured 2026-10-27 with a real key),
          // and no caller here reads Brotli.
          "Accept-Encoding": "gzip",
        },
        body: JSON.stringify(payload),
        signal: opts.signal,
      });
    } catch (err) {
      if (opts.signal?.aborted) throw err;
      if (attempt < MAX_ATTEMPTS && RETRYABLE.test(String(err))) {
        await sleepAbortable(backoffMs(attempt, null), opts.signal);
        continue;
      }
      throw err;
    }

    if (!res.ok) {
      const body = await res.text();
      if (isModelNotLoadedBody(body) && cfg.loader && modelReloads < MAX_MODEL_RELOADS) {
        modelReloads++;
        try {
          // First reload without forcing (another request may already have
          // loaded it); a second missing-model answer forces a fresh load.
          await cfg.loader.ensureLoaded({ signal: opts.signal, force: modelReloads > 1 });
        } catch (loadErr) {
          if (opts.signal?.aborted) throw loadErr;
          throw new ProviderHttpError(cfg.label, res.status, body);
        }
        attempt--;
        continue;
      }
      if (attempt < MAX_ATTEMPTS && (res.status === 429 || res.status >= 500)) {
        await sleepAbortable(backoffMs(attempt, res.headers.get("retry-after")), opts.signal);
        continue;
      }
      throw new ProviderHttpError(cfg.label, res.status, body);
    }

    const body = (await res.json()) as {
      choices?: { message?: { content?: string } }[];
      usage?: Record<string, unknown>;
    };
    const text = body.choices?.[0]?.message?.content ?? "";
    // JSON mode "may occasionally return empty content" (DeepSeek's own note).
    // That is a reason to ask again, not to fail a photo, so it retries like a
    // 5xx rather than throwing.
    if (!text) {
      if (attempt < MAX_ATTEMPTS) {
        await sleepAbortable(backoffMs(attempt, null), opts.signal);
        continue;
      }
      throw new Error(`${cfg.label} returned an empty message`);
    }
    return { text, usage: usageOf(body) };
  }
}

/** The model's JSON as a `CaptionResult`, tolerant of a stray prose wrapper. */
function toCaption(raw: unknown): Omit<CaptionResult, "usage"> {
  const r = (raw ?? {}) as Record<string, unknown>;
  return {
    contentType: (typeof r.content_type === "string" ? r.content_type : "other") as CaptionResult["contentType"],
    caption: typeof r.caption === "string" ? r.caption : "",
    tags: Array.isArray(r.tags) ? (r.tags as unknown[]).map(String) : [],
    extractedText: typeof r.extracted_text === "string" ? r.extracted_text : null,
    notable: Boolean(r.notable),
  };
}

/**
 * Parses the model's JSON, repairing a truncation where it can.
 *
 * JSON mode makes `max_tokens` a hard cut, so a long reply — a day summary with
 * thirty highlights, a ten-image caption batch — can end mid-object. Throwing
 * there loses everything the model did write, so a truncated object is closed
 * and what completed is kept: a stop missing its last two highlights is worth
 * far more than no day at all, and the caller's validation drops anything
 * unfinished anyway.
 */
function looseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
    const braced = /\{[\s\S]*\}/.exec(text);
    const candidate = fenced?.[1] ?? braced?.[0] ?? text;
    try {
      return JSON.parse(candidate);
    } catch {
      return JSON.parse(closeTruncated(candidate));
    }
  }
}

/**
 * Closes an object that stopped mid-stream.
 *
 * Walks the text tracking string state and bracket depth, drops a trailing
 * partial token (a half-written key, a value cut mid-word, a dangling comma),
 * then appends the brackets needed to balance what is open. Deliberately dumb:
 * it does not try to understand the schema, only to make the text parseable.
 */
function closeTruncated(text: string): string {
  let inString = false;
  let escaped = false;
  const stack: string[] = [];
  let lastComplete = -1;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === "{" || ch === "[") stack.push(ch);
    else if (ch === "}" || ch === "]") {
      stack.pop();
      // A value or element ends here, so this is a safe place to cut.
      if (stack.length > 0) lastComplete = i;
    }
  }
  if (!inString && stack.length === 0) return text;

  // Cut back to the last point a value completed, then re-scan for depth.
  const cut = lastComplete >= 0 ? text.slice(0, lastComplete + 1) : text.slice(0, text.lastIndexOf(","));
  const trimmed = cut.replace(/[,:]\s*$/, "");
  const depth: string[] = [];
  let str = false;
  let esc = false;
  for (const ch of trimmed) {
    if (str) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') str = false;
    } else if (ch === '"') str = true;
    else if (ch === "{" || ch === "[") depth.push(ch);
    else if (ch === "}" || ch === "]") depth.pop();
  }
  if (str) return `${trimmed}"${depth.reverse().map((d) => (d === "{" ? "}" : "]")).join("")}`;
  return trimmed + depth.reverse().map((d) => (d === "{" ? "}" : "]")).join("");
}

async function captionPhoto(cfg: OpenAiCompatConfig, input: CaptionPhotoInput, signal?: AbortSignal): Promise<CaptionResult> {
  const { text, usage } = await chat(
    cfg,
    [
      {
        role: "user",
        content: [
          { type: "text", text: `${briefFor(input)}${captionContextBlock(input.context)}\n\n${CAPTION_JSON}` },
          { type: "image_url", image_url: { url: dataUrl(input) } },
        ],
      },
    ],
    { maxTokens: MAX_OUTPUT.captionOne, schema: CAPTION_RESPONSE_SCHEMA, signal },
  );
  return { ...toCaption(looseJson(text)), usage };
}

/**
 * Several posters in one call. The images are sent in order and the model is
 * asked for a `results` array in the same order; per-image context, where it
 * exists, is listed by number before the images so it lines up.
 */
async function captionSingles(
  cfg: OpenAiCompatConfig,
  inputs: CaptionPhotoInput[],
  signal?: AbortSignal,
): Promise<(CaptionResult | undefined)[]> {
  const results: (CaptionResult | undefined)[] = [];
  for (const input of inputs) {
    try {
      results.push(await captionPhoto(cfg, input, signal));
    } catch (err) {
      if (signal?.aborted || isSystemicProviderError(err)) throw err;
      console.warn(`  single image rejected by ${cfg.label} (${(err as Error).message}); leaving it for the next run`);
      results.push(undefined);
    }
  }
  return results;
}

async function captionPhotos(
  cfg: OpenAiCompatConfig,
  inputs: CaptionPhotoInput[],
  signal?: AbortSignal,
): Promise<(CaptionResult | undefined)[]> {
  if (inputs.length === 0) return [];
  if (inputs.length === 1) return [await captionPhoto(cfg, inputs[0], signal)];

  const contexts = inputs
    .map((input, i) => {
      const block = captionContextBlock(input.context).trim();
      return block ? `Image ${i + 1}:\n${block}` : "";
    })
    .filter(Boolean)
    .join("\n\n");

  const content: Part[] = [
    {
      type: "text",
      text:
        `${briefFor(inputs[0])}\n\nYou are given ${inputs.length} images, in order. ` +
        `Reply with ONE JSON object: {"results":[ exactly ${inputs.length} objects, in the SAME order as the images, ` +
        `each {"content_type":...,"caption":...,"tags":[...],"extracted_text":...,"notable":...} ]}` +
        (contexts ? `\n\nPer-image context (use only to name what the image already shows):\n${contexts}` : ""),
    },
  ];
  for (const input of inputs) content.push({ type: "image_url", image_url: { url: dataUrl(input) } });

  /**
   * One request for the batch; **fall back to one per image** if it does not
   * come back as JSON.
   *
   * A reply that is truncated or malformed used to lose all N captions at once.
   * Sending the same images individually means only the genuinely bad one fails,
   * at the cost of a few extra calls — and a batch small enough to stay under
   * the output ceiling is the first line of defence anyway.
   */
  let text: string;
  let batchUsage: CallUsage | undefined;
  try {
    const reply = await chat(cfg, [{ role: "user", content }], {
      maxTokens: MAX_OUTPUT.captionBatch,
      schema: CAPTION_BATCH_RESPONSE_SCHEMA,
      signal,
    });
    text = reply.text;
    batchUsage = reply.usage;
  } catch (err) {
    if (signal?.aborted || isSystemicProviderError(err)) throw err;
    // A request-level rejection of the batch (one bad image, too many images,
    // payload too large) may still let every other image through alone.
    console.warn(`  batch of ${inputs.length} was rejected (${(err as Error).message}); retrying one at a time`);
    return captionSingles(cfg, inputs, signal);
  }

  let parsed: { results?: unknown[] };
  try {
    parsed = looseJson(text) as { results?: unknown[] };
    if (!Array.isArray(parsed.results) || parsed.results.length === 0) throw new Error("no results array");
    if (parsed.results.length !== inputs.length) {
      throw new Error(`expected ${inputs.length} results, got ${parsed.results.length}`);
    }
  } catch (err) {
    if (signal?.aborted) throw err;
    console.warn(`  batch of ${inputs.length} did not parse (${(err as Error).message}); retrying one at a time`);
    return captionSingles(cfg, inputs, signal);
  }
  // Charged once, on the first result; the rest carry none, so a caller summing
  // usage over a batch does not multiply the same call N times.
  return parsed.results.map((raw, i) => ({ ...toCaption(raw), usage: i === 0 ? batchUsage : undefined }));
}

async function translate(cfg: OpenAiCompatConfig, input: TranslateInput): Promise<TranslateResult> {
  const { text, usage } = await chat(
    cfg,
    [
      {
        role: "user",
        content: `${translatePrompt(input)}\n\nReply with ONE JSON object: {"items":[{"key":"...","text":"..."}]}`,
      },
    ],
    { maxTokens: MAX_OUTPUT.translate, schema: TRANSLATE_RESPONSE_SCHEMA },
  );
  const parsed = looseJson(text) as { items?: { key: string; text: string }[] };
  return { items: parsed.items ?? [], usage };
}

/**
 * A day summary, with a fallback that sacrifices highlights rather than the day.
 *
 * The full reply — every stop's cards, each with a title, a description and a
 * placard translation — is the longest JSON these prompts ask for, and a
 * truncation in it used to lose the whole day. If the first attempt does not
 * parse, a second asks only for the prose: the day keeps its summary and stop
 * headings, and the cards are left for the next run. Half a day beats none.
 */
async function summarizeDay(cfg: OpenAiCompatConfig, input: SummarizeDayInput): Promise<DaySummaryResult> {
  const { text } = await chat(
    cfg,
    [{ role: "user", content: `${dayPrompt(input)}\n\nReply with ONE JSON object:\n${dayJsonShape(input.alsoIn)}` }],
    { maxTokens: MAX_OUTPUT.day, schema: dayResponseSchema(input.alsoIn) },
  );
  try {
    return parseDaySummary(input, looseJson(text));
  } catch (err) {
    console.warn(`  day summary JSON did not parse (${(err as Error).message}); retrying without cards`);
    const plain = await chat(
      cfg,
      [
        {
          role: "user",
          content:
            `${dayPrompt(input)}\n\nThe cards are omitted this time. Reply with ONE JSON object:\n` +
            `{"summary":"2-4 sentence prose summary of the whole day",` +
            `"segments":[{"id":"the stop id, exactly as given","title":"venue or place, 1-4 words","summary":"1-3 sentences or null","highlights":[]}]}`,
        },
      ],
      { maxTokens: MAX_OUTPUT.day, schema: dayPlainResponseSchema(input.alsoIn) },
    );
    return parseDaySummary(input, looseJson(plain.text));
  }
}

async function summarizeTrip(cfg: OpenAiCompatConfig, input: SummarizeTripInput): Promise<TripSummaryResult> {
  const { text, usage } = await chat(
    cfg,
    [{ role: "user", content: `${tripPrompt(input)}\n\nReply with ONE JSON object:\n${tripJsonShape(input.alsoIn)}` }],
    { maxTokens: MAX_OUTPUT.trip, schema: tripResponseSchema(input.alsoIn) },
  );
  return { ...parseTripSummary(input, looseJson(text)), usage };
}

/**
 * A provider over any OpenAI-compatible Chat Completions endpoint.
 *
 * This used to be `deepseek.ts`, with the endpoint settings read straight from
 * `env.deepseek*`. They are a parameter now, because the wire format is a
 * standard: the same code serves DeepSeek, SiliconFlow, DashScope, Zhipu,
 * Moonshot, OpenRouter, a local Ollama, and anything else that accepts
 * `image_url` data URLs. What differs between them is not the shape but small
 * switches — `tokenParam` and `jsonMode` below exist because those really do
 * vary — so a new service is a config entry rather than a new module.
 *
 * Every call in a run shares one `cfg`, so a change of model or base URL takes
 * effect on the next run without rebuilding a client.
 */
export function createOpenAiCompatProvider(cfg: OpenAiCompatConfig): AiProvider {
  return {
    captionPhoto: (input, signal) => captionPhoto(cfg, input, signal),
    captionPhotos: (inputs, signal) => captionPhotos(cfg, inputs, signal),
    batchSize: cfg.batchSize ?? BATCH_SIZE,
    ...(cfg.loader
      ? {
          prepare: (signal?: AbortSignal, report?: (message: string) => void) =>
            cfg.loader!.ensureLoaded({ signal, report }),
        }
      : {}),
    summarizeDay: (input) => summarizeDay(cfg, input),
    summarizeTrip: (input) => summarizeTrip(cfg, input),
    translate: (input) => translate(cfg, input),
  };
}
