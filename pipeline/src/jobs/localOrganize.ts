import type { DayRecord, DaySegment, OrganizePlan, PhotoRecord, PhotoShard } from "@travel-archive/shared";
import { CARD_BUDGET, SUMMARY_MIN_PHOTOS, applyEdits } from "@travel-archive/shared";
import { analysisTargets } from "../duplicates.js";
import { env } from "../env.js";
import { assertGazetteerReady } from "../geocodeOffline.js";
import { loadLocalIndex, loadLocalShard, saveLocalIndex } from "../localArchiveStore.js";
import { loadLocalTripDefinitions, readLocalTripDefinitions } from "../localTripDefs.js";
import { mayBeAnalyzed } from "../screenshots.js";
import { withheldFromSummaries } from "../sensitive.js";
import { dayKey, sameIds } from "../util.js";
import { findTripFor, type TripDefinition } from "../tripDefs.js";
import { bucketDays } from "./sections.js";
import { buildLocalSearchIndex } from "./localSearchIndex.js";
import { buildLocalHomeIndex } from "./localHomeIndex.js";
import { claimOnce, decideDay, dominantPlace, type DayOutcome, type OrganizeOptions } from "./organize.js";
import type { ProgressFn } from "./analyze.js";
import { getProvider } from "../providers/index.js";
import type { AiProvider, DayStopInput } from "../providers/types.js";
import {
  buildContextPreflight,
  buildDaySummaryInput,
  contextPreflightMessages,
  localContextInfo,
  overflowDayMessage,
  type ContextOverride,
  type LocalContextInfo,
  type PromptCandidate,
} from "./contextPreflight.js";

export interface LocalOrganizeDependencies {
  /** Test seam. Production gets the configured provider only when a rewrite is needed. */
  provider?: Pick<AiProvider, "summarizeDay">;
  assertGazetteerReady?: () => Promise<void>;
  /** Temporary trip range used by the local trip job; not persisted before narrative success. */
  tripRanges?: { startDate: string; endDate: string }[];
  /**
   * Test seam: provider id / context window for the local context preflight.
   * Production reads `env.aiProvider` and `LOCAL_CONTEXT_TOKENS`.
   */
  contextOverride?: ContextOverride;
}

function resolveLocalContext(deps: Pick<LocalOrganizeDependencies, "contextOverride"> = {}): LocalContextInfo | null {
  const override = deps.contextOverride;
  const providerId = override?.providerId ?? env.aiProvider;
  return localContextInfo(providerId, override ? { tokens: override.tokens, known: override.known } : undefined);
}

export interface LocalOrganizeOptions extends OrganizeOptions {
  sourceId: string;
}

export interface LocalOrganizeResult extends Record<string, number> {
  days: number;
  summarized: number;
  reused: number;
  small: number;
  skippedNoAnalyzed: number;
  skippedOutOfScope: number;
  skippedUndated: number;
  withheld: number;
  failed: number;
  trips: number;
  months: number;
}

interface LocalOrganizeContext {
  index: Awaited<ReturnType<typeof loadLocalIndex>>;
  shards: Map<string, PhotoShard>;
  photos: Record<string, PhotoRecord>;
  trips: TripDefinition[];
  priorByDate: Map<string, DayRecord>;
  byDay: Map<string, string[]>;
}

async function localContext(sourceId: string, readOnlyTripDefs = false): Promise<LocalOrganizeContext> {
  const index = await loadLocalIndex(sourceId);
  const trips = readOnlyTripDefs
    ? await readLocalTripDefinitions(sourceId, index)
    : await loadLocalTripDefinitions(sourceId, index);
  const shards = new Map<string, PhotoShard>();
  const photos: Record<string, PhotoRecord> = {};
  for (const summary of index.months) {
    const shard = await loadLocalShard(sourceId, summary.month);
    shards.set(summary.month, shard);
    Object.assign(photos, shard.photos);
  }
  const priorByDate = new Map(index.sections.flatMap((section) => section.days).map((day) => [day.date, day] as const));
  const byDay = new Map<string, string[]>();
  for (const photo of Object.values(photos)) {
    const date = dayKey(photo.takenAt);
    const ids = byDay.get(date) ?? [];
    ids.push(photo.id);
    byDay.set(date, ids);
  }
  return { index, shards, photos, trips, priorByDate, byDay };
}

function decideLocalDays(
  context: LocalOrganizeContext,
  opts: OrganizeOptions,
  temporaryTrips: { startDate: string; endDate: string }[] = [],
) {
  return [...context.byDay.keys()].sort().map((date) => {
    const photoIds = context.byDay.get(date)!;
    const dayPhotos = photoIds.map((id) => context.photos[id]);
    const analyzed = dayPhotos.filter((photo) => photo.analyzedAt && mayBeAnalyzed(photo) && !withheldFromSummaries(photo));
    const place = dominantPlace(dayPhotos);
    const prior = context.priorByDate.get(date);
    const outcome: DayOutcome = decideDay({
      date,
      prior,
      analyzedCount: analyzed.length,
      inTrip:
        findTripFor(date, context.trips) !== null ||
        temporaryTrips.some((trip) => date >= trip.startDate && date <= trip.endDate),
      place,
      note: prior?.note ?? null,
      summarizedIds: analyzed.map((photo) => photo.id),
      opts,
    });
    return { date, photoIds, dayPhotos, analyzed, place, prior, outcome };
  });
}

