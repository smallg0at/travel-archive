import type {
  ArchiveIndexFile,
  DayRecord,
  DaySourceGroup,
  HomeIndexFile,
  HomePlace,
  MonthSummary,
  PhotoRecord,
  PhotoShard,
  SearchIndexFile,
  TripRecord,
} from "@travel-archive/shared";
import { SCHEMA_VERSION } from "@travel-archive/shared";
import { SEARCH_SCHEMA } from "../searchSchema.js";

function prefixedLocalSectionId(sourceId: string, id: string): string {
  const prefix = `local:${sourceId}:`;
  return id.startsWith(prefix) ? id : `${prefix}${id}`;
}

function sourceGroup(
  kind: DaySourceGroup["kind"],
  section: TripRecord,
  day: DayRecord,
  sourceId?: string,
): DaySourceGroup {
  const group = {
    sectionId: kind === "local" ? prefixedLocalSectionId(sourceId!, section.id) : section.id,
    sectionKind: section.kind,
    sectionName: section.name,
    place: day.place,
    summary: day.summary,
    note: day.note ?? null,
    summarizedNote: day.summarizedNote ?? null,
    edits: day.edits ?? null,
    segments: day.segments,
    photoIds: day.photoIds,
    summarizedPhotoIds: day.summarizedPhotoIds,
  };
  return kind === "local" ? { ...group, kind, sourceId: sourceId! } : { ...group, kind };
}

function addIndexGroups(
  groups: Map<string, DaySourceGroup[]>,
  index: ArchiveIndexFile | null,
  kind: DaySourceGroup["kind"],
  sourceId?: string,
): void {
  if (!index) return;
  for (const section of index.sections) {
    for (const day of section.days) {
      const bySource = groups.get(day.date) ?? [];
      bySource.push(sourceGroup(kind, section, day, sourceId));
      groups.set(day.date, bySource);
    }
  }
}

function compositeDay(date: string, groups: DaySourceGroup[]): DayRecord {
  const primary = groups.find((group) => group.kind === "onedrive") ?? groups[0];
  return {
    date,
    place: primary.place,
    summary: primary.summary,
    photoIds: [...new Set(groups.flatMap((group) => group.photoIds))],
    note: primary.note ?? null,
    summarizedNote: primary.summarizedNote ?? null,
    edits: primary.edits ?? null,
    segments: groups.flatMap((group) => group.segments),
    summarizedPhotoIds: [...new Set(groups.flatMap((group) => group.summarizedPhotoIds))],
    sourceGroups: groups,
  };
}

function dayForSection(
  day: DayRecord,
  composite: DayRecord | undefined,
  kind: DaySourceGroup["kind"],
  sectionId: string,
  sourceId?: string,
): DayRecord {
  if (!composite?.sourceGroups) return day;
  const group = composite.sourceGroups.find(
    (candidate) =>
      candidate.kind === kind &&
      candidate.sectionId === sectionId &&
      (kind !== "local" || (candidate.kind === "local" && candidate.sourceId === sourceId)),
  );
  if (!group) return composite;
  return {
    ...composite,
    place: group.place,
    summary: group.summary,
    note: group.note ?? null,
    summarizedNote: group.summarizedNote ?? null,
    edits: group.edits ?? null,
    segments: group.segments,
    photoIds: group.photoIds,
    summarizedPhotoIds: group.summarizedPhotoIds,
  };
}

function mergeMonthSummaries(
  ...sources: (MonthSummary[] | undefined)[]
): MonthSummary[] {
  const result = new Map<string, MonthSummary>();
  for (const months of sources) {
    for (const month of months ?? []) {
      const prior = result.get(month.month);
      if (!prior) {
        result.set(month.month, { ...month });
        continue;
      }
      result.set(month.month, {
        ...prior,
        photoCount: prior.photoCount + month.photoCount,
        representativeCount: prior.representativeCount + month.representativeCount,
        analyzedCount: prior.analyzedCount + month.analyzedCount,
        coverPhotoId: prior.coverPhotoId ?? month.coverPhotoId,
      });
    }
  }
  return [...result.values()].sort((a, b) => a.month.localeCompare(b.month));
}

