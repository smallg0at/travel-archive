import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OrganizeContextPreflight } from "@travel-archive/shared";
import type { SummarizeDayInput } from "../src/providers/types.js";
import { DAY_PROMPT_CHARS_PER_TOKEN, daySummaryRequestText, estimateDaySummaryPromptTokens } from "../src/providers/summarise.js";
import { reloadEnv } from "../src/env.js";
import {
  buildContextPreflight,
  contextPreflightMessages,
  localContextInfo,
  type LocalContextInfo,
} from "../src/jobs/contextPreflight.js";
import { loadLocalIndex, saveLocalIndex, saveLocalShard } from "../src/localArchiveStore.js";
import { localTripId, writeLocalTripDefinitions } from "../src/localTripDefs.js";
import { localPhotoRecord, type LocalPhotoSnapshot } from "../src/localRecord.js";
import { planLocalOrganize, runLocalOrganize } from "../src/jobs/localOrganize.js";
import type { AiProvider } from "../src/providers/types.js";

/**
 * LO34: a local day summary can overflow the loaded context window, and
 * organize sends the whole day. These pin the conservative preflight: local
 * plans/runs warn before the first model call, the warning never skips or
 * rewrites a day, the threshold is configurable, and cloud providers are
 * completely untouched.
 */

let home = "";
const previousHome = process.env.ARCHIVE_HOME;
const previousProvider = process.env.AI_PROVIDER;
const previousContextTokens = process.env.LOCAL_CONTEXT_TOKENS;
const SOURCE_ID = "source-a";

async function useHome(): Promise<void> {
  home = await mkdtemp(join(tmpdir(), "local-context-preflight-"));
  process.env.ARCHIVE_HOME = home;
}

function setEnv(provider: string | undefined, contextTokens?: string): void {
  if (provider === undefined) delete process.env.AI_PROVIDER;
  else process.env.AI_PROVIDER = provider;
  if (contextTokens === undefined) delete process.env.LOCAL_CONTEXT_TOKENS;
  else process.env.LOCAL_CONTEXT_TOKENS = contextTokens;
  reloadEnv();
}

afterEach(async () => {
  if (previousHome === undefined) delete process.env.ARCHIVE_HOME;
  else process.env.ARCHIVE_HOME = previousHome;
  if (previousProvider === undefined) delete process.env.AI_PROVIDER;
  else process.env.AI_PROVIDER = previousProvider;
  if (previousContextTokens === undefined) delete process.env.LOCAL_CONTEXT_TOKENS;
  else process.env.LOCAL_CONTEXT_TOKENS = previousContextTokens;
  reloadEnv();
  if (home) await rm(home, { recursive: true, force: true });
  home = "";
});

function snapshot(overrides: Partial<LocalPhotoSnapshot> = {}): LocalPhotoSnapshot {
  return {
    sourceId: SOURCE_ID,
    relativePath: "2025-04/photo.jpg",
    fingerprint: "sha256:fixture",
    fileName: "IMG_20250412_143022.jpg",
    month: "2025-04",
    takenAt: "2025-04-12T14:30:22.000Z",
    dateSource: "filename",
    timeSuspect: false,
    width: 1200,
    height: 800,
    bytes: 42,
    gps: null,
    video: null,
    ...overrides,
  };
}

/** One analyzed photo in a trip day, so the day is always a rewrite candidate. */
async function seedLocalDay(caption: string): Promise<void> {
  const photo = {
    ...localPhotoRecord(snapshot(), []),
    analyzedAt: "2025-04-13T00:00:00.000Z",
    contentType: "scene" as const,
    caption,
    tags: ["city"],
  };
  await saveLocalIndex(SOURCE_ID, {
    schemaVersion: 14,
    generatedAt: new Date().toISOString(),
    months: [
      {
        month: "2025-04",
        label: "April 2025",
        photoCount: 1,
        representativeCount: 1,
        analyzedCount: 1,
        coverPhotoId: photo.id,
      },
    ],
    sections: [],
  });
  await saveLocalShard(SOURCE_ID, { month: "2025-04", generatedAt: "", photos: { [photo.id]: photo } });
  await writeLocalTripDefinitions(SOURCE_ID, [
    {
      id: localTripId("City visit", "2025-04-12"),
      name: "City visit",
      startDate: "2025-04-12",
      endDate: "2025-04-12",
    },
  ]);
}

/** Long enough to exceed 8192 tokens at the conservative chars/3 heuristic. */
const HUGE_CAPTION = "A long museum caption describing every exhibit on the wall. ".repeat(700);

