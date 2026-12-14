import type { SearchIndexFile } from "@travel-archive/shared";
import { loadLocalIndex, loadLocalSearchIndex, loadLocalShard, saveLocalSearchIndex } from "../localArchiveStore.js";
import { mayBeAnalyzed } from "../screenshots.js";
import { withheldFromSummaries } from "../sensitive.js";
import { SEARCH_SCHEMA } from "../searchSchema.js";
import type { ProgressFn } from "./analyze.js";

const clean = (parts: (string | null | undefined)[]): string =>
  parts
    .filter(Boolean)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

export interface LocalSearchIndexResult {
  photos: number;
  days: number;
  trips: number;
  bytes: number;
}

/**
 * Rebuilds the local-only search index. This module has no Graph or shared
 * archive writer dependency; the resulting bytes stay under `data/local/`.
 */
export async function buildLocalSearchIndex(sourceId: string, onProgress?: ProgressFn): Promise<LocalSearchIndexResult> {
  onProgress?.({ phase: "saving", message: "Building the local search index..." });
  const index = await loadLocalIndex(sourceId);
  const photos: SearchIndexFile["photos"] = [];

  for (const summary of index.months) {
    const shard = await loadLocalShard(sourceId, summary.month);
    for (const photo of Object.values(shard.photos)) {
      if (!mayBeAnalyzed(photo) || withheldFromSummaries(photo)) continue;
      const text = clean([photo.caption, photo.place, photo.placeNames?.en, photo.placeNames?.zh]);
      const tags = clean([...(photo.tags ?? [])]);
      if (!text && !tags) continue;
      // Local IDs have different source prefixes, so keep each complete ID
      // instead of compressing them using the OneDrive drive-id convention.
      photos.push([photo.id, photo.takenAt?.slice(0, 10) ?? "", text, tags]);
    }
  }

  const days: SearchIndexFile["days"] = [];
  const trips: SearchIndexFile["trips"] = [];
  for (const section of index.sections) {
    for (const day of section.days) {
      const segments = (day.segments ?? []).flatMap((segment) => [segment.title, segment.summary]);
      const text = clean([day.summary, day.place, day.note, ...segments]);
      if (text) days.push([day.date, text]);
    }
    if (section.kind === "trip") {
      const dates = section.days.map((day) => day.date).sort();
      trips.push([section.id, section.name, dates[0] ?? "", dates[dates.length - 1] ?? ""]);
    }
  }

  const file: SearchIndexFile = {
    schemaVersion: SEARCH_SCHEMA,
    builtAt: new Date().toISOString(),
    idPrefix: "",
    photos,
    days,
    trips,
  };
  const bytes = await saveLocalSearchIndex(sourceId, file);
  onProgress?.({
    message: `Local search index: ${photos.length} photo(s), ${days.length} day(s), ${trips.length} trip(s).`,
  });
  return { photos: photos.length, days: days.length, trips: trips.length, bytes };
}

/** Whether a local search index has been built yet, without touching OneDrive. */
export async function hasLocalSearchIndex(sourceId: string): Promise<boolean> {
  return (await loadLocalSearchIndex(sourceId)) !== null;
}
