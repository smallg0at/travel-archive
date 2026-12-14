import type { ArchiveIndexFile, TranslatePlan, TranslationFile } from "@travel-archive/shared";
import { env } from "../env.js";
import {
  loadLocalIndex,
  loadLocalShard,
  loadLocalTranslations,
  localTranslationParts,
  saveLocalTranslations,
} from "../localArchiveStore.js";
import { getProvider } from "../providers/index.js";
import type { AiProvider } from "../providers/types.js";
import { pooled, type ProgressFn } from "./analyze.js";
import {
  captionMonths,
  captionSources,
  dayTextSources,
  batchesOf,
  PREPARE_CONCURRENCY,
  PROMPT_TOKENS_PER_BATCH,
  SAVE_EVERY_BATCHES,
  TOKENS_IN_PER_CHAR,
  TOKENS_OUT_PER_CHAR,
  type Source,
  type TranslateOptions,
  type TranslateResult,
} from "./translate.js";

interface LocalTranslationWork {
  part: string;
  file: TranslationFile;
  missing: Source[];
}

export interface LocalTranslateOptions extends TranslateOptions {
  sourceId: string;
}

function missingOf(sources: Map<string, Source>, file: TranslationFile): Source[] {
  return [...sources.values()].filter((source) => !file.entries[source.key]);
}

function charsOf(sources: Source[]): number {
  return sources.reduce((total, source) => total + source.text.length, 0);
}

function localCaptionMonths(index: ArchiveIndexFile, only: string | null): string[] {
  return captionMonths(index, only);
}

/** Free preview over local text only. It never authenticates or calls a provider. */
export async function planLocalTranslate(opts: LocalTranslateOptions): Promise<TranslatePlan> {
  const index = await loadLocalIndex(opts.sourceId);
  const indexFile = await loadLocalTranslations(opts.sourceId, opts.lang, "index");
  const parts: TranslatePlan["parts"] = [];
  let batches = 0;
  const tally = (part: string, sources: Map<string, Source>, file: TranslationFile) => {
    const missing = missingOf(sources, file);
    batches += batchesOf(missing).length;
    parts.push({ part, strings: sources.size, missing: missing.length, missingChars: charsOf(missing) });
  };

  if (opts.scope !== "captions") tally("index", dayTextSources(index, opts.only), indexFile);
  if (opts.scope !== "day") {
    for (const month of localCaptionMonths(index, opts.only)) {
      const shard = await loadLocalShard(opts.sourceId, month);
      const sources = captionSources(shard);
      if (sources.size === 0) continue;
      tally(month, sources, await loadLocalTranslations(opts.sourceId, opts.lang, month));
    }
  }

  const missingChars = parts.reduce((total, part) => total + part.missingChars, 0);
  return {
    lang: opts.lang,
    scope: opts.scope,
    strings: parts.reduce((total, part) => total + part.strings, 0),
    missing: parts.reduce((total, part) => total + part.missing, 0),
    missingChars,
    estimatedInputTokens: Math.round(missingChars * TOKENS_IN_PER_CHAR + batches * PROMPT_TOKENS_PER_BATCH),
    estimatedOutputTokens: Math.round(missingChars * TOKENS_OUT_PER_CHAR),
    parts,
  };
}

export interface LocalTranslateDependencies {
  /** Test seam; production uses the configured provider only when work exists. */
  provider?: Pick<AiProvider, "translate">;
}

/**
 * Translates local summaries and captions into a local sidecar. Nothing is
 * read from or written to the OneDrive archive.
 */
