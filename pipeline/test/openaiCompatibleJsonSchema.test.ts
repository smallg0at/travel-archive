import { afterEach, describe, expect, it, vi } from "vitest";
import { createOpenAiCompatProvider } from "../src/providers/openaiCompatible.js";
import { ProviderHttpError, isSystemicProviderError } from "../src/providers/errors.js";
import { PRESETS, presetById, providerById, resolveJsonMode } from "../src/providers/index.js";
import type { CaptionPhotoInput, SummarizeDayInput, SummarizeTripInput, TranslateInput } from "../src/providers/types.js";

const inputs = (n: number): CaptionPhotoInput[] =>
  Array.from({ length: n }, (_, i) => ({
    imageBase64: Buffer.from(`img-${i}`).toString("base64"),
    mediaType: "image/jpeg" as const,
    context: null,
  }));

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function chatReply(content: string): Response {
  return json({ choices: [{ message: { content } }], usage: { prompt_tokens: 10, completion_tokens: 5 } });
}

const captionObject = (i = 0) => ({
  content_type: "scene",
  caption: `Caption ${i}`,
  tags: ["t"],
  extracted_text: null,
  notable: false,
});

function provider(jsonMode: "json_schema" | "prompt" | "response_format" | undefined) {
  return createOpenAiCompatProvider({
    label: "Test provider",
    baseUrl: "http://provider.test/v1",
    apiKey: "sk-test",
    model: "test-model",
    ...(jsonMode ? { jsonMode } : {}),
  });
}

function bodyOf(init?: RequestInit): Record<string, unknown> {
  return JSON.parse(String(init?.body)) as Record<string, unknown>;
}

function imageCount(init?: RequestInit): number {
  const body = bodyOf(init) as { messages: { content: { type: string }[] }[] };
  return body.messages[0].content.filter((part) => part.type === "image_url").length;
}

const dayInput = (alsoIn: string | null = null): SummarizeDayInput => ({
  date: "2025-04-01",
  place: "Somewhere",
  stops: [
    {
      id: "s1",
      kind: "place",
      startTime: "2025-04-01T09:00:00",
      endTime: "2025-04-01T11:00:00",
      photos: [{ id: "p1", caption: "a caption", tags: ["t"], contentType: "scene" }],
    },
  ],
  timeUncertain: false,
  placeFromMetadataOnly: false,
  note: null,
  alsoIn,
});

const tripInput = (): SummarizeTripInput => ({
  name: null,
  startDate: "2025-04-01",
  endDate: "2025-04-02",
  days: [],
  notes: null,
  documents: [],
});

