/**
 * Unsloth Desktop model loading for jobs that use its OpenAI-compatible API.
 *
 * Unsloth only serves a model while one is resident: opening a chat on another
 * model, ejecting the model, or restarting Studio leaves `/v1/chat/completions`
 * answering 400 "No model loaded". The pipeline used to treat that as a failed
 * photo and burn through the whole batch. This loader makes the provider
 * self-sufficient:
 *
 *  - before a job starts, check `/v1/models` and load the configured model if
 *    it is not resident (or is resident with the wrong context length);
 *  - when a request still comes back "No model loaded", load again and retry
 *    the same request instead of failing the photos;
 *  - load with the settings measured for analysis on this machine: 8K context,
 *    two parallel slots, and the vision projector on the GPU (`--mmproj-offload`).
 *    Unsloth's automatic settings pick a huge context and keep the projector on
 *    the CPU, which turns every request's first token into a 25-160s wait.
 *
 * The model is resolved through `/api/models/local` rather than passed to
 * `/v1/load` as `unsloth/Qwen3.5-9B-GGUF`: the latter is a Hub repo id and
 * Unsloth responds by downloading a default quant instead of loading the local
 * copy. Local entries are `ref:...` ids or paths, and only those are used.
 */

export interface ModelLoader {
  ensureLoaded(opts?: { signal?: AbortSignal; report?: (message: string) => void; force?: boolean }): Promise<void>;
}

export interface UnslothLoaderOptions {
  /** The provider's OpenAI-compatible base URL, e.g. http://127.0.0.1:8888/v1. */
  baseUrl: string;
  apiKey: string | undefined;
  /** Configured model id, usually unsloth/Qwen3.5-9B-GGUF. */
  model: string;
  /** Context window to load with. Default 8192. */
  maxSeqLength?: number;
  /** Parallel decode slots. Default 2, matching the default local concurrency. */
  parallel?: number;
  /** Extra llama-server arguments. Default ["--mmproj-offload"]. */
  extraArgs?: string[];
  /** Test seam. Production uses global fetch. */
  fetchImpl?: typeof fetch;
}

/** Context window Unsloth Desktop is loaded with unless a loader option overrides it. */
export const DEFAULT_UNSLOTH_MAX_SEQ_LENGTH = 8192;
const DEFAULT_MAX_SEQ_LENGTH = DEFAULT_UNSLOTH_MAX_SEQ_LENGTH;
const DEFAULT_PARALLEL = 2;
const DEFAULT_EXTRA_ARGS = ["--mmproj-offload"];
const LOAD_TIMEOUT_MS = 300_000;

interface RemoteModel {
  id?: unknown;
  display_name?: unknown;
  loaded?: unknown;
  quant?: unknown;
  status?: { value?: unknown };
  context_length?: unknown;
}

interface LocalModelEntry {
  id?: unknown;
  model_id?: unknown;
  display_name?: unknown;
  path?: unknown;
  source?: unknown;
  model_format?: unknown;
  partial?: unknown;
}

/**
 * A Hugging Face style model spec may carry its quantization as a suffix, e.g.
 * `unsloth/Qwen4-35B-A3B-GGUF:UD-IQ3_XXS`. Unsloth lists the model itself under
 * the name without that suffix (`/v1/models` reports the quant separately), so
 * both spellings have to compare equal. A Windows drive letter (colon before
 * the first slash) and a `ref:` id are not quant tags.
 */
function quantTagFor(model: string): string | null {
  const trimmed = model.trim();
  if (!trimmed || trimmed.startsWith("ref:")) return null;
  const lastSlash = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  const lastColon = trimmed.lastIndexOf(":");
  if (lastColon <= lastSlash + 1 || lastColon === trimmed.length - 1) return null;
  // Drive paths (`C:\...`) have their colon at index 1, before any separator
  // after it and before the last slash; nothing else should look like that.
  if (/^[A-Za-z]:[\\/]/.test(trimmed) && lastSlash > 1) return null;
  return trimmed.slice(lastColon + 1);
}

function withoutQuant(value: string): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith("ref:")) return trimmed;
  const lastSlash = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  const lastColon = trimmed.lastIndexOf(":");
  if (lastColon > lastSlash && lastColon > 0) return trimmed.slice(0, lastColon);
  return trimmed;
}