function dayInput(caption: string): SummarizeDayInput {
  return {
    date: "2025-04-12",
    place: "The museum",
    note: null,
    timeUncertain: false,
    placeFromMetadataOnly: false,
    stops: [
      {
        id: "s1",
        kind: "place",
        startTime: "2025-04-12T09:00:00",
        endTime: "2025-04-12T11:00:00",
        photos: [{ id: "p1", caption, tags: [], contentType: "scene" }],
      },
    ],
  };
}

describe("day prompt token estimate", () => {
  it("is a transparent ceil(prompt chars / 3), not a tokenizer claim", () => {
    const input = dayInput("A short caption");
    const text = daySummaryRequestText(input);
    expect(DAY_PROMPT_CHARS_PER_TOKEN).toBe(3);
    expect(text).toContain("A short caption");
    expect(estimateDaySummaryPromptTokens(input)).toBe(Math.ceil(text.length / 3));
    expect(estimateDaySummaryPromptTokens(dayInput(HUGE_CAPTION))).toBeGreaterThan(8192);
  });
});

describe("localContextInfo", () => {
  it("returns null for cloud providers, including gemini", () => {
    setEnv("deepseek");
    expect(localContextInfo("deepseek")).toBeNull();
    expect(localContextInfo("gemini")).toBeNull();
  });

  it("marks unsloth's loader-set 8192 as known and other local defaults as assumed", () => {
    setEnv("lmstudio");
    expect(localContextInfo("lmstudio")).toEqual({
      providerId: "lmstudio",
      tokens: 8192,
      known: false,
      source: "assumed",
    });
    setEnv("unsloth");
    expect(localContextInfo("unsloth")).toEqual({
      providerId: "unsloth",
      tokens: 8192,
      known: true,
      source: "unsloth-loader",
    });
  });

  it("uses a valid LOCAL_CONTEXT_TOKENS override as a known window", () => {
    setEnv("lmstudio", "16384");
    expect(localContextInfo("lmstudio")).toEqual({
      providerId: "lmstudio",
      tokens: 16384,
      known: true,
      source: "env",
    });
  });

  it("accepts an explicit test override and rejects an invalid env value", () => {
    setEnv("lmstudio", "not-a-number");
    expect(localContextInfo("lmstudio")).toMatchObject({ tokens: 8192, known: false });
    expect(localContextInfo("lmstudio", { tokens: 12288, known: true })).toMatchObject({
      tokens: 12288,
      known: true,
    });
  });
});

describe("buildContextPreflight", () => {
  const info: LocalContextInfo = { providerId: "lmstudio", tokens: 2000, known: false, source: "assumed" };

  it("flags only candidates above the threshold and keeps the counts", () => {
    const small = buildContextPreflight(info, [{ date: "2025-04-01", analyzed: 1, input: dayInput("small") }]);
    expect(small.checked).toBe(1);
    expect(small.overflow).toEqual([]);
    expect(contextPreflightMessages(small)).toEqual([]);

    const mixed = buildContextPreflight(info, [
      { date: "2025-04-01", analyzed: 1, input: dayInput("small") },
      { date: "2025-04-02", analyzed: 2, input: dayInput(HUGE_CAPTION) },
    ]);
    expect(mixed.overflow).toHaveLength(1);
    expect(mixed.overflow[0]).toMatchObject({ date: "2025-04-02", analyzed: 2 });
    expect(mixed.overflow[0]!.estimatedTokens).toBeGreaterThan(2000);
    const lines = contextPreflightMessages(mixed);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/Warning: local context preflight/);
    expect(lines[0]).toMatch(/actual loaded context not verified/);
    expect(lines[0]).toMatch(/not an exact tokenizer count/);
  });
});

