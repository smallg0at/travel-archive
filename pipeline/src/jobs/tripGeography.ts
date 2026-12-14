import type { ArchiveIndexFile, DayExcursion, PhotoRecord, PhotoShard } from "@travel-archive/shared";

/** A night further than this from home was spent away; nearer than this is a day out. */
export const AWAY_KM = 40;
/** Days without a located photo that a trip may span, between two nights away. */
export const MAX_GAP_DAYS = 3;
/** Nights either side of a date that decide where home was then. */
export const HOME_WINDOW_DAYS = 120;
/** A photo this far from home belongs to a trip's places rather than its edges. */
export const PLACE_KM = AWAY_KM;
/** The morning must start this near the evening before for the night to be sure. */
export const SAME_NIGHT_KM = 50;
/** Photos away from home a suggestion needs. */
export const MIN_AWAY_PHOTOS = 10;

const CJK = /[一-鿿]/;

export interface Fix {
  lat: number;
  lon: number;
}

export interface DayGeo {
  date: string;
  morning: Fix;
  evening: Fix;
  photos: PhotoRecord[];
}

export function km(a: Fix, b: Fix): number {
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLon = ((b.lon - a.lon) * Math.PI) / 180;
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos((a.lat * Math.PI) / 180) * Math.cos((b.lat * Math.PI) / 180) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(h));
}

export function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function middle(fixes: PhotoRecord[]): Fix {
  return { lat: median(fixes.map((photo) => photo.gps!.lat)), lon: median(fixes.map((photo) => photo.gps!.lon)) };
}

export const dayNumber = (date: string) => Math.round(Date.parse(`${date}T00:00:00Z`) / 86_400_000);

export const head = (name: string) => name.split(",")[0].trim();
export const tail = (name: string) => {
  const comma = name.lastIndexOf(",");
  return comma === -1 ? name.trim() : name.slice(comma + 1).trim();
};

/** Finds each week's likely home from the nights around it. */
export function homeFinder(nights: { day: number; at: Fix }[]): (day: number) => Fix | null {
  const CELL = 0.2;
  const cellOf = (fix: Fix) => [Math.floor(fix.lat / CELL), Math.floor((fix.lon * Math.cos((fix.lat * Math.PI) / 180)) / CELL)];
  const cells = nights.map((night) => ({ ...night, cell: cellOf(night.at) }));
  const cache = new Map<number, Fix | null>();
  return (day: number) => {
    const week = Math.floor(day / 7);
    if (cache.has(week)) return cache.get(week)!;
    const near = cells.filter((night) => Math.abs(night.day - day) <= HOME_WINDOW_DAYS);
    const weeks = new Map<string, Set<number>>();
    for (const night of near) {
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const key = `${night.cell[0] + dy},${night.cell[1] + dx}`;
          let set = weeks.get(key);
          if (!set) weeks.set(key, (set = new Set()));
          set.add(Math.floor(night.day / 7));
        }
      }
    }
    let best: string | null = null;
    let bestWeeks = 0;
    for (const [key, set] of weeks) {
      if (set.size > bestWeeks) {
        best = key;
        bestWeeks = set.size;
      }
    }
    let home: Fix | null = null;
    if (best && bestWeeks >= 2) {
      const [cy, cx] = best.split(",").map(Number);
      const members = near.filter((night) => Math.abs(night.cell[0] - cy) <= 1 && Math.abs(night.cell[1] - cx) <= 1);
      home = { lat: median(members.map((member) => member.at.lat)), lon: median(members.map((member) => member.at.lon)) };
    }
    cache.set(week, home);
    return home;
  };
}

/** One chronological row per date with located photographs. */
export function dayGeography(index: ArchiveIndexFile, shards: Map<string, PhotoShard>): DayGeo[] {
  const days: DayGeo[] = [];
  for (const day of index.sections.flatMap((section) => section.days).sort((a, b) => a.date.localeCompare(b.date))) {
    const shard = shards.get(day.date.slice(0, 7));
    if (!shard) continue;
    const located = day.photoIds
      .map((id) => shard.photos[id])
      .filter((photo): photo is PhotoRecord => Boolean(photo?.gps && !photo.gpsSuspect && photo.takenAt))
      .sort((a, b) => a.takenAt!.localeCompare(b.takenAt!));
    if (!located.length) continue;
    days.push({
      date: day.date,
      morning: middle(located.slice(0, 3)),
      evening: middle(located.slice(-3)),
      photos: located,
    });
  }
  return days;
}

export function nightsAway(days: DayGeo[], homeAt: (day: number) => Fix | null): boolean[] {
  return days.map((day, i) => {
    const home = homeAt(dayNumber(day.date));
    if (!home || km(day.evening, home) <= AWAY_KM) return false;
    const next = days[i + 1];
    const nextMorning = next && dayNumber(next.date) === dayNumber(day.date) + 1 ? next.morning : null;
    if (nextMorning && km(nextMorning, home) <= AWAY_KM) return false;
    return true;
  });
}

export function zhNameOf(photo: PhotoRecord): string | null {
  if (photo.placeNames?.zh) return head(photo.placeNames.zh);
  return photo.place && CJK.test(photo.place) ? head(photo.place) : null;
}

/** Days spent away from home and returned the same night. */
export function findExcursions(index: ArchiveIndexFile, shards: Map<string, PhotoShard>): DayExcursion[] {
  const days = dayGeography(index, shards);
  const homeAt = homeFinder(days.map((day) => ({ day: dayNumber(day.date), at: day.evening })));
  const away = nightsAway(days, homeAt);
  const inTrip = new Set(index.sections.filter((section) => section.kind === "trip").flatMap((section) => section.days.map((day) => day.date)));

  const excursions: DayExcursion[] = [];
  for (const [i, day] of days.entries()) {
    if (inTrip.has(day.date)) continue;
    const home = homeAt(dayNumber(day.date));
    if (!home) continue;
    const previous = days[i - 1];
    const sleptHome =
      previous && dayNumber(previous.date) === dayNumber(day.date) - 1
        ? !away[i - 1]
        : km(day.morning, home) <= AWAY_KM;
    if (away[i] || !sleptHome) continue;

    let farthest = 0;
    let awayPhotos = 0;
    const places = new Map<string, { name: string; en: string | null; zh: string | null; photos: number }>();
    for (const photo of day.photos) {
      const distance = km(photo.gps!, home);
      if (distance > farthest) farthest = distance;
      if (distance <= AWAY_KM) continue;
      awayPhotos++;
      if (!photo.place) continue;
      const place = places.get(photo.place) ?? {
        name: head(photo.place),
        en: photo.placeNames ? head(photo.placeNames.en) : null,
        zh: zhNameOf(photo),
        photos: 0,
      };
      place.photos++;
      places.set(photo.place, place);
    }
    if (awayPhotos < MIN_AWAY_PHOTOS) continue;
    const [best] = [...places.values()].sort((a, b) => b.photos - a.photos);
    if (!best) continue;
    excursions.push({
      date: day.date,
      name: best.name,
      nameEn: best.en,
      nameZh: best.zh,
      awayKm: Math.round(farthest),
      photoCount: awayPhotos,
    });
  }
  return excursions;
}