/**
 * Builds an in-memory owner view. The returned index is never saved; each
 * source's day text, edits and trip membership remain in its own stored index.
 */
export interface LocalArchiveIndexSource {
  sourceId: string;
  index: ArchiveIndexFile;
}

export function composeArchiveIndex(
  onedrive: ArchiveIndexFile | null,
  localSources: LocalArchiveIndexSource[],
): ArchiveIndexFile {
  const allGroups = new Map<string, DaySourceGroup[]>();
  addIndexGroups(allGroups, onedrive, "onedrive");
  for (const source of localSources) addIndexGroups(allGroups, source.index, "local", source.sourceId);
  const days = new Map([...allGroups].map(([date, groups]) => [date, compositeDay(date, groups)]));
  const ownedMonthDates = new Set(onedrive?.sections.flatMap((section) => section.days.map((day) => day.date)) ?? []);

  const sections: TripRecord[] = (onedrive?.sections ?? []).map((section) => ({
    ...section,
    days: section.days.map((day) => dayForSection(day, days.get(day.date), "onedrive", section.id)),
  }));
  for (const source of localSources) {
    for (const section of source.index.sections) {
      // Calendar dates belong to one month row. Cloud wins, then local sources
      // follow registry order. Every date still carries all source groups.
      const visibleDays =
        section.kind === "month" ? section.days.filter((day) => !ownedMonthDates.has(day.date)) : section.days;
      if (!visibleDays.length) continue;
      if (section.kind === "month") for (const day of visibleDays) ownedMonthDates.add(day.date);
      const sectionId = prefixedLocalSectionId(source.sourceId, section.id);
      sections.push({
        ...section,
        id: sectionId,
        startDate: visibleDays[0].date,
        endDate: visibleDays[visibleDays.length - 1].date,
        days: visibleDays.map((day) => dayForSection(day, days.get(day.date), "local", sectionId, source.sourceId)),
      });
    }
  }

  return {
    schemaVersion: Math.max(
      onedrive?.schemaVersion ?? 0,
      ...localSources.map((source) => source.index.schemaVersion),
      onedrive || localSources.length ? 0 : SCHEMA_VERSION,
    ),
    generatedAt: new Date().toISOString(),
    months: mergeMonthSummaries(onedrive?.months, ...localSources.map((source) => source.index.months)),
    sections: sections.sort((a, b) => a.startDate.localeCompare(b.startDate)),
    ...(onedrive?.languages ? { languages: onedrive.languages } : {}),
  };
}

/** Merges a cloud and local month without changing either stored shard. */
export function composePhotoShard(
  month: string,
  onedrive: PhotoShard | null,
  localSources: { sourceId: string; shard: PhotoShard }[],
): PhotoShard | null {
  if (!onedrive && !localSources.length) return null;
  const photos: Record<string, PhotoRecord> = {};
  for (const photo of Object.values(onedrive?.photos ?? {})) {
    if (photo.source?.kind === "local") throw new Error(`A local record was found in the OneDrive shard for ${month}.`);
    photos[photo.id] = photo;
  }
  for (const { sourceId, shard } of localSources) {
    for (const photo of Object.values(shard.photos)) {
      if (photos[photo.id]) throw new Error(`Photo ID collision while composing ${month}.`);
      if (photo.source?.kind !== "local" || photo.source.sourceId !== sourceId) {
        throw new Error(`A record in the local shard for ${month} does not belong to ${sourceId}.`);
      }
      photos[photo.id] = photo;
    }
  }
  return {
    month,
    generatedAt: new Date().toISOString(),
    photos,
  };
}

function fullPhotoId(id: string, idPrefix: string): string {
  return idPrefix && !id.startsWith(idPrefix) ? `${idPrefix}${id}` : id;
}