const translateInput = (): TranslateInput => ({
  sourceLang: "en",
  targetLang: "zh-Hans",
  items: [{ key: "k", text: "Hello", kind: "caption" }],
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("OpenAI-compatible json_schema mode", () => {
  it("sends a per-call strict JSON Schema in response_format for every operation", async () => {
    const bodies: Record<string, unknown>[] = [];
    const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = bodyOf(init);
      bodies.push(body);
      const rf = body.response_format as { type: string; json_schema?: { name: string } };
      expect(rf.type).toBe("json_schema");
      switch (rf.json_schema?.name) {
        case "caption":
          return chatReply(JSON.stringify(captionObject()));
        case "caption_batch":
          return chatReply(JSON.stringify({ results: [captionObject(0), captionObject(1)] }));
        case "translation":
          return chatReply(JSON.stringify({ items: [{ key: "k", text: "你好" }] }));
        case "day_summary":
          return chatReply(
            JSON.stringify({
              summary: "A day.",
              segments: [{ id: "s1", title: "Museum", summary: null, highlights: [] }],
            }),
          );
        case "trip_summary":
          return chatReply(JSON.stringify({ name: "A trip", narrative: "Once.", places: ["Somewhere"] }));
        default:
          throw new Error(`unexpected schema ${rf.json_schema?.name}`);
      }
    }) as typeof fetch;
    vi.stubGlobal("fetch", fetchImpl);

    const p = provider("json_schema");
    const one = await p.captionPhoto(inputs(1)[0]!);
    expect(one.caption).toBe("Caption 0");
    const batch = await p.captionPhotos!(inputs(2));
    expect(batch.map((r) => r?.caption)).toEqual(["Caption 0", "Caption 1"]);
    const translated = await p.translate(translateInput());
    expect(translated.items).toEqual([{ key: "k", text: "你好" }]);
    const day = await p.summarizeDay(dayInput("zh-Hans"));
    expect(day.summary).toBe("A day.");
    const trip = await p.summarizeTrip(tripInput());
    expect(trip.name).toBe("A trip");

    expect(bodies.map((b) => (b.response_format as { json_schema: { name: string } }).json_schema.name)).toEqual([
      "caption",
      "caption_batch",
      "translation",
      "day_summary",
      "trip_summary",
    ]);
    for (const body of bodies) {
      const rf = body.response_format as {
        type: string;
        json_schema: { name: string; strict: boolean; schema: Record<string, unknown> };
      };
      expect(rf.type).toBe("json_schema");
      expect(rf.json_schema.strict).toBe(true);
      expect(rf.json_schema.schema.type).toBe("object");
      expect(rf.json_schema.schema.additionalProperties).toBe(false);
      // None of Gemini's vocabulary leaks into the OpenAI request.
      const serialized = JSON.stringify(rf.json_schema.schema);
      expect(serialized).not.toMatch(/nullable/);
      expect(serialized).not.toMatch(/"type":"(?:OBJECT|STRING|ARRAY|BOOLEAN|NUMBER|INTEGER)"/);
    }

    const captionSchema = (bodies[0]!.response_format as { json_schema: { schema: Record<string, any> } }).json_schema
      .schema;
    expect(captionSchema.required).toEqual(["content_type", "caption", "tags", "extracted_text", "notable"]);
    expect(captionSchema.properties.content_type.enum).toEqual([
      "scene",
      "document",
      "food",
      "landscape",
      "screenshot",
      "other",
    ]);
    expect(captionSchema.properties.extracted_text.type).toEqual(["string", "null"]);
    expect(captionSchema.properties.notable.type).toBe("boolean");

    const batchSchema = (bodies[1]!.response_format as { json_schema: { schema: Record<string, any> } }).json_schema
      .schema;
    expect(batchSchema.required).toEqual(["results"]);
    expect(batchSchema.properties.results.type).toBe("array");
    expect(batchSchema.properties.results.items.properties.caption.type).toBe("string");
    expect(batchSchema.properties.results.items.additionalProperties).toBe(false);

    const daySchema = (bodies[3]!.response_format as { json_schema: { schema: Record<string, any> } }).json_schema
      .schema;
    // The second-language twins ride along when alsoIn is set.
    expect(daySchema.properties.summary_alt.type).toBe("string");
    expect(daySchema.required).toContain("summary_alt");
    const segmentItem = daySchema.properties.segments.items;
    expect(segmentItem.required).toContain("title_alt");
    expect(segmentItem.properties.summary.type).toEqual(["string", "null"]);
    expect(segmentItem.properties.highlights.items.properties.size.enum).toEqual(["full", "half", "normal"]);
    expect(segmentItem.properties.highlights.items.properties.description.type).toEqual(["string", "null"]);

    const tripSchema = (bodies[4]!.response_format as { json_schema: { schema: Record<string, any> } }).json_schema
      .schema;
    expect(tripSchema.required).toEqual(["name", "narrative", "places"]);
    expect(tripSchema.properties.places.items.type).toBe("string");
  });

  it("leaves the existing response_format and prompt modes unchanged", async () => {
    const bodies: Record<string, unknown>[] = [];
    vi.stubGlobal(
      "fetch",
      (async (_input: RequestInfo | URL, init?: RequestInit) => {
        bodies.push(bodyOf(init));
        return chatReply(JSON.stringify(captionObject()));
      }) as typeof fetch,
    );

    await provider(undefined).captionPhoto(inputs(1)[0]!);
    await provider("response_format").captionPhoto(inputs(1)[0]!);
    await provider("prompt").captionPhoto(inputs(1)[0]!);

    expect(bodies[0]!.response_format).toEqual({ type: "json_object" });
    expect(bodies[1]!.response_format).toEqual({ type: "json_object" });
    expect(bodies[2]).not.toHaveProperty("response_format");
  });

  it("falls back to single-image requests under json_schema when the batch reply is malformed or short", async () => {
    const requests: { n: number; name?: string }[] = [];
    const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = bodyOf(init);
      const rf = body.response_format as { type: string; json_schema?: { name: string } };
      expect(rf.type).toBe("json_schema");
      const n = imageCount(init);
      requests.push({ n, name: rf.json_schema?.name });
      if (n === 2) return chatReply(JSON.stringify({ results: [captionObject(0)] })); // one result for two images
      if (n === 3) return chatReply("I cannot format that as JSON today."); // unparseable
      return chatReply(JSON.stringify(captionObject(0)));
    }) as typeof fetch;
    vi.stubGlobal("fetch", fetchImpl);
    const p = provider("json_schema");

    const two = await p.captionPhotos!(inputs(2));
    expect(requests).toEqual([
      { n: 2, name: "caption_batch" },
      { n: 1, name: "caption" },
      { n: 1, name: "caption" },
    ]);
    expect(two.map((r) => r?.caption)).toEqual(["Caption 0", "Caption 0"]);

    requests.length = 0;
    const three = await p.captionPhotos!(inputs(3));
    expect(requests).toEqual([
      { n: 3, name: "caption_batch" },
      { n: 1, name: "caption" },
      { n: 1, name: "caption" },
      { n: 1, name: "caption" },
    ]);
    expect(three.map((r) => r?.caption)).toEqual(["Caption 0", "Caption 0", "Caption 0"]);
  });

  it("falls back on a batch-specific 400 under json_schema, but stops on systemic/schema rejections", async () => {
    // A genuine batch-level rejection: singles still work and keep the single-caption schema.
    const batchRejected: { n: number; name?: string }[] = [];
    vi.stubGlobal(
      "fetch",
      (async (_input: RequestInfo | URL, init?: RequestInit) => {
        const body = bodyOf(init);
        const rf = body.response_format as { type: string; json_schema?: { name: string } };
        const n = imageCount(init);
        batchRejected.push({ n, name: rf.json_schema?.name });
        if (n > 1) return json({ error: { message: "too many images for this model" } }, 400);
        return chatReply(JSON.stringify(captionObject(0)));
      }) as typeof fetch,
    );
    const recovered = await provider("json_schema").captionPhotos!(inputs(2));
    expect(batchRejected).toEqual([
      { n: 2, name: "caption_batch" },
      { n: 1, name: "caption" },
      { n: 1, name: "caption" },
    ]);
    expect(recovered.map((r) => r?.caption)).toEqual(["Caption 0", "Caption 0"]);

    // A 400 blaming response_format/json_schema itself is systemic: retrying singles
    // would send the same unsupported field N more times.
    const schemaRejected: number[] = [];
    vi.stubGlobal(
      "fetch",
      (async (_input: RequestInfo | URL, init?: RequestInit) => {
        schemaRejected.push(imageCount(init));
        return json({ error: { message: "response_format type json_schema is not supported by this model" } }, 400);
      }) as typeof fetch,
    );
    const err = await provider("json_schema")
      .captionPhotos!(inputs(3))
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderHttpError);
    expect((err as ProviderHttpError).status).toBe(400);
    expect(isSystemicProviderError(err)).toBe(true);
    expect(schemaRejected).toEqual([3]);

    // Auth failures were already systemic and still are.
    const denied: number[] = [];
    vi.stubGlobal(
      "fetch",
      (async (_input: RequestInfo | URL, init?: RequestInit) => {
        denied.push(imageCount(init));
        return json({ error: { message: "Invalid API key" } }, 401);
      }) as typeof fetch,
    );
    const authErr = await provider("json_schema")
      .captionPhotos!(inputs(2))
      .catch((e: unknown) => e);
    expect(authErr).toBeInstanceOf(ProviderHttpError);
    expect((authErr as ProviderHttpError).status).toBe(401);
    expect(isSystemicProviderError(authErr)).toBe(true);
    expect(denied).toEqual([2]);
  });

  it("uses a cardless schema for the day-summary retry under json_schema", async () => {
    const calls: { name?: string; schema: Record<string, any> }[] = [];
    vi.stubGlobal(
      "fetch",
      (async (_input: RequestInfo | URL, init?: RequestInit) => {
        const rf = bodyOf(init).response_format as {
          type: string;
          json_schema: { name: string; schema: Record<string, any> };
        };
        calls.push({ name: rf.json_schema.name, schema: rf.json_schema.schema });
        if (rf.json_schema.name === "day_summary") return chatReply(JSON.stringify({ segments: [] })); // missing summary
        return chatReply(
          JSON.stringify({
            summary: "Just the prose.",
            summary_alt: "只有文字。",
            segments: [{ id: "s1", title: "Museum", title_alt: "博物馆", summary: null, summary_alt: null }],
          }),
        );
      }) as typeof fetch,
    );

    const result = await provider("json_schema").summarizeDay(dayInput("zh-Hans"));
    expect(calls.map((c) => c.name)).toEqual(["day_summary", "day_summary_plain"]);
    const plain = calls[1]!.schema;
    expect(plain.additionalProperties).toBe(false);
    expect(plain.properties.summary_alt.type).toBe("string");
    expect(plain.properties.segments.items.properties).not.toHaveProperty("highlights");
    expect(plain.properties.segments.items.properties.summary.type).toEqual(["string", "null"]);
    expect(result.summary).toBe("Just the prose.");
    expect(result.segments).toEqual([{ id: "s1", title: "Museum", summary: null, highlights: [] }]);
    expect(result.native?.pairs).toEqual([
      ["Just the prose.", "只有文字。"],
      ["Museum", "博物馆"],
    ]);
  });

  it("keeps presets unchanged and lets <PROVIDER>_JSON_MODE opt in or out", async () => {
    for (const preset of PRESETS) {
      expect(preset.jsonMode, `${preset.id} must not default to json_schema yet`).not.toBe("json_schema");
    }
    const lmstudio = presetById("lmstudio")!;
    const unsloth = presetById("unsloth")!;
    expect(resolveJsonMode(lmstudio, {})).toBe("prompt");
    expect(resolveJsonMode(unsloth, {})).toBe("prompt");
    expect(resolveJsonMode(presetById("deepseek")!, {})).toBeUndefined();
    expect(resolveJsonMode(lmstudio, { LMSTUDIO_JSON_MODE: "json_schema" })).toBe("json_schema");
    expect(resolveJsonMode(presetById("deepseek")!, { DEEPSEEK_JSON_MODE: "json_schema" })).toBe("json_schema");
    expect(resolveJsonMode(lmstudio, { LMSTUDIO_JSON_MODE: "response_format" })).toBe("response_format");
    expect(() => resolveJsonMode(lmstudio, { LMSTUDIO_JSON_MODE: "yaml" })).toThrow(/LMSTUDIO_JSON_MODE/);

    // End to end through the preset table: default stays prompt, override carries a schema.
    const bodies: Record<string, unknown>[] = [];
    vi.stubGlobal(
      "fetch",
      (async (_input: RequestInfo | URL, init?: RequestInit) => {
        bodies.push(bodyOf(init));
        return chatReply(JSON.stringify(captionObject()));
      }) as typeof fetch,
    );
    vi.stubEnv("LMSTUDIO_API_KEY", "sk-test");
    vi.stubEnv("LMSTUDIO_MODEL", "test-model");
    vi.stubEnv("LMSTUDIO_BASE_URL", "http://lmstudio.test/v1");
    vi.stubEnv("LMSTUDIO_JSON_MODE", "");
    await providerById("lmstudio").captionPhoto(inputs(1)[0]!);
    expect(bodies[0]).not.toHaveProperty("response_format");

    vi.stubEnv("LMSTUDIO_JSON_MODE", "json_schema");
    await providerById("lmstudio").captionPhoto(inputs(1)[0]!);
    const rf = bodies[1]!.response_format as { type: string; json_schema: { name: string; strict: boolean } };
    expect(rf.type).toBe("json_schema");
    expect(rf.json_schema.name).toBe("caption");
    expect(rf.json_schema.strict).toBe(true);
  });
});