/** Free preview over local shards; it never authenticates or calls a provider. */
export async function planLocalOrganize(
  opts: LocalOrganizeOptions,
  deps: Pick<LocalOrganizeDependencies, "contextOverride"> = {},
): Promise<OrganizePlan> {
  const context = await localContext(opts.sourceId, true);
  const plan: OrganizePlan = {
    rewrite: 0,
    reuse: 0,
    skippedNoAnalyzed: 0,
    skippedOutOfScope: 0,
    skippedUndated: 0,
    skippedSmall: 0,
    days: [],
    truncated: false,
  };
  // Local providers get the context preflight; cloud providers skip it entirely.
  const contextInfo = resolveLocalContext(deps);
  const contextCandidates: PromptCandidate[] = [];
  for (const { date, dayPhotos, analyzed, place, prior, outcome } of decideLocalDays(context, opts)) {
    if (outcome === "rewrite") {
      plan.rewrite++;
      if (plan.days.length < 300) plan.days.push({ date, analyzed: analyzed.length });
      else plan.truncated = true;
      if (contextInfo) {
        contextCandidates.push({
          date,
          analyzed: analyzed.length,
          input: buildDaySummaryInput({
            date,
            place,
            note: prior?.note ?? null,
            dayPhotos,
            analyzed,
          }),
        });
      }
    } else if (outcome === "reuse") plan.reuse++;
    else if (outcome === "skip-no-analyzed") plan.skippedNoAnalyzed++;
    else if (outcome === "skip-out-of-scope") plan.skippedOutOfScope++;
    else if (outcome === "skip-small") plan.skippedSmall = (plan.skippedSmall ?? 0) + 1;
    else plan.skippedUndated++;
  }
  if (contextInfo) plan.contextPreflight = buildContextPreflight(contextInfo, contextCandidates);
  return plan;
}