/** Combines search text in memory; the merged file is never written to disk. */
export function composeSearchIndex(
  onedrive: SearchIndexFile | null,
  localSources: { sourceId: string; index: SearchIndexFile }[],
): SearchIndexFile | null {
  if (!onedrive && !localSources.length) return null;
  const photoRows = new Map<string, [string, string, string, string]>();
  const dayText = new Map<string, string[]>();
  const tripRows = new Map<string, [string, string, string, string]>();

  const addSearchIndex = (index: SearchIndexFile, kind: DaySourceGroup["kind"], sourceId?: string) => {
    for (const [id, date, text, tags] of index.photos) {
      const fullId = fullPhotoId(id, index.idPrefix);
      if (photoRows.has(fullId)) throw new Error("Photo ID collision in composite search.");
      photoRows.set(fullId, [fullId, date, text, tags]);
    }
    for (const [date, text] of index.days) {
      const values = dayText.get(date) ?? [];
      if (!values.includes(text)) values.push(text);
      dayText.set(date, values);
    }
    for (const [id, name, start, end] of index.trips) {
      const fullId = kind === "local" ? prefixedLocalSectionId(sourceId!, id) : id;
      if (tripRows.has(fullId)) throw new Error("Trip ID collision in composite search.");
      tripRows.set(fullId, [fullId, name, start, end]);
    }
  };

  if (onedrive) addSearchIndex(onedrive, "onedrive");
  for (const source of localSources) addSearchIndex(source.index, "local", source.sourceId);
  return {
    schemaVersion: SEARCH_SCHEMA,
    builtAt: new Date().toISOString(),
    idPrefix: "",
    photos: [...photoRows.values()],
    days: [...dayText.entries()].map(([date, values]) => [date, values.join(" ")]),
    trips: [...tripRows.values()],
  };
}

/** Combines map summaries in memory; per-source home files remain untouched. */
export function composeHomeIndex(
  onedrive: HomeIndexFile | null,
  localSources: { sourceId: string; index: HomeIndexFile | null }[],
): HomeIndexFile | null {
  const available = [
    ...(onedrive ? [{ index: onedrive, sourceId: null }] : []),
    ...localSources.filter((source): source is { sourceId: string; index: HomeIndexFile } => source.index !== null),
  ];
  if (!available.length) return null;

  const placesByName = new Map<
    string,
    {
      place: Omit<HomePlace, "lat" | "lon" | "photoCount" | "days">;
      weightedLat: number;
      weightedLon: number;
      photoCount: number;
      days: Set<string>;
    }
  >();
  for (const { index } of available) {
    for (const place of index.places) {
      const current = placesByName.get(place.name);
      if (!current) {
        placesByName.set(place.name, {
          place: {
            name: place.name,
            nameEn: place.nameEn,
            nameZh: place.nameZh,
            country: place.country,
          },
          weightedLat: place.lat * place.photoCount,
          weightedLon: place.lon * place.photoCount,
          photoCount: place.photoCount,
          days: new Set(place.days),
        });
        continue;
      }
      current.place.nameEn ??= place.nameEn;
      current.place.nameZh ??= place.nameZh;
      current.weightedLat += place.lat * place.photoCount;
      current.weightedLon += place.lon * place.photoCount;
      current.photoCount += place.photoCount;
      for (const day of place.days) current.days.add(day);
    }
  }
  const places: HomePlace[] = [...placesByName.values()]
    .map(({ place, weightedLat, weightedLon, photoCount, days }) => ({
      ...place,
      lat: photoCount ? Number((weightedLat / photoCount).toFixed(4)) : 0,
      lon: photoCount ? Number((weightedLon / photoCount).toFixed(4)) : 0,
      photoCount,
      days: [...days].sort(),
    }))
    .sort((a, b) => b.photoCount - a.photoCount);
  const countries = new Set(places.map((place) => place.country).filter(Boolean)).size;
  const days = new Set(places.flatMap((place) => place.days)).size;
  const excursions = available.flatMap(({ index, sourceId }) =>
    (index.excursions ?? []).map((excursion) => sourceId ? { ...excursion, sourceId } : excursion),
  );
  return {
    schemaVersion: Math.max(...available.map(({ index }) => index.schemaVersion)),
    builtAt: new Date().toISOString(),
    places,
    totals: {
      placed: available.reduce((sum, { index }) => sum + index.totals.placed, 0),
      photos: available.reduce((sum, { index }) => sum + index.totals.photos, 0),
      days,
      countries,
    },
    excursions,
  };
}
