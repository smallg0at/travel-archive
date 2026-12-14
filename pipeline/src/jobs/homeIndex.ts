import type { ArchiveIndexFile, PhotoShard } from "@travel-archive/shared";
import { loadAllShards, saveHomeIndex } from "../archiveStore.js";
import { findExcursions } from "./tripGeography.js";
import type { ProgressFn } from "./analyze.js";
import { deriveHomeIndexData } from "./homeIndexData.js";

export { HOME_SCHEMA } from "../homeSchema.js";

export interface HomeIndexResult {
  places: number;
  placed: number;
  countries: number;
  bytes: number;
}

export async function buildHomeIndex(
  token: string,
  index: ArchiveIndexFile,
  onProgress?: ProgressFn,
  shards?: Map<string, PhotoShard>,
): Promise<HomeIndexResult> {
  onProgress?.({ phase: "saving", message: "Building the map index..." });
  const all = shards ?? (await loadAllShards(token, index));
  const file = deriveHomeIndexData(all, findExcursions(index, all));

  const bytes = await saveHomeIndex(token, file);
  onProgress?.({
    message: `Map index: ${file.places.length} place(s) in ${file.totals.countries} countr${file.totals.countries === 1 ? "y" : "ies"}, ${file.totals.placed} photo(s) placed, ${(file.excursions?.length ?? 0)} day(s) out — ${(bytes / 1e3).toFixed(0)}KB.`,
  });
  return { places: file.places.length, placed: file.totals.placed, countries: file.totals.countries, bytes };
}
