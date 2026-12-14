import { readFile, writeFile } from "node:fs/promises";
import type { ArchiveIndexFile, PhotoRecord, PhotoShard } from "@travel-archive/shared";
import { getAccessToken } from "../auth.js";
import { loadAllShards, loadIndexForReading } from "../archiveStore.js";
import { dataFile } from "../paths.js";
import { loadTripDefinitions, type TripDefinition } from "../tripDefs.js";
import {
  AWAY_KM,
  HOME_WINDOW_DAYS,
  MAX_GAP_DAYS,
  MIN_AWAY_PHOTOS,
  PLACE_KM,
  SAME_NIGHT_KM,
  dayGeography,
  dayNumber,
  head,
  homeFinder,
  km,
  nightsAway,
  tail,
  zhNameOf,
  type Fix,
} from "./tripGeography.js";

export { findExcursions } from "./tripGeography.js";

/**
 * Trips proposed from where the nights were spent, for the owner to accept.
 *
 * Detecting trips from GPS was tried once and dropped (see jobs/trip.ts): it
 * measured each *day's* distance from a fixed home, and no threshold separated
 * a trip from a day out — a real trip's first day sat 105km from home, an
 * ordinary day out at 87km. This measures something else: **where each night
 * was spent**. A day out, however far, ends at home; a trip, however near, has
 * a night somewhere else. The night is the
 * last fixes of one day, and it is confirmed when the next morning starts in
 * the same place.
 *
 * Home is not fixed either. It is the place with nights in the most distinct
 * weeks within a few months either side, so it follows a move and is not
 * outvoted by one long, heavily photographed trip — eighteen nights away are
 * three weeks, and home has nights in a dozen.
 *
 * These are suggestions only. Nothing is written until the owner accepts one,
 * and a range the owner has already defined is never proposed over.
 */

export interface TripSuggestion {
  startDate: string;
  endDate: string;
  nights: number;
  photoCount: number;
  /** Furthest photo from home, in km. */
  farthestKm: number;
  /** Most-photographed places away from home, biggest first, in English and Chinese. */
  places: { en: string; zh: string | null; photos: number }[];
  /** Countries visited other than home's, most photos first. */
  countries: { en: string; zh: string | null }[];
  /** A name to start from, in both languages. The owner is expected to change it. */
  name: { en: string; zh: string };
  /** Where home was measured to be, for the "why" line. */
  home: { en: string | null; zh: string | null };
  /** Nights the next morning did not confirm (a day without photos followed). */
  unconfirmedNights: number;
}

export function suggestTrips(
  index: ArchiveIndexFile,
  shards: Map<string, PhotoShard>,
  defined: TripDefinition[],
  dismissed: Set<string> = new Set(),
): TripSuggestion[] {
  const days = dayGeography(index, shards);

  const homeAt = homeFinder(days.map((d) => ({ day: dayNumber(d.date), at: d.evening })));
  const away = nightsAway(days, homeAt);

  // Chinese names where the gazetteer has none: a Chinese place's endonym is
  // Chinese already (漠河 where the English is Mohe), and a country's name is
  // learnt from any photo that has one.
  const countryZh = new Map<string, string>();
  for (const d of days) {
    for (const p of d.photos) {
      if (p.placeNames?.zh) countryZh.set(tail(p.placeNames.en), tail(p.placeNames.zh));
    }
  }
  const zhOf = zhNameOf;
  /** Home's own name: the named evening nearest it, from the days around. */
  const homeNameAt = (day: number, home: Fix) => {
    let best: PhotoRecord | null = null;
    let bestKm = Infinity;
    for (const d of days) {
      if (Math.abs(dayNumber(d.date) - day) > HOME_WINDOW_DAYS) continue;
      const p = d.photos[d.photos.length - 1];
      if (!p.placeNames) continue;
      const distance = km(p.gps!, home);
      if (distance < bestKm) {
        best = p;
        bestKm = distance;
      }
    }
    return best ? { en: head(best.placeNames!.en), zh: zhOf(best), country: tail(best.placeNames!.en) } : null;
  };

  const suggestions: TripSuggestion[] = [];
  let i = 0;
  while (i < days.length) {
    if (!away[i]) {
      i++;
      continue;
    }
    // A run of nights away, allowing short gaps with no located photo.
    let last = i;
    const wokeAway = (index: number) => {
      const home = homeAt(dayNumber(days[index].date));
      return !home || km(days[index].morning, home) > AWAY_KM;
    };
    while (
      last + 1 < days.length &&
      away[last + 1] &&
      dayNumber(days[last + 1].date) - dayNumber(days[last].date) <= MAX_GAP_DAYS + 1 &&
      // A morning at home ends the trip, whatever the evening does. Over a gap
      // with no photos the evening alone chained two separate outings into one:
      // the Essex coast (24-27 June) ran on through 29 June, which began 3km
      // from home, and swallowed a Milton Keynes overnight after it.
      wokeAway(last + 1)
    ) {
      last++;
    }
    // The day home: the next day with photos, when it is the very next day.
    const next = days[last + 1];
    const endIndex = next && dayNumber(next.date) === dayNumber(days[last].date) + 1 ? last + 1 : last;
    const run = days.slice(i, endIndex + 1);
    const home = homeAt(dayNumber(days[i].date))!;

    const startDate = days[i].date;
    const endDate = days[endIndex].date;
    const nights = dayNumber(days[last].date) - dayNumber(startDate) + 1;
    let unconfirmed = 0;
    for (let k = i; k <= last; k++) {
      const following = days[k + 1];
      if (!following || dayNumber(following.date) !== dayNumber(days[k].date) + 1 || km(days[k].evening, following.morning) > SAME_NIGHT_KM) {
        unconfirmed++;
      }
    }
    i = last + 1;

    const overlapsDefined = defined.some((t) => t.startDate <= endDate && t.endDate >= startDate);
    if (overlapsDefined || dismissed.has(`${startDate}..${endDate}`)) continue;

    const photos = run.flatMap((d) => d.photos);
    const homeName = homeNameAt(dayNumber(startDate), home);
    let farthest = 0;
    let awayPhotos = 0;
    const placeCount = new Map<string, { en: string; zh: string | null; photos: number }>();
    const countryCount = new Map<string, { en: string; zh: string | null; photos: number }>();
    for (const p of photos) {
      const distance = km(p.gps!, home);
      farthest = Math.max(farthest, distance);
      if (distance <= PLACE_KM) continue;
      awayPhotos++;
      const names = p.placeNames;
      if (!names) continue;
      const place = placeCount.get(names.en) ?? { en: head(names.en), zh: zhOf(p), photos: 0 };
      place.photos++;
      placeCount.set(names.en, place);
      const country = tail(names.en);
      const c = countryCount.get(country) ?? { en: country, zh: countryZh.get(country) ?? null, photos: 0 };
      c.photos++;
      countryCount.set(country, c);
    }
    const places = [...placeCount.values()].sort((a, b) => b.photos - a.photos);
    // Home's country is where the trip started from, not somewhere it went.
    const countries = [...countryCount.values()]
      .filter((c) => c.en !== homeName?.country)
      .sort((a, b) => b.photos - a.photos);
    if (!places.length || awayPhotos < MIN_AWAY_PHOTOS) continue;

    suggestions.push({
      startDate,
      endDate,
      nights,
      photoCount: photos.length,
      farthestKm: Math.round(farthest),
      places: places.slice(0, 8),
      countries: countries.map(({ en, zh }) => ({ en, zh })),
      name: nameFor(places, countries),
      home: { en: homeName?.en ?? null, zh: homeName?.zh ?? null },
      unconfirmedNights: unconfirmed,
    });
  }
  return suggestions.reverse();
}