export async function runLocalTranslate(
  opts: LocalTranslateOptions,
  onProgress: ProgressFn,
  signal?: AbortSignal,
  deps: LocalTranslateDependencies = {},
): Promise<TranslateResult> {
  const result: TranslateResult = { translated: 0, failed: 0, dropped: 0, batches: 0, inputTokens: 0, outputTokens: 0 };
  onProgress({ phase: "planning", message: "Reading local archive text..." });
  const index = await loadLocalIndex(opts.sourceId);
  const indexFile = await loadLocalTranslations(opts.sourceId, opts.lang, "index");
  indexFile.parts ??= [];
  indexFile.owner ??= {};
  indexFile.tripOwner ??= {};

  const work: LocalTranslationWork[] = [];
  if (opts.scope !== "captions") {
    const allText = dayTextSources(index);
    for (const key of Object.keys(indexFile.entries)) {
      if (!allText.has(key)) {
        delete indexFile.entries[key];
        result.dropped++;
      }
    }
    const sources = opts.only ? dayTextSources(index, opts.only) : allText;
    work.push({ part: "index", file: indexFile, missing: missingOf(sources, indexFile) });
  }
  if (opts.scope !== "day") {
    const months = localCaptionMonths(index, opts.only);
    const prepared: (LocalTranslationWork | null)[] = new Array(months.length).fill(null);
    let read = 0;
    await pooled(
      months.map((month, i) => ({ month, i })),
      PREPARE_CONCURRENCY,
      async ({ month, i }) => {
        if (signal?.aborted) return;
        const shard = await loadLocalShard(opts.sourceId, month);
        const sources = captionSources(shard);
        if (sources.size > 0) {
          const file = await loadLocalTranslations(opts.sourceId, opts.lang, month);
          const missing = missingOf(sources, file);
          if (missing.length) prepared[i] = { part: month, file, missing };
        }
        onProgress({
          phase: "planning",
          done: ++read,
          total: months.length,
          message: `Reading local text ${read}/${months.length}`,
        });
      },
    );
    for (const item of prepared) if (item) work.push(item);
  }

  const total = work.reduce((sum, item) => sum + item.missing.length, 0);
  onProgress({
    phase: "translating",
    done: 0,
    total,
    message: total ? `${total} local text(s) to translate.` : "Nothing to translate in the local archive.",
  });
  if (total > 0 && signal?.aborted) {
    onProgress({ phase: "cancelled", done: 0, total, message: "Cancelled before translating local text." });
    return result;
  }
  const provider = total > 0 ? (deps.provider ?? getProvider()) : null;
  let done = 0;

  for (const item of work) {
    if (signal?.aborted) break;
    if (!item.missing.length) continue;
    let saving: Promise<void> = Promise.resolve();
    let sinceSave = 0;
    const checkpoint = () => {
      saving = saving
        .then(() => saveLocalTranslations(opts.sourceId, opts.lang, item.part, item.file))
        .catch((error) => onProgress({ message: `Local checkpoint for ${item.part} failed: ${(error as Error).message}` }));
    };

    await pooled(batchesOf(item.missing), env.analyzeConcurrency, async (batch) => {
      if (signal?.aborted) return;
      const wanted = new Set(batch.map((source) => source.key));
      try {
        const out = await provider!.translate({
          sourceLang: "en",
          targetLang: opts.lang,
          items: batch.map(({ key, text, kind }) => ({ key, text, kind })),
          mixedSource: batch.some((source) => source.kind === "transcript"),
        });
        result.batches++;
        result.inputTokens += out.usage?.promptTokens ?? 0;
        result.outputTokens += (out.usage?.outputTokens ?? 0) + (out.usage?.thoughtsTokens ?? 0);
        for (const translated of out.items) {
          const text = translated.text?.trim();
          if (!text || !wanted.has(translated.key)) continue;
          if (item.file.entries[translated.key]?.via !== "native") {
            item.file.entries[translated.key] = { t: text, via: "mt" };
          }
          wanted.delete(translated.key);
          result.translated++;
        }
      } catch (error) {
        onProgress({ message: `${item.part}: a translation batch failed: ${(error as Error).message.slice(0, 160)}` });
      }
      result.failed += wanted.size;
      done += batch.length;
      onProgress({ phase: "translating", done, total });
      if (++sinceSave >= SAVE_EVERY_BATCHES) {
        sinceSave = 0;
        checkpoint();
      }
    });

    await saving;
    if (item.part !== "index") {
      await saveLocalTranslations(opts.sourceId, opts.lang, item.part, item.file);
      if (!indexFile.parts.includes(item.part)) indexFile.parts.push(item.part);
    }
  }

  const actualParts = await localTranslationParts(opts.sourceId, opts.lang);
  const partsChanged = JSON.stringify(actualParts) !== JSON.stringify([...indexFile.parts].sort());
  indexFile.parts = actualParts;
  if (work.length > 0 || result.dropped > 0 || partsChanged) {
    await saveLocalTranslations(opts.sourceId, opts.lang, "index", indexFile);
  }

  onProgress({
    phase: signal?.aborted ? "cancelled" : "done",
    done,
    total,
    message: `${result.translated} local text(s) translated, ${result.failed} left for next time, ${result.dropped} stale entries dropped.`,
  });
  return result;
}
