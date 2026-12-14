import type { ArchiveIndexFile, DayRecord, PhotoRecord, TripEdits, TripRecord } from "@travel-archive/shared";
import { CONTENT_LANGUAGES } from "@travel-archive/shared";
import {
  loadLocalIndex,
  loadLocalShard,
  loadLocalTranslations,
  saveLocalIndex,
  saveLocalTranslations,
} from "../localArchiveStore.js";
import { loadLocalTripDefinitions, localTripId, writeLocalTripDefinitions } from "../localTripDefs.js";
import { bucketDays } from "./sections.js";
import { runLocalOrganize, type LocalOrganizeDependencies } from "./localOrganize.js";
import { buildLocalSearchIndex } from "./localSearchIndex.js";
import { buildLocalHomeIndex } from "./localHomeIndex.js";
import { getProvider } from "../providers/index.js";
import type { AiProvider, TripDayInput } from "../providers/types.js";
import type { ProgressFn } from "./analyze.js";
import type { TripDefinition } from "../tripDefs.js";
import { withArchiveLock } from "../lock.js";
import { mayBeAnalyzed } from "../screenshots.js";
import { withheldFromSummaries } from "../sensitive.js";

export interface LocalTripOptions {
  sourceId: string;
  startDate: string;
  endDate: string;
  name: string | null;
  notes: string | null;
  documents: { name: string; text: string }[];
  allowMissingSummaries?: boolean;
}

export interface LocalTripPlan {
  days: number;
  missingSummaries: number;
  daySummaryCalls: number;
  willWriteNarrative: boolean;
  modelCalls: number;
}

export interface LocalTripResult extends Record<string, number> {
  days: number;
  narrativeChars: number;
  places: number;
}

export interface LocalTripDependencies extends LocalOrganizeDependencies {
  provider?: Pick<AiProvider, "summarizeDay" | "summarizeTrip">;
}