function namesFor(value: string): string[] {
  const trimmed = value.trim();
  if (!trimmed) return [];
  const parts = trimmed.split(/[\\/]+/).filter(Boolean);
  const base = parts.at(-1) ?? trimmed;
  const plain = withoutQuant(trimmed);
  const plainBase = withoutQuant(base);
  return [...new Set([trimmed, base, plain, plainBase].filter(Boolean))];
}

function matchesName(value: unknown, model: string): boolean {
  if (typeof value !== "string" || !value) return false;
  const wanted = new Set(namesFor(model));
  return namesFor(value).some((name) => wanted.has(name));
}

function isLocalRef(value: unknown): value is string {
  if (typeof value !== "string" || !value) return false;
  return value.startsWith("ref:") || /^(?:[A-Za-z]:[\\/]|\\\\|\/)/.test(value);
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  return Boolean(signal?.aborted) || (error instanceof Error && error.name === "AbortError");
}

function errorText(status: number, body: string): string {
  try {
    const parsed = JSON.parse(body) as { error?: { message?: unknown } | string; detail?: unknown };
    const message =
      typeof parsed.error === "string"
        ? parsed.error
        : typeof parsed.error?.message === "string"
          ? parsed.error.message
          : typeof parsed.detail === "string"
            ? parsed.detail
            : "";
    if (message) return `Unsloth Desktop ${status}: ${message}`;
  } catch {
    // Not JSON; fall through to the raw body.
  }
  return `Unsloth Desktop ${status}: ${body.slice(0, 300)}`;
}

