import type { ArchiveIndexFile, DayExcursion, HomeIndexFile, HomePlace, PhotoShard } from "@travel-archive/shared";
import { withheldFromSummaries } from "../sensitive.js";
import { HOME_SCHEMA } from "../homeSchema.js";

interface Bucket {
  name: string;
  nameEn: string | null;
  nameZh: string | null;
  lats: number[];
  lons: number[];
  days: Set<string>;
  photoCount: number;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function countryOf(nameEn: string | null): string | null {
  if (!nameEn) return null;
  const comma = nameEn.lastIndexOf(",");
  return comma === -1 ? nameEn : nameEn.slice(comma + 1).trim() || null;
}

/** Derives map totals and place medians without performing any I/O. */
export function deriveHomeIndexData(
  shards: Map<string, PhotoShard>,
  excursions: DayExcursion[] = [],
  builtAt = new Date().toISOString(),
): HomeIndexFile {
  const buckets = new Map<string, Bucket>();
  let photos = 0;
  let placed = 0;

  for (const shard of shards.values()) {
    for (const photo of Object.values(shard.photos)) {
      photos++;
      if (withheldFromSummaries(photo)) continue;
      if (photo.duplicateGroupId && !photo.isDuplicateRepresentative) continue;
      if (!photo.gps || photo.gpsSuspect || !photo.place) continue;

      let bucket = buckets.get(photo.place);
      if (!bucket) {
        bucket = {
          name: photo.place,
          nameEn: photo.placeNames?.en ?? null,
          nameZh: photo.placeNames?.zh ?? null,
          lats: [],
          lons: [],
          days: new Set(),
          photoCount: 0,
        };
        buckets.set(photo.place, bucket);
      }
      bucket.nameEn ??= photo.placeNames?.en ?? null;
      bucket.nameZh ??= photo.placeNames?.zh ?? null;
      bucket.lats.push(photo.gps.lat);
      bucket.lons.push(photo.gps.lon);
      bucket.photoCount++;
      const day = photo.takenAt?.slice(0, 10);
      if (day) bucket.days.add(day);
      placed++;
    }
  }

  const places: HomePlace[] = [...buckets.values()]
    .map((bucket) => ({
      name: bucket.name,
      nameEn: bucket.nameEn,
      nameZh: bucket.nameZh,
      country: countryOf(bucket.nameEn ?? bucket.name),
      lat: Number(median(bucket.lats).toFixed(4)),
      lon: Number(median(bucket.lons).toFixed(4)),
      photoCount: bucket.photoCount,
      days: [...bucket.days].sort(),
    }))
    .sort((a, b) => b.photoCount - a.photoCount);

  const countries = new Set(places.map((place) => place.country).filter(Boolean)).size;
  const days = new Set(places.flatMap((place) => place.days)).size;
  return {
    schemaVersion: HOME_SCHEMA,
    builtAt,
    places,
    totals: { placed, photos, days, countries },
    excursions,
  };
}