describe("local organize context preflight", () => {
  it("plans and runs with an explicit warning before the first model call, still sending the day", async () => {
    await useHome();
    setEnv("lmstudio");
    await seedLocalDay(HUGE_CAPTION);
    const opts = { sourceId: SOURCE_ID, only: null, force: false };

    const plan = await planLocalOrganize(opts);
    expect(plan.rewrite).toBe(1);
    const preflight = plan.contextPreflight as OrganizeContextPreflight | undefined;
    expect(preflight).toMatchObject({
      provider: "lmstudio",
      contextTokens: 8192,
      contextKnown: false,
      contextSource: "assumed",
      checked: 1,
      truncated: false,
    });
    expect(preflight!.method).toMatch(/not an exact tokenizer count/);
    expect(preflight!.overflow).toHaveLength(1);
    expect(preflight!.overflow[0]).toMatchObject({ date: "2025-04-12", analyzed: 1 });
    expect(preflight!.overflow[0]!.estimatedTokens).toBeGreaterThan(8192);

    const progress: string[] = [];
    let calls = 0;
    let callAt = -1;
    const provider: Pick<AiProvider, "summarizeDay"> = {
      async summarizeDay(input) {
        calls++;
        callAt = progress.length;
        return {
          summary: "Written anyway.",
          segments: input.stops.map((stop) => ({
            id: stop.id,
            title: "City stop",
            summary: null,
            highlights: [],
          })),
        };
      },
    };

    const result = await runLocalOrganize(
      opts,
      (event) => {
        if (event.message) progress.push(event.message);
      },
      undefined,
      { provider, assertGazetteerReady: async () => {} },
    );

    expect(calls).toBe(1);
    expect(callAt).toBeGreaterThanOrEqual(0);
    const beforeCall = progress.slice(0, callAt);
    expect(beforeCall.some((line) => /Warning: local context preflight/.test(line))).toBe(true);
    expect(beforeCall.some((line) => line.includes("2025-04-12") && /actual loaded context not verified/.test(line))).toBe(true);
    expect(progress.some((line) => /Warning: 2025-04-12 may exceed the assumed 8192-token local context/.test(line))).toBe(true);
    expect(result.summarized).toBe(1);
    expect(result.failed).toBe(0);
    const index = await loadLocalIndex(SOURCE_ID);
    expect(index.sections.flatMap((section) => section.days)[0]?.summary).toBe("Written anyway.");
  });

  it("treats unsloth's loader context as known", async () => {
    await useHome();
    setEnv("unsloth");
    await seedLocalDay(HUGE_CAPTION);
    const plan = await planLocalOrganize({ sourceId: SOURCE_ID, only: null, force: false });
    expect(plan.contextPreflight).toMatchObject({
      provider: "unsloth",
      contextTokens: 8192,
      contextKnown: true,
      contextSource: "unsloth-loader",
    });
    expect(plan.contextPreflight!.overflow).toHaveLength(1);
    const [line] = contextPreflightMessages(plan.contextPreflight!);
    expect(line).toMatch(/set by the Unsloth loader/);
    expect(line).not.toMatch(/actual loaded context not verified/);
  });

  it("honours LOCAL_CONTEXT_TOKENS as the configurable threshold", async () => {
    await useHome();
    setEnv("lmstudio", "100000");
    await seedLocalDay(HUGE_CAPTION);

    const plan = await planLocalOrganize({ sourceId: SOURCE_ID, only: null, force: false });
    expect(plan.contextPreflight).toMatchObject({
      contextTokens: 100000,
      contextKnown: true,
      contextSource: "env",
      overflow: [],
    });
    const progress: string[] = [];
    const result = await runLocalOrganize(
      { sourceId: SOURCE_ID, only: null, force: false },
      (event) => {
        if (event.message) progress.push(event.message);
      },
      undefined,
      {
        provider: {
          async summarizeDay(input) {
            return {
              summary: "Fits under the raised limit.",
              segments: input.stops.map((stop) => ({ id: stop.id, title: "City stop", summary: null, highlights: [] })),
            };
          },
        },
        assertGazetteerReady: async () => {},
      },
    );
    expect(result.summarized).toBe(1);
    expect(progress.some((line) => /context preflight|may exceed/i.test(line))).toBe(false);
  });

  it("leaves cloud providers completely unaffected, even for an oversized day", async () => {
    await useHome();
    setEnv("deepseek");
    await seedLocalDay(HUGE_CAPTION);

    const plan = await planLocalOrganize({ sourceId: SOURCE_ID, only: null, force: false });
    expect(plan.rewrite).toBe(1);
    expect(plan.contextPreflight).toBeUndefined();

    const progress: string[] = [];
    let calls = 0;
    const result = await runLocalOrganize(
      { sourceId: SOURCE_ID, only: null, force: false },
      (event) => {
        if (event.message) progress.push(event.message);
      },
      undefined,
      {
        provider: {
          async summarizeDay(input) {
            calls++;
            return {
              summary: "Cloud summary.",
              segments: input.stops.map((stop) => ({ id: stop.id, title: "City stop", summary: null, highlights: [] })),
            };
          },
        },
        assertGazetteerReady: async () => {},
      },
    );
    expect(calls).toBe(1);
    expect(result.summarized).toBe(1);
    expect(progress.some((line) => /Warning|context preflight|may exceed/i.test(line))).toBe(false);
  });
});