/**
 * A first name for the trip: its countries when it crossed borders, its main
 * places when it did not — "Country A, Country B & Country C"; "City & City".
 * Deliberately plain — a model could do better, but a name is the one field the
 * owner changes anyway, and this costs nothing.
 */
function nameFor(
  places: { en: string; zh: string | null; photos: number }[],
  countries: { en: string; zh: string | null; photos: number }[],
): { en: string; zh: string } {
  const list = (items: string[], and: string, comma: string) =>
    items.length <= 1 ? (items[0] ?? "") : `${items.slice(0, -1).join(comma)}${and}${items[items.length - 1]}`;
  // A country only counts as a destination when a fair share was spent there,
  // not when a train crossed a corner of it.
  const total = countries.reduce((n, c) => n + c.photos, 0);
  const visited = countries.filter((c) => c.photos >= Math.max(10, total * 0.08)).slice(0, 3);
  const picked = visited.length >= 2 ? visited : places.filter((p) => p.photos >= places[0].photos * 0.25).slice(0, 2);
  return {
    en: list(picked.map((p) => p.en), " & ", ", "),
    zh: list(picked.map((p) => p.zh ?? p.en), "和", "、"),
  };
}

/**
 * Ranges the owner said were not trips, as "start..end". Kept beside
 * trips.json, with the rest of the owner's data, so a dismissed suggestion
 * stays dismissed. A range whose detection later shifts by a day comes back —
 * rare, and better than hiding a trip that was never looked at.
 */
const DISMISSED_FILE = dataFile("trip-suggestions-dismissed.json");

async function loadDismissed(): Promise<string[]> {
  try {
    return JSON.parse(await readFile(DISMISSED_FILE, "utf-8")) as string[];
  } catch {
    return [];
  }
}

export async function dismissTripSuggestion(startDate: string, endDate: string): Promise<void> {
  const dismissed = await loadDismissed();
  const key = `${startDate}..${endDate}`;
  if (!dismissed.includes(key)) dismissed.push(key);
  await writeFile(DISMISSED_FILE, `${JSON.stringify(dismissed.sort(), null, 2)}
`, "utf-8");
}

/**
 * The suggestions, from the local mirror: read-only, nothing spent. Reading
 * every shard is ~38MB of JSON; the detection itself takes ~140ms.
 */
export async function listTripSuggestions(): Promise<TripSuggestion[]> {
  const token = await getAccessToken();
  const index = await loadIndexForReading(token);
  const shards = await loadAllShards(token, index);
  return suggestTrips(index, shards, await loadTripDefinitions(), new Set(await loadDismissed()));
}