export async function runLocalOrganize(
  opts: LocalOrganizeOptions,
  onProgress: ProgressFn,
  signal?: AbortSignal,
  deps: LocalOrganizeDependencies = {},
): Promise<LocalOrganizeResult> {
  onProgress({ phase: "planning", message: "Loading local archive..." });
  await (deps.assertGazetteerReady ?? assertGazetteerReady)();
  const context = await localContext(opts.sourceId);
  const provider = deps.provider ?? getProvider();
  const decisions = decideLocalDays(context, opts, deps.tripRanges);
  const result: LocalOrganizeResult = {
    days: 0,
    summarized: 0,
    reused: 0,
    small: 0,
    skippedNoAnalyzed: 0,
    skippedOutOfScope: 0,
    skippedUndated: 0,
    withheld: 0,
    failed: 0,
    trips: 0,
    months: 0,
  };
  const days: DayRecord[] = [];
  let sinceCheckpoint = 0;
  let consecutiveFailures = 0;
  let checkpointed = false;
  let savedDays = 0;
  let savedResult = { ...result };

  const checkpoint = async (): Promise<void> => {
    sinceCheckpoint = 0;
    const written = new Set(days.map((day) => day.date));
    context.index.sections = bucketDays(
      [...days, ...[...context.priorByDate.values()].filter((day) => !written.has(day.date))],
      context.trips,
      context.index.sections,
    );
    await saveLocalIndex(opts.sourceId, context.index);
    checkpointed = true;
    savedDays = days.length;
    savedResult = { ...result };
    onProgress({ message: `Local checkpoint: ${result.summarized} day(s) summarized.` });
  };

  onProgress({
    phase: "summarizing",
    done: 0,
    total: decisions.length,
    message: "Summarizing local days that changed...",
  });

  // Local-model context preflight before the first call: warn about days whose
  // estimated prompt exceeds the local window, but still send every day and
  // never rewrite an existing summary on account of the warning. Cloud
  // providers skip this entirely.
  const contextInfo = resolveLocalContext(deps);
  let contextPreflight: ReturnType<typeof buildContextPreflight> | undefined;
  if (contextInfo) {
    const candidates: PromptCandidate[] = decisions
      .filter((decision) => decision.outcome === "rewrite")
      .map((decision) => ({
        date: decision.date,
        analyzed: decision.analyzed.length,
        input: buildDaySummaryInput({
          date: decision.date,
          place: decision.place,
          note: decision.prior?.note ?? null,
          dayPhotos: decision.dayPhotos,
          analyzed: decision.analyzed,
        }),
      }));
    contextPreflight = buildContextPreflight(contextInfo, candidates);
    for (const message of contextPreflightMessages(contextPreflight)) onProgress({ message });
  }
  const overflowByDate = new Map((contextPreflight?.overflow ?? []).map((day) => [day.date, day] as const));

  for (const [i, decision] of decisions.entries()) {
    if (signal?.aborted) break;
    const { date, photoIds, dayPhotos, analyzed, place, prior, outcome } = decision;
    const note = prior?.note ?? null;
    const edits = prior?.edits ?? null;
    const withheld = dayPhotos.filter(withheldFromSummaries).length;
    result.withheld += withheld;

    let summary: string | null = null;
    let segments: DaySegment[] = [];
    if (outcome === "reuse" && prior) {
      summary = prior.summary;
      segments = prior.segments ?? [];
      result.reused++;
    } else if (outcome === "skip-small") {
      summary = prior?.summary ?? null;
      segments = prior?.segments ?? [];
      result.small++;
    } else if (outcome === "rewrite") {
      const overflowing = overflowByDate.get(date);
      if (overflowing && contextPreflight) onProgress({ message: overflowDayMessage(contextPreflight, overflowing) });
      const summaryInput = buildDaySummaryInput({
        date,
        place,
        note,
        dayPhotos,
        analyzed,
      });
      const stops = summaryInput.stops;
      try {
        const summarized = await provider.summarizeDay(summaryInput);
        const bySegment = new Map(summarized.segments.map((segment) => [segment.id, segment] as const));
        segments = stops.map((stop: DayStopInput) => {
          const written = bySegment.get(stop.id);
          return {
            id: stop.id,
            kind: stop.kind,
            title: written?.title ?? (stop.kind === "transit" ? "Travelling" : "Unnamed stop"),
            summary: written?.summary ?? null,
            startTime: stop.startTime,
            endTime: stop.endTime,
            photoIds: stop.photos.map((photo) => photo.id),
            highlights: written?.highlights ?? [],
          };
        });
        segments = claimOnce(segments, context.photos);
        summary = summarized.summary;
        result.summarized++;
        consecutiveFailures = 0;
        sinceCheckpoint++;
      } catch (error) {
        result.failed++;
        consecutiveFailures++;
        onProgress({ message: `${date}: local summary failed: ${(error as Error).message}` });
        days.push({
          date,
          place,
          summary: prior?.summary ?? null,
          photoIds,
          segments: prior?.segments ?? [],
          summarizedPhotoIds: prior?.summarizedPhotoIds ?? [],
          note,
          summarizedNote: prior?.summarizedNote ?? null,
          edits,
        });
        if (consecutiveFailures >= 3) break;
        continue;
      }
    } else {
      result.skippedNoAnalyzed += outcome === "skip-no-analyzed" ? 1 : 0;
      result.skippedOutOfScope += outcome === "skip-out-of-scope" ? 1 : 0;
      result.skippedUndated += outcome === "skip-undated" ? 1 : 0;
      days.push({
        date,
        place,
        summary: prior?.summary ?? null,
        photoIds,
        segments: prior?.segments ?? [],
        summarizedPhotoIds: prior?.summarizedPhotoIds ?? [],
        note,
        summarizedNote: prior?.summarizedNote ?? null,
        edits,
      });
      continue;
    }

    const applied = applyEdits(summary, segments, edits);
    days.push({
      date,
      place,
      summary: applied.summary,
      photoIds,
      segments: applied.segments,
      summarizedPhotoIds: outcome === "reuse" || outcome === "rewrite"
        ? analyzed.map((photo) => photo.id)
        : (prior?.summarizedPhotoIds ?? []),
      note,
      summarizedNote: outcome === "rewrite" ? note : (prior?.summarizedNote ?? null),
      edits,
    });

    if (sinceCheckpoint >= 5) await checkpoint();
    if (i % 5 === 4) onProgress({ phase: "summarizing", done: i + 1, total: decisions.length });
  }

  if (signal?.aborted) {
    Object.assign(result, savedResult);
    result.days = savedDays;
    result.trips = context.index.sections.filter((section) => section.kind === "trip").length;
    result.months = context.index.sections.filter((section) => section.kind === "month").length;
    if (checkpointed) {
      await buildLocalSearchIndex(opts.sourceId, onProgress);
      await buildLocalHomeIndex(opts.sourceId, onProgress);
    }
    onProgress({ phase: "cancelled", message: "Cancelled before writing the remaining local days." });
    return result;
  }

  const written = new Set(days.map((day) => day.date));
  context.index.sections = bucketDays(
    [...days, ...[...context.priorByDate.values()].filter((day) => !written.has(day.date))],
    context.trips,
    context.index.sections,
  );
  await saveLocalIndex(opts.sourceId, context.index);
  await buildLocalSearchIndex(opts.sourceId, onProgress);
  await buildLocalHomeIndex(opts.sourceId, onProgress);
  result.days = days.length;
  result.trips = context.index.sections.filter((section) => section.kind === "trip").length;
  result.months = context.index.sections.filter((section) => section.kind === "month").length;
  onProgress({
    phase: "done",
    done: days.length,
    total: decisions.length,
    message: `${result.summarized} local day(s) summarized, ${result.reused} unchanged, ${result.small} too small, across ${result.trips} trip(s) and ${result.months} month bucket(s).`,
  });
  return result;
}
