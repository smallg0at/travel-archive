import { afterEach, describe, expect, it, vi } from "vitest";
import { createOpenAiCompatProvider } from "../src/providers/openaiCompatible.js";
import { createUnslothLoader } from "../src/providers/unslothLoader.js";
import { ProviderHttpError, isSystemicProviderError } from "../src/providers/errors.js";
import type { CaptionPhotoInput } from "../src/providers/types.js";

const MODEL = "unsloth/Qwen3.5-9B-GGUF";
const inputs = (n: number): CaptionPhotoInput[] =>
  Array.from({ length: n }, (_, i) => ({ imageBase64: Buffer.from(`img-${i}`).toString("base64"), mediaType: "image/jpeg" as const, context: null }));

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function captionObject(i: number) {
  return { content_type: "scene", caption: `Caption ${i}`, tags: ["t"], extracted_text: null, notable: false };
}

function chatReply(content: string): Response {
  return json({ choices: [{ message: { content } }], usage: { prompt_tokens: 10, completion_tokens: 5 } });
}

function imageCount(init?: RequestInit): number {
  const body = JSON.parse(String(init?.body)) as { messages: { content: { type: string }[] }[] };
  return body.messages[0].content.filter((part) => part.type === "image_url").length;
}

function providerWithLoader(fetchImpl: typeof fetch) {
  const loader = createUnslothLoader({ baseUrl: "http://unsloth.test/v1", apiKey: "sk-test", model: MODEL, fetchImpl });
  return createOpenAiCompatProvider({
    label: "Local (Unsloth Desktop)",
    baseUrl: "http://unsloth.test/v1",
    apiKey: "sk-test",
    model: MODEL,
    jsonMode: "prompt",
    reasoningEffort: "none",
    batchSize: 4,
    loader,
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("OpenAI-compatible caption batches", () => {
  it("loads an unloaded Unsloth model and retries the same batch instead of failing it", async () => {
    let loaded = false;
    let chatCalls = 0;
    let loadCalls = 0;
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === "/v1/models") return json({ data: [{ id: MODEL, loaded }] });
      if (url.pathname === "/api/models/local") {
        return json({ models: [{ id: "ref:local-model", model_id: MODEL, model_format: "gguf", source: "lmstudio", partial: false }] });
      }
      if (url.pathname === "/v1/load") {
        loadCalls++;
        loaded = true;
        return json({ loaded: true });
      }
      if (url.pathname === "/v1/chat/completions") {
        chatCalls++;
        if (!loaded) {
          return json(
            { error: { message: "No model loaded. Call POST /models/load first. Or enable Model auto-switch (Settings > API)." } },
            400,
          );
        }
        const n = imageCount(init);
        return chatReply(JSON.stringify({ results: Array.from({ length: n }, (_, i) => captionObject(i)) }));
      }
      throw new Error(`unexpected ${init?.method ?? "GET"} ${url.pathname}`);
    }) as typeof fetch;
    vi.stubGlobal("fetch", fetchImpl);

    const provider = providerWithLoader(fetchImpl);
    const results = await provider.captionPhotos!(inputs(2));
    expect(loaded).toBe(true);
    expect(loadCalls).toBe(1);
    expect(chatCalls).toBe(2);
    expect(results.map((r) => r?.caption)).toEqual(["Caption 0", "Caption 1"]);
  });

  it("shares a single reload between concurrent requests and retries both", async () => {
    let loaded = false;
    let loadCalls = 0;
    let chatCalls = 0;
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === "/v1/models") return json({ data: [{ id: MODEL, loaded }] });
      if (url.pathname === "/api/models/local") {
        return json({ models: [{ id: "ref:local-model", model_id: MODEL, model_format: "gguf", source: "lmstudio", partial: false }] });
      }
      if (url.pathname === "/v1/load") {
        loadCalls++;
        await new Promise((resolve) => setTimeout(resolve, 50));
        loaded = true;
        return json({ loaded: true });
      }
      if (url.pathname === "/v1/chat/completions") {
        chatCalls++;
        if (!loaded) return json({ error: { message: "No model loaded." } }, 400);
        const n = imageCount(init);
        return chatReply(JSON.stringify({ results: Array.from({ length: n }, (_, i) => captionObject(i)) }));
      }
      throw new Error(`unexpected ${url.pathname}`);
    }) as typeof fetch;
    vi.stubGlobal("fetch", fetchImpl);

    const provider = providerWithLoader(fetchImpl);
    const [a, b] = await Promise.all([provider.captionPhotos!(inputs(2)), provider.captionPhotos!(inputs(2))]);
    expect(loadCalls).toBe(1);
    expect(chatCalls).toBe(4);
    expect(a?.map((r) => r?.caption)).toEqual(["Caption 0", "Caption 1"]);
    expect(b?.map((r) => r?.caption)).toEqual(["Caption 0", "Caption 1"]);
  });

  it("falls back to one image per request when the batch reply is malformed or the wrong length", async () => {
    const chatCounts: number[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname !== "/v1/chat/completions") throw new Error(`unexpected ${url.pathname}`);
      const n = imageCount(init);
      chatCounts.push(n);
      if (n === 2) return chatReply(JSON.stringify({ results: [captionObject(0)] })); // one result for two images
      if (n === 3) return chatReply("I cannot format that as JSON today."); // unparseable
      return chatReply(JSON.stringify(captionObject(0)));
    }) as typeof fetch;
    vi.stubGlobal("fetch", fetchImpl);
    const provider = createOpenAiCompatProvider({
      label: "Test provider",
      baseUrl: "http://provider.test/v1",
      apiKey: "sk-test",
      model: "test-model",
      jsonMode: "prompt",
    });

    const two = await provider.captionPhotos!(inputs(2));
    expect(chatCounts).toEqual([2, 1, 1]);
    expect(two.map((r) => r?.caption)).toEqual(["Caption 0", "Caption 0"]);

    chatCounts.length = 0;
    const three = await provider.captionPhotos!(inputs(3));
    expect(chatCounts).toEqual([3, 1, 1, 1]);
    expect(three).toHaveLength(3);
    expect(three.every((r) => r?.caption === "Caption 0")).toBe(true);
  });

  it("falls back to single requests when the endpoint rejects the batch itself, but not when the key is rejected", async () => {
    const batches: number[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname !== "/v1/chat/completions") throw new Error(`unexpected ${url.pathname}`);
      const n = imageCount(init);
      batches.push(n);
      if (n > 1) return json({ error: { message: "too many images for this model" } }, 400);
      return chatReply(JSON.stringify(captionObject(0)));
    }) as typeof fetch;
    vi.stubGlobal("fetch", fetchImpl);
    const provider = createOpenAiCompatProvider({
      label: "Test provider",
      baseUrl: "http://provider.test/v1",
      apiKey: "sk-test",
      model: "test-model",
      jsonMode: "prompt",
    });
    const results = await provider.captionPhotos!(inputs(3));
    expect(batches).toEqual([3, 1, 1, 1]);
    expect(results.every((r) => r?.caption === "Caption 0")).toBe(true);

    const denied: number[] = [];
    const authFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      denied.push(imageCount(init));
      return json({ error: { message: "Invalid API key" } }, 401);
    }) as typeof fetch;
    vi.stubGlobal("fetch", authFetch);
    const err = await provider.captionPhotos!(inputs(2)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderHttpError);
    expect((err as ProviderHttpError).status).toBe(401);
    expect(isSystemicProviderError(err)).toBe(true);
    expect(denied).toEqual([2]);
  });

  it("stops without per-image retries when the model cannot be loaded", async () => {
    let chatCalls = 0;
    let loadCalls = 0;
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === "/v1/models") return json({ data: [{ id: MODEL, loaded: false }] });
      if (url.pathname === "/api/models/local") {
        return json({ models: [{ id: "ref:local-model", model_id: MODEL, model_format: "gguf", source: "lmstudio", partial: false }] });
      }
      if (url.pathname === "/v1/load") {
        loadCalls++;
        return json({ error: { message: "GPU out of memory" } }, 500);
      }
      if (url.pathname === "/v1/chat/completions") {
        chatCalls++;
        return json({ error: { message: "No model loaded." } }, 400);
      }
      throw new Error(`unexpected ${url.pathname}`);
    }) as typeof fetch;
    vi.stubGlobal("fetch", fetchImpl);
    const provider = providerWithLoader(fetchImpl);
    const err = await provider.captionPhotos!(inputs(3)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderHttpError);
    expect((err as Error).message).toMatch(/No model loaded/);
    expect(isSystemicProviderError(err)).toBe(true);
    expect(loadCalls).toBe(1);
    expect(chatCalls).toBe(1);
  });
});
