import { describe, expect, it } from "vitest";
import { createUnslothLoader } from "../src/providers/unslothLoader.js";

const MODEL = "unsloth/Qwen3.5-9B-GGUF";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function localEntries() {
  return {
    models: [
      // A half-cached Hub entry looks local too, but loading by its Hub-style id
      // makes Unsloth start a download instead of using the local copy.
      {
        id: MODEL,
        display_name: "Qwen3.5-9B-GGUF",
        model_id: MODEL,
        source: "hf_cache",
        model_format: "unknown",
        partial: true,
        path: "",
      },
      {
        id: "ref:7d42a72e40683cac79496a41597f3d3d",
        display_name: "Qwen3.5-9B-GGUF",
        model_id: MODEL,
        source: "lmstudio",
        model_format: "gguf",
        partial: false,
        path: "",
      },
    ],
  };
}

describe("the Unsloth model loader", () => {
  it("loads the local ref with analysis settings, then leaves an already-loaded model alone", async () => {
    let loaded = false;
    const loads: { body: Record<string, unknown>; auth: string | null }[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      const auth = new Headers(init?.headers).get("authorization");
      if (url.pathname === "/v1/models") {
        return json({ data: [{ id: MODEL, loaded }] });
      }
      if (url.pathname === "/api/models/local") {
        expect(auth).toBe("Bearer sk-test");
        return json(localEntries());
      }
      if (url.pathname === "/v1/load" && method === "POST") {
        loads.push({ body: JSON.parse(String(init?.body)) as Record<string, unknown>, auth });
        loaded = true;
        return json({ loaded: true });
      }
      throw new Error(`unexpected ${method} ${url.pathname}`);
    }) as typeof fetch;

    const report: string[] = [];
    const loader = createUnslothLoader({ baseUrl: "http://unsloth.test/v1", apiKey: "sk-test", model: MODEL, fetchImpl });
    await loader.ensureLoaded({ report: (message) => report.push(message) });
    expect(loads).toHaveLength(1);
    expect(loads[0].auth).toBe("Bearer sk-test");
    expect(loads[0].body).toEqual({
      model_path: "ref:7d42a72e40683cac79496a41597f3d3d",
      max_seq_length: 8192,
      n_parallel: 2,
      llama_extra_args: ["--mmproj-offload"],
    });
    expect(report.join("\n")).toMatch(/Loading Qwen3\.5-9B-GGUF in Unsloth Desktop/);
    expect(report.join("\n")).toMatch(/Qwen3\.5-9B-GGUF loaded in/);

    await loader.ensureLoaded();
    expect(loads).toHaveLength(1);
  });

  it("shares one load between requests that hit an unloaded model at the same time", async () => {
    let loaded = false;
    let loadCalls = 0;
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === "/v1/models") return json({ data: [{ id: MODEL, loaded }] });
      if (url.pathname === "/api/models/local") return json(localEntries());
      if (url.pathname === "/v1/load") {
        loadCalls++;
        await new Promise((resolve) => setTimeout(resolve, 40));
        loaded = true;
        return json({ loaded: true });
      }
      throw new Error(`unexpected ${init?.method ?? "GET"} ${url.pathname}`);
    }) as typeof fetch;

    const loader = createUnslothLoader({ baseUrl: "http://unsloth.test/v1", apiKey: "sk-test", model: MODEL, fetchImpl });
    await Promise.all([loader.ensureLoaded(), loader.ensureLoaded(), loader.ensureLoaded()]);
    expect(loadCalls).toBe(1);
    expect(loaded).toBe(true);
  });

  it("reloads a model that is resident with the wrong context window", async () => {
    let context = 46848;
    const loads: Record<string, unknown>[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === "/v1/models") {
        return json({ data: [{ id: "Qwen3.5-9B-GGUF", loaded: true, context_length: context }] });
      }
      if (url.pathname === "/api/models/local") return json(localEntries());
      if (url.pathname === "/v1/load") {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        loads.push(body);
        context = 8192;
        return json({ loaded: true });
      }
      throw new Error(`unexpected ${init?.method ?? "GET"} ${url.pathname}`);
    }) as typeof fetch;

    const loader = createUnslothLoader({ baseUrl: "http://unsloth.test/v1", apiKey: "sk-test", model: MODEL, fetchImpl });
    await loader.ensureLoaded();
    expect(loads).toHaveLength(1);
    expect(loads[0].force_reload).toBe(true);
    expect(loads[0].max_seq_length).toBe(8192);
    await loader.ensureLoaded();
    expect(loads).toHaveLength(1);
  });

  it("refuses to load a Hub id when no local GGUF entry exists, so it cannot trigger a download", async () => {
    const calls: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      calls.push(url.pathname);
      if (url.pathname === "/v1/models") return json({ data: [{ id: MODEL, loaded: false }] });
      if (url.pathname === "/api/models/local") {
        return json({ models: [localEntries().models[0]] });
      }
      throw new Error(`unexpected ${url.pathname}`);
    }) as typeof fetch;

    const loader = createUnslothLoader({ baseUrl: "http://unsloth.test/v1", apiKey: "sk-test", model: MODEL, fetchImpl });
    await expect(loader.ensureLoaded()).rejects.toThrow(/no local GGUF entry/);
    expect(calls).not.toContain("/v1/load");
  });

  it("matches a repo:quant spec against the loaded model and does not reload when quant and context match", async () => {
    let loads = 0;
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === "/v1/models") {
        return json({
          data: [
            { id: "unsloth/Qwen4-35B-A3B-GGUF", quant: "UD-IQ3_XXS", loaded: true, context_length: 8192 },
            { id: "unsloth/Qwen3.5-9B-GGUF", loaded: false },
          ],
        });
      }
      if (url.pathname === "/v1/load") {
        loads++;
        return json({ loaded: true });
      }
      throw new Error(`unexpected ${url.pathname}`);
    }) as typeof fetch;
    const loader = createUnslothLoader({
      baseUrl: "http://unsloth.test/v1",
      apiKey: "sk-test",
      model: "unsloth/Qwen4-35B-A3B-GGUF:UD-IQ3_XXS",
      fetchImpl,
    });
    await loader.ensureLoaded();
    expect(loads).toBe(0);
  });

  it("loads a complete Hugging Face cached repo by id with the requested quant variant", async () => {
    const loads: Record<string, unknown>[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === "/v1/models") return json({ data: [{ id: "unsloth/Qwen4-35B-A3B-GGUF", loaded: false }] });
      if (url.pathname === "/api/models/local") {
        return json({
          models: [
            // Same repo, but an incomplete cache entry must never be chosen.
            { id: "unsloth/Qwen4-35B-A3B-GGUF", model_id: "unsloth/Qwen4-35B-A3B-GGUF", model_format: "unknown", partial: true, source: "hf_cache" },
            { id: "unsloth/Qwen4-35B-A3B-GGUF", model_id: "unsloth/Qwen4-35B-A3B-GGUF", model_format: "gguf", partial: false, source: "hf_cache" },
          ],
        });
      }
      if (url.pathname === "/v1/load") {
        loads.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return json({ loaded: true });
      }
      throw new Error(`unexpected ${url.pathname}`);
    }) as typeof fetch;
    const loader = createUnslothLoader({
      baseUrl: "http://unsloth.test/v1",
      apiKey: "sk-test",
      model: "unsloth/Qwen4-35B-A3B-GGUF:UD-IQ3_XXS",
      fetchImpl,
    });
    await loader.ensureLoaded();
    expect(loads).toHaveLength(1);
    expect(loads[0]).toEqual({
      model_path: "unsloth/Qwen4-35B-A3B-GGUF",
      gguf_variant: "UD-IQ3_XXS",
      max_seq_length: 8192,
      n_parallel: 2,
      llama_extra_args: ["--mmproj-offload"],
    });
  });

  it("reloads when the loaded model is a different quant than the one named", async () => {
    let loads = 0;
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === "/v1/models") {
        return json({ data: [{ id: "unsloth/Qwen4-35B-A3B-GGUF", quant: "UD-Q4_K_XL", loaded: true, context_length: 8192 }] });
      }
      if (url.pathname === "/api/models/local") {
        return json({ models: [{ id: "unsloth/Qwen4-35B-A3B-GGUF", model_id: "unsloth/Qwen4-35B-A3B-GGUF", model_format: "gguf", partial: false }] });
      }
      if (url.pathname === "/v1/load") {
        loads++;
        return json({ loaded: true });
      }
      throw new Error(`unexpected ${url.pathname}`);
    }) as typeof fetch;
    const loader = createUnslothLoader({
      baseUrl: "http://unsloth.test/v1",
      apiKey: "sk-test",
      model: "unsloth/Qwen4-35B-A3B-GGUF:UD-IQ3_XXS",
      fetchImpl,
    });
    await loader.ensureLoaded();
    expect(loads).toBe(1);
  });

  it("surfaces a failed load with the server's message", async () => {
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === "/v1/models") return json({ data: [] });
      if (url.pathname === "/api/models/local") return json(localEntries());
      if (url.pathname === "/v1/load") {
        return json({ error: { message: "not enough GPU memory" } }, 500);
      }
      throw new Error(`unexpected ${url.pathname}`);
    }) as typeof fetch;

    const loader = createUnslothLoader({ baseUrl: "http://unsloth.test/v1", apiKey: "sk-test", model: MODEL, fetchImpl });
    await expect(loader.ensureLoaded()).rejects.toThrow(/Could not load Qwen3\.5-9B-GGUF in Unsloth Desktop: Unsloth Desktop 500: not enough GPU memory/);
  });
});