export function createUnslothLoader(opts: UnslothLoaderOptions): ModelLoader {
  const doFetch = opts.fetchImpl ?? fetch;
  const apiBase = opts.baseUrl.replace(/\/+$/, "");
  const root = apiBase.endsWith("/v1") ? apiBase.slice(0, -3) : apiBase;
  const maxSeqLength = opts.maxSeqLength ?? DEFAULT_MAX_SEQ_LENGTH;
  const parallel = opts.parallel ?? DEFAULT_PARALLEL;
  const extraArgs = opts.extraArgs ?? DEFAULT_EXTRA_ARGS;
  const display = namesFor(opts.model).at(-1) ?? opts.model;

  let reporter: ((message: string) => void) | undefined;
  let inFlight: Promise<void> | null = null;

  const headers = (): Record<string, string> => {
    const h: Record<string, string> = { Accept: "application/json" };
    if (opts.apiKey) h.Authorization = `Bearer ${opts.apiKey}`;
    return h;
  };

  const withTimeout = (signal?: AbortSignal): AbortSignal => {
    const timeout = AbortSignal.timeout(LOAD_TIMEOUT_MS);
    if (!signal) return timeout;
    return typeof AbortSignal.any === "function" ? AbortSignal.any([signal, timeout]) : timeout;
  };

  async function readModels(signal?: AbortSignal): Promise<RemoteModel[]> {
    const res = await doFetch(`${root}/v1/models`, { headers: headers(), signal });
    if (!res.ok) throw new Error(errorText(res.status, await res.text()));
    const body = (await res.json()) as { data?: unknown };
    return Array.isArray(body.data) ? (body.data as RemoteModel[]) : [];
  }

  /** Checks /v1/models. A model loaded with a different context or quant is treated as not ready. */
  async function checkLoaded(signal?: AbortSignal): Promise<{ loaded: boolean; needsReload: boolean }> {
    const models = await readModels(signal);
    const entry = models.find(
      (m) =>
        (m.loaded === true || m.status?.value === "loaded") &&
        (matchesName(m.id, opts.model) || matchesName(m.display_name, opts.model)),
    );
    if (!entry) return { loaded: false, needsReload: false };
    const context = typeof entry.context_length === "number" ? entry.context_length : undefined;
    const wrongContext = context !== undefined && context !== maxSeqLength;
    const wantedQuant = quantTagFor(opts.model)?.toLowerCase();
    const loadedQuant = typeof entry.quant === "string" ? entry.quant.toLowerCase() : undefined;
    const wrongQuant = Boolean(wantedQuant && loadedQuant && wantedQuant !== loadedQuant);
    return { loaded: true, needsReload: wrongContext || wrongQuant };
  }

  /**
   * Resolves the configured model to an id /v1/load accepts without downloading
   * anything. Prefers the exact local `ref:` entry from /api/models/local.
   */
  async function resolveLoadTarget(signal?: AbortSignal): Promise<string> {
    if (isLocalRef(opts.model)) return opts.model;
    const res = await doFetch(`${root}/api/models/local`, { headers: headers(), signal });
    if (!res.ok) throw new Error(errorText(res.status, await res.text()));
    const body = (await res.json()) as { models?: unknown };
    const entries = Array.isArray(body.models) ? (body.models as LocalModelEntry[]) : [];
    const local = entries.filter((entry) => {
      if (entry.partial === true) return false;
      const format = typeof entry.model_format === "string" ? entry.model_format : "";
      if (format && format !== "gguf") return false;
      return matchesName(entry.model_id, opts.model) || matchesName(entry.id, opts.model) || matchesName(entry.display_name, opts.model);
    });
    const refEntry = local.find((entry) => typeof entry.id === "string" && entry.id.startsWith("ref:"));
    if (refEntry) return refEntry.id as string;
    const pathEntry = local.find((entry) => isLocalRef(entry.id) || isLocalRef(entry.path));
    if (pathEntry) return isLocalRef(pathEntry.id) ? pathEntry.id : (pathEntry.path as string);
    // A model already cached by Hugging Face in Unsloth (e.g. Qwen4-35B-A3B)
    // is listed by its repo id with `partial: false`: it is on disk and safe
    // to load without downloading. Partial entries were excluded above.
    const cachedEntry = local.find((entry) => typeof entry.id === "string" && entry.id.length > 0);
    if (cachedEntry) return cachedEntry.id as string;
    throw new Error(
      `Unsloth Desktop has no local GGUF entry for "${opts.model}". Load it once in Unsloth Desktop, or set UNSLOTH_MODEL to its local path.`,
    );
  }

  async function postLoad(target: string, force: boolean, signal?: AbortSignal): Promise<void> {
    const payload: Record<string, unknown> = {
      model_path: target,
      max_seq_length: maxSeqLength,
      n_parallel: parallel,
    };
    // Keep a `repo:quant` spec on the same quantization the user named, rather
    // than letting Unsloth pick its default for that repo. `ref:` ids already
    // point at one concrete GGUF and take no variant.
    const quantTag = quantTagFor(opts.model);
    if (quantTag && !target.startsWith("ref:") && !isLocalRef(target)) payload.gguf_variant = quantTag;
    if (extraArgs.length) payload.llama_extra_args = extraArgs;
    if (force) payload.force_reload = true;
    const res = await doFetch(`${root}/v1/load`, {
      method: "POST",
      headers: { ...headers(), "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal,
    });
    if (!res.ok) throw new Error(errorText(res.status, await res.text()));
    // The response is a padded JSON object (Unsloth holds it open past 15s to
    // stop proxies timing out); its contents are not needed, only that it
    // answered 200.
    await res.text();
  }

  async function loadNow(force: boolean, signal?: AbortSignal): Promise<void> {
    const target = await resolveLoadTarget(signal);
    reporter?.(`Loading ${display} in Unsloth Desktop...`);
    const started = Date.now();
    try {
      await postLoad(target, force, withTimeout(signal));
    } catch (error) {
      if (isAbortError(error, signal)) throw error;
      throw new Error(`Could not load ${display} in Unsloth Desktop: ${(error as Error).message}`);
    }
    reporter?.(`${display} loaded in ${((Date.now() - started) / 1000).toFixed(1)}s.`);
  }

  return {
    ensureLoaded(ensureOpts = {}): Promise<void> {
      if (ensureOpts.report) reporter = ensureOpts.report;
      if (inFlight) return inFlight;
      const run = (async () => {
        let state: { loaded: boolean; needsReload: boolean };
        try {
          state = await checkLoaded(withTimeout(ensureOpts.signal));
        } catch (error) {
          if (isAbortError(error, ensureOpts.signal)) throw error;
          throw new Error(`Could not check ${display} in Unsloth Desktop: ${(error as Error).message}`);
        }
        if (ensureOpts.force || !state.loaded || state.needsReload) {
          await loadNow(Boolean(ensureOpts.force) || state.loaded, ensureOpts.signal);
        }
      })();
      const tracked = run.finally(() => {
        if (inFlight === tracked) inFlight = null;
      });
      inFlight = tracked;
      return tracked;
    },
  };
}
