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
export async function buildLocalHomeIndex(onProgress?: ProgressFn): Promise<LocalHomeIndexResult> {
  onProgress?.({ phase: "saving", message: "Building the local map index..." });
  const index = await loadLocalIndex();
  const shards = new Map<string, PhotoShard>();
  for (const month of index.months) shards.set(month.month, await loadLocalShard(month.month));

  const file = deriveHomeIndexData(shards, findExcursions(index, shards));
  const bytes = await saveLocalHomeIndex(file);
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
