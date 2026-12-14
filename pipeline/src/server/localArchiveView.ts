import type {
  ArchiveIndexFile,
  DayRecord,
  DaySourceGroup,
  MonthSummary,
  PhotoRecord,
  PhotoShard,
  SearchIndexFile,
  TripRecord,
} from "@travel-archive/shared";
import { SCHEMA_VERSION } from "@travel-archive/shared";
import { SEARCH_SCHEMA } from "../searchSchema.js";

const LOCAL_SECTION_PREFIX = "local:";

function prefixedLocalSectionId(id: string): string {
  return id.startsWith(LOCAL_SECTION_PREFIX) ? id : `${LOCAL_SECTION_PREFIX}${id}`;
}

function sourceGroup(
  kind: DaySourceGroup["kind"],
  section: TripRecord,
  day: DayRecord,
): DaySourceGroup {
  return {
    kind,
    sectionId: kind === "local" ? prefixedLocalSectionId(section.id) : section.id,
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
}

function addIndexGroups(
  groups: Map<string, DaySourceGroup[]>,
  index: ArchiveIndexFile | null,
  kind: DaySourceGroup["kind"],
): void {
  if (!index) return;
  for (const section of index.sections) {
    for (const day of section.days) {
      const bySource = groups.get(day.date) ?? [];
      bySource.push(sourceGroup(kind, section, day));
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
): DayRecord {
  if (!composite?.sourceGroups) return day;
  const group = composite.sourceGroups.find((candidate) => candidate.kind === kind && candidate.sectionId === sectionId);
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
  onedrive: MonthSummary[] | undefined,
  local: MonthSummary[] | undefined,
): MonthSummary[] {
  const result = new Map<string, MonthSummary>();
  for (const month of onedrive ?? []) result.set(month.month, { ...month });
  for (const month of local ?? []) {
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
  return [...result.values()].sort((a, b) => a.month.localeCompare(b.month));
}

/**
 * Builds an in-memory owner view. The returned index is never saved; each
 * source's day text, edits and trip membership remain in its own stored index.
 */
export function composeArchiveIndex(
  onedrive: ArchiveIndexFile | null,
  local: ArchiveIndexFile | null,
): ArchiveIndexFile {
  const allGroups = new Map<string, DaySourceGroup[]>();
  addIndexGroups(allGroups, onedrive, "onedrive");
  addIndexGroups(allGroups, local, "local");
  const days = new Map([...allGroups].map(([date, groups]) => [date, compositeDay(date, groups)]));
  const onedriveDates = new Set(onedrive?.sections.flatMap((section) => section.days.map((day) => day.date)) ?? []);

  const sections: TripRecord[] = (onedrive?.sections ?? []).map((section) => ({
    ...section,
    days: section.days.map((day) => dayForSection(day, days.get(day.date), "onedrive", section.id)),
  }));
  for (const section of local?.sections ?? []) {
    // Keep a single owner of ordinary calendar days. A local trip remains a
    // separate source-owned section, but month-bucket dates already reachable
    // in the OneDrive section ride with that date's source groups instead of
    // appearing as a duplicate month row.
    const visibleDays =
      section.kind === "month" ? section.days.filter((day) => !onedriveDates.has(day.date)) : section.days;
    if (!visibleDays.length) continue;
    const sectionId = prefixedLocalSectionId(section.id);
    sections.push({
      ...section,
      id: sectionId,
      startDate: visibleDays[0].date,
      endDate: visibleDays[visibleDays.length - 1].date,
      days: visibleDays.map((day) => dayForSection(day, days.get(day.date), "local", sectionId)),
    });
  }

  return {
    schemaVersion: Math.max(
      onedrive?.schemaVersion ?? 0,
      local?.schemaVersion ?? 0,
      onedrive || local ? 0 : SCHEMA_VERSION,
    ),
    generatedAt: new Date().toISOString(),
    months: mergeMonthSummaries(onedrive?.months, local?.months),
    sections: sections.sort((a, b) => a.startDate.localeCompare(b.startDate)),
    ...(onedrive?.languages ? { languages: onedrive.languages } : {}),
  };
}

/** Merges a cloud and local month without changing either stored shard. */
export function composePhotoShard(
  month: string,
  onedrive: PhotoShard | null,
  local: PhotoShard | null,
): PhotoShard | null {
  if (!onedrive && !local) return null;
  const photos: Record<string, PhotoRecord> = {};
  for (const photo of Object.values(onedrive?.photos ?? {})) {
    if (photo.source?.kind === "local") throw new Error(`A local record was found in the OneDrive shard for ${month}.`);
    photos[photo.id] = photo;
  }
  for (const photo of Object.values(local?.photos ?? {})) {
    if (photos[photo.id]) throw new Error(`Photo ID collision while composing ${month}.`);
    if (photo.source?.kind !== "local") throw new Error(`A record in the local shard for ${month} has no local source.`);
    photos[photo.id] = photo;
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
  local: SearchIndexFile | null,
): SearchIndexFile | null {
  if (!onedrive && !local) return null;
  const photoRows = new Map<string, [string, string, string, string]>();
  const dayText = new Map<string, string[]>();
  const tripRows = new Map<string, [string, string, string, string]>();

  const addSearchIndex = (index: SearchIndexFile, kind: DaySourceGroup["kind"]) => {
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
      const fullId = kind === "local" ? prefixedLocalSectionId(id) : id;
      if (tripRows.has(fullId)) throw new Error("Trip ID collision in composite search.");
      tripRows.set(fullId, [fullId, name, start, end]);
    }
  };

  if (onedrive) addSearchIndex(onedrive, "onedrive");
  if (local) addSearchIndex(local, "local");
  return {
    schemaVersion: SEARCH_SCHEMA,
    builtAt: new Date().toISOString(),
    idPrefix: "",
    photos: [...photoRows.values()],
    days: [...dayText.entries()].map(([date, values]) => [date, values.join(" ")]),
    trips: [...tripRows.values()],
  };
}
