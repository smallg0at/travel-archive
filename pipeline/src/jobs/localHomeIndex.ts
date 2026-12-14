import type { PhotoShard } from "@travel-archive/shared";
import { loadLocalIndex, loadLocalShard, saveLocalHomeIndex } from "../localArchiveStore.js";
import { findExcursions } from "./tripGeography.js";
import type { ProgressFn } from "./analyze.js";
import { deriveHomeIndexData } from "./homeIndexData.js";

export interface LocalHomeIndexResult {
  places: number;
  placed: number;
  countries: number;
  excursions: number;
  bytes: number;
}

/** Builds `data/local/home.json` from local shards only. */
export async function buildLocalHomeIndex(sourceId: string, onProgress?: ProgressFn): Promise<LocalHomeIndexResult> {
  onProgress?.({ phase: "saving", message: "Building the local map index..." });
  const index = await loadLocalIndex(sourceId);
  const shards = new Map<string, PhotoShard>();
  for (const month of index.months) shards.set(month.month, await loadLocalShard(sourceId, month.month));

  const excursions = findExcursions(index, shards).map((excursion) => ({ ...excursion, sourceId }));
  const file = deriveHomeIndexData(shards, excursions);
  const bytes = await saveLocalHomeIndex(sourceId, file);
  onProgress?.({
    message: `Local map index: ${file.places.length} place(s) in ${file.totals.countries} countr${file.totals.countries === 1 ? "y" : "ies"}, ${file.totals.placed} photo(s) placed, ${(file.excursions?.length ?? 0)} day(s) out.`,
  });
  return {
    places: file.places.length,
    placed: file.totals.placed,
    countries: file.totals.countries,
    excursions: file.excursions?.length ?? 0,
    bytes,
  };
}