function validDate(date: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const parsed = new Date(`${date}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
}

function validateRange(opts: LocalTripOptions): void {
  if (!validDate(opts.startDate) || !validDate(opts.endDate) || opts.endDate < opts.startDate) {
    throw new Error("A local trip needs a start and end date in YYYY-MM-DD order.");
  }
}

function rangeDays(index: ArchiveIndexFile, opts: LocalTripOptions): DayRecord[] {
  return index.sections
    .flatMap((section) => section.days)
    .filter((day) => day.date >= opts.startDate && day.date <= opts.endDate)
    .sort((a, b) => a.date.localeCompare(b.date));
}

async function localDates(
  index: ArchiveIndexFile,
  opts: LocalTripOptions,
): Promise<{ dates: string[]; missingSummaries: number; daySummaryCalls: number; unresolvedMissing: number }> {
  const days = new Map(index.sections.flatMap((section) => section.days).map((day) => [day.date, day] as const));
  const analyzed = new Set<string>();
  const months = index.months.filter(
    (month) => month.month >= opts.startDate.slice(0, 7) && month.month <= opts.endDate.slice(0, 7),
  );
  for (const month of months) {
    const shard = await loadLocalShard(opts.sourceId, month.month);
    for (const photo of Object.values(shard.photos)) {
      const date = photo.takenAt?.slice(0, 10);
      if (date && date >= opts.startDate && date <= opts.endDate && !days.has(date)) {
        days.set(date, {
          date,
          place: null,
          summary: null,
          photoIds: [],
          segments: [],
          summarizedPhotoIds: [],
          note: null,
          summarizedNote: null,
        });
      }
      if (
        date &&
        date >= opts.startDate &&
        date <= opts.endDate &&
        photo.analyzedAt &&
        mayBeAnalyzed(photo) &&
        !withheldFromSummaries(photo)
      ) {
        analyzed.add(date);
      }
    }
  }
  const dates = [...days.keys()].filter((date) => date >= opts.startDate && date <= opts.endDate).sort();
  const missingDates = dates.filter((date) => !days.get(date)?.summary);
  const daySummaryCalls = missingDates.filter((date) => analyzed.has(date)).length;
  return {
    dates,
    missingSummaries: missingDates.length,
    daySummaryCalls,
    unresolvedMissing: missingDates.length - daySummaryCalls,
  };
}

function tripDefinition(opts: LocalTripOptions, defs: TripDefinition[]): TripDefinition {
  const exact = defs.find((trip) => trip.startDate === opts.startDate && trip.endDate === opts.endDate);
  const id = exact?.id ?? localTripId(opts.name, opts.startDate);
  const name = opts.name?.trim() || exact?.name || "Local trip";
  const conflict = defs.find(
    (trip) => trip.id !== id && trip.startDate <= opts.endDate && trip.endDate >= opts.startDate,
  );
  if (conflict) throw new Error(`That overlaps local trip "${conflict.name}" (${conflict.startDate} to ${conflict.endDate}).`);
  return { id, name, startDate: opts.startDate, endDate: opts.endDate };
}

function km(a: [number, number], b: [number, number]): number {
  const [lat1, lon1] = a;
  const [lat2, lon2] = b;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(h));
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function dayGeometry(photos: PhotoRecord[]): { centre: [number, number]; spanKm: number } | null {
  const located = photos
    .filter((photo) => photo.gps && !photo.gpsSuspect && photo.takenAt)
    .sort((a, b) => (a.takenAt ?? "").localeCompare(b.takenAt ?? ""));
  if (!located.length) return null;
  const centre: [number, number] = [median(located.map((photo) => photo.gps!.lat)), median(located.map((photo) => photo.gps!.lon))];
  const first: [number, number] = [located[0].gps!.lat, located[0].gps!.lon];
  const last: [number, number] = [located[located.length - 1].gps!.lat, located[located.length - 1].gps!.lon];
  return { centre, spanKm: km(first, last) };
}

export async function planLocalTrip(opts: LocalTripOptions): Promise<LocalTripPlan> {
  validateRange(opts);
  const index = await loadLocalIndex(opts.sourceId);
  const { dates, missingSummaries, daySummaryCalls, unresolvedMissing } = await localDates(index, opts);
  if (!dates.length) throw new Error(`No local days between ${opts.startDate} and ${opts.endDate}.`);
  const willWriteNarrative = opts.allowMissingSummaries === true || unresolvedMissing * 2 <= dates.length;
  return {
    days: dates.length,
    missingSummaries,
    daySummaryCalls,
    willWriteNarrative,
    modelCalls: daySummaryCalls + (willWriteNarrative ? 1 : 0),
  };
}

/**
 * Writes a local trip narrative, and any missing day summaries, into the local
 * index only. Day summaries and narrative remain in their source partition.
 */
export async function runLocalTrip(
  opts: LocalTripOptions,
  onProgress: ProgressFn,
  signal?: AbortSignal,
  deps: LocalTripDependencies = {},
): Promise<LocalTripResult> {
  validateRange(opts);
  const index = await loadLocalIndex(opts.sourceId);
  const before = await localDates(index, opts);
  if (!before.dates.length) throw new Error(`No local days between ${opts.startDate} and ${opts.endDate}.`);

  const priorDefinitions = await loadLocalTripDefinitions(opts.sourceId, index);
  const def = tripDefinition(opts, priorDefinitions);

  if (before.missingSummaries) {
    onProgress({
      phase: "summarizing",
      message: `Writing ${before.missingSummaries} missing local day summary/summaries before the trip.`,
    });
    const summarizedDates = new Set(
      index.sections.flatMap((section) => section.days).filter((day) => day.summary).map((day) => day.date),
    );
    const missingDates = before.dates.filter((date) => !summarizedDates.has(date));
    await runLocalOrganize(
      { sourceId: opts.sourceId, only: null, days: missingDates, force: false },
      onProgress,
      signal,
      {
        ...deps,
        tripRanges: priorDefinitions.some((trip) => trip.id === def.id)
          ? []
          : [{ startDate: opts.startDate, endDate: opts.endDate }],
      },
    );
  }
  if (signal?.aborted) {
    onProgress({ phase: "cancelled", done: 0, total: 1, message: "Cancelled before writing the local trip narrative." });
    return { days: before.dates.length, narrativeChars: 0, places: 0 };
  }

  const refreshed = await loadLocalIndex(opts.sourceId);
  const days = rangeDays(refreshed, opts);
  const stillMissing = days.filter((day) => !day.summary).length;
  if (stillMissing && stillMissing * 2 > days.length && !opts.allowMissingSummaries) {
    throw new Error(`${stillMissing} of ${days.length} local day summaries are still missing.`);
  }

  const months = [...new Set(days.map((day) => day.date.slice(0, 7)))];
  const photosById: Record<string, PhotoRecord> = {};
  for (const month of months) Object.assign(photosById, (await loadLocalShard(opts.sourceId, month)).photos);

  let previousCentre: [number, number] | null = null;
  const dayInputs: TripDayInput[] = days.map((day) => {
    const dayPhotos = day.photoIds.map((id) => photosById[id]).filter(Boolean);
    const geometry = dayGeometry(dayPhotos);
    const moved = geometry && previousCentre ? km(previousCentre, geometry.centre) : null;
    if (geometry) previousCentre = geometry.centre;
    return {
      date: day.date,
      place: day.place,
      summary: day.summary,
      movedFromPreviousKm: moved,
      spanKm: geometry?.spanKm ?? null,
      isTravel: moved !== null && moved >= 25,
      places: day.segments
        .filter((segment) => segment.title && !/^train|^flight|^drive|^transit/i.test(segment.title))
        .map((segment) => segment.title)
        .slice(0, 12),
      highlights: day.segments.flatMap((segment) => segment.highlights.filter((highlight) => highlight.title)).map((highlight) => highlight.title).slice(0, 12),
    };
  });

  onProgress({ phase: "narrating", done: 0, total: 1, message: `Writing local trip "${def.name}"...` });
  const provider = deps.provider ?? getProvider();
  let narrative: Awaited<ReturnType<AiProvider["summarizeTrip"]>>;
  try {
    narrative = await provider.summarizeTrip({
      name: opts.name,
      startDate: opts.startDate,
      endDate: opts.endDate,
      days: dayInputs,
      notes: opts.notes,
      documents: opts.documents,
    });
  } catch (error) {
    if (!signal?.aborted) throw error;
    onProgress({ phase: "cancelled", done: 0, total: 1, message: "Cancelled before saving the local trip narrative." });
    return { days: days.length, narrativeChars: 0, places: 0 };
  }
  if (signal?.aborted) {
    onProgress({ phase: "cancelled", done: 0, total: 1, message: "Cancelled before saving the local trip narrative." });
    return { days: days.length, narrativeChars: 0, places: 0 };
  }

  const nextDefinitions = [
    ...priorDefinitions.filter((trip) => trip.id !== def.id),
    { ...def, name: narrative.name },
  ].sort((a, b) => a.startDate.localeCompare(b.startDate));
  await writeLocalTripDefinitions(opts.sourceId, nextDefinitions);
  const finalIndex = await loadLocalIndex(opts.sourceId);
  finalIndex.sections = bucketDays(
    finalIndex.sections.flatMap((section) => section.days),
    nextDefinitions,
    finalIndex.sections,
  );
  const section = finalIndex.sections.find((item): item is TripRecord => item.kind === "trip" && item.id === def.id);
  if (!section) throw new Error(`Generated local trip "${def.id}" but no section owns its days.`);
  section.name = narrative.name;
  section.narrative = narrative.narrative;
  section.places = narrative.places;
  section.narrativeGeneratedAt = new Date().toISOString();
  await saveLocalIndex(opts.sourceId, finalIndex);
  await buildLocalSearchIndex(opts.sourceId, onProgress);
  await buildLocalHomeIndex(opts.sourceId, onProgress);
  onProgress({ phase: "done", done: 1, total: 1, message: `Wrote local trip "${narrative.name}".` });
  return { days: days.length, narrativeChars: narrative.narrative.length, places: narrative.places.length };
}

function pruneTripEdits(edits: TripEdits): TripEdits | null {
  const next: TripEdits = {};
  if (edits.narrative) next.narrative = edits.narrative;
  if (edits.name) next.name = edits.name;
  return next.narrative || next.name ? next : null;
}

function validateLocalTripPatch(patch: unknown): asserts patch is { narrative?: string | null; name?: string | null; lang?: string | null } {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new Error("Local trip edit must be an object.");
  const fields = patch as Record<string, unknown>;
  for (const key of ["narrative", "name", "lang"] as const) {
    const value = fields[key];
    if (value !== undefined && value !== null && typeof value !== "string") {
      throw new Error(`${key} must be a string or null.`);
    }
  }
}

export async function editLocalTrip(
  sourceId: string,
  id: string,
  patch: { narrative?: string | null; name?: string | null; lang?: string | null },
): Promise<TripEdits | null> {
  validateLocalTripPatch(patch);
  const lang = patch.lang?.trim() || null;
  if (lang && !(CONTENT_LANGUAGES as readonly string[]).includes(lang)) throw new Error(`No content language "${lang}".`);
  return withArchiveLock("edit local trip", async () => {
    const index = await loadLocalIndex(sourceId);
    const section = index.sections.find((entry): entry is TripRecord => entry.kind === "trip" && entry.id === id);
    if (!section) throw new Error(`There is no local trip "${id}".`);
    if (lang) {
      const file = await loadLocalTranslations(sourceId, lang, "index");
      file.tripOwner ??= {};
      const next = { ...(file.tripOwner[id] ?? {}) };
      if (patch.narrative !== undefined) {
        if (patch.narrative === null) delete next.narrative;
        else next.narrative = patch.narrative;
      }
      if (patch.name !== undefined) {
        if (patch.name === null) delete next.name;
        else next.name = patch.name;
      }
      const edits = pruneTripEdits(next);
      if (edits) file.tripOwner[id] = edits;
      else delete file.tripOwner[id];
      await saveLocalTranslations(sourceId, lang, "index", file);
      return edits;
    }

    const next = { ...(section.edits ?? {}) };
    if (patch.narrative !== undefined) {
      if (patch.narrative === null) delete next.narrative;
      else {
        next.narrative = patch.narrative;
        section.narrative = patch.narrative;
      }
    }
    if (patch.name !== undefined) {
      if (patch.name === null) delete next.name;
      else {
        const name = patch.name.trim();
        if (!name) throw new Error("A local trip needs a name.");
        next.name = name;
        section.name = name;
        const definitions = await loadLocalTripDefinitions(sourceId, index);
        const updated = definitions.map((trip) => (trip.id === id ? { ...trip, name } : trip));
        await writeLocalTripDefinitions(sourceId, updated);
      }
    }
    section.edits = pruneTripEdits(next);
    await saveLocalIndex(sourceId, index);
    await buildLocalSearchIndex(sourceId, () => {});
    return section.edits ?? null;
  });
}

export async function renameLocalTrip(sourceId: string, id: string, name: string): Promise<void> {
  const clean = name.trim();
  if (!clean) throw new Error("A local trip needs a name.");
  await withArchiveLock("rename local trip", async () => {
    const index = await loadLocalIndex(sourceId);
    const section = index.sections.find((entry): entry is TripRecord => entry.kind === "trip" && entry.id === id);
    if (!section) throw new Error(`There is no local trip "${id}".`);
    const definitions = await loadLocalTripDefinitions(sourceId, index);
    if (!definitions.some((trip) => trip.id === id)) throw new Error(`There is no local trip definition "${id}".`);
    section.name = clean;
    section.edits = { ...(section.edits ?? {}), name: clean };
    await writeLocalTripDefinitions(sourceId, definitions.map((trip) => (trip.id === id ? { ...trip, name: clean } : trip)));
    await saveLocalIndex(sourceId, index);
    await buildLocalSearchIndex(sourceId, () => {});
  });
}

export async function defineLocalTrip(
  sourceId: string,
  startDate: string,
  endDate: string,
  name: string,
): Promise<TripDefinition> {
  const clean = name.trim();
  if (!clean) throw new Error("A local trip needs a name.");
  if (!validDate(startDate) || !validDate(endDate) || endDate < startDate) {
    throw new Error("A local trip needs a start and end date in YYYY-MM-DD order.");
  }
  return withArchiveLock("define local trip", async () => {
    const index = await loadLocalIndex(sourceId);
    const available = await localDates(index, {
      sourceId,
      startDate,
      endDate,
      name: clean,
      notes: null,
      documents: [],
    });
    if (!available.dates.length) throw new Error(`No local days between ${startDate} and ${endDate}.`);
    const definitions = await loadLocalTripDefinitions(sourceId, index);
    const conflict = definitions.find((trip) => trip.startDate <= endDate && trip.endDate >= startDate);
    if (conflict) throw new Error(`That overlaps local trip "${conflict.name}" (${conflict.startDate} to ${conflict.endDate}).`);
    const definition: TripDefinition = {
      id: localTripId(clean, startDate),
      name: clean,
      startDate,
      endDate,
    };
    const next = [...definitions, definition].sort((a, b) => a.startDate.localeCompare(b.startDate));
    await writeLocalTripDefinitions(sourceId, next);
    index.sections = bucketDays(index.sections.flatMap((section) => section.days), next, index.sections);
    await saveLocalIndex(sourceId, index);
    await buildLocalSearchIndex(sourceId, () => {});
    await buildLocalHomeIndex(sourceId, () => {});
    return definition;
  });
}

export async function deleteLocalTrip(sourceId: string, id: string): Promise<void> {
  await withArchiveLock("delete local trip", async () => {
    const index = await loadLocalIndex(sourceId);
    const definitions = await loadLocalTripDefinitions(sourceId, index);
    const next = definitions.filter((trip) => trip.id !== id);
    if (next.length === definitions.length) throw new Error(`There is no local trip "${id}".`);
    index.sections = bucketDays(
      index.sections.flatMap((section) => section.days),
      next,
      index.sections,
    );
    await writeLocalTripDefinitions(sourceId, next);
    await saveLocalIndex(sourceId, index);
    for (const lang of CONTENT_LANGUAGES) {
      const translations = await loadLocalTranslations(sourceId, lang, "index");
      if (translations.tripOwner?.[id]) {
        delete translations.tripOwner[id];
        await saveLocalTranslations(sourceId, lang, "index", translations);
      }
    }
    await buildLocalSearchIndex(sourceId, () => {});
    await buildLocalHomeIndex(sourceId, () => {});
  });
}
