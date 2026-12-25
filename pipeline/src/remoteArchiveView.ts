import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  textKey,
  type ArchiveIndexFile,
  type HomeIndexFile,
  type PhotoRecord,
  type PrivacyPolicy,
  type SearchIndexFile,
  type TranslationFile,
} from "@travel-archive/shared";
import { dataDir, dataFile } from "./paths.js";
import { needsWithholding } from "./privacyPolicy.js";
import { screenshotPolicyGeneration } from "./screenshotPolicy.js";

/**
 * Server-side views of prebuilt remote artifacts under the live privacy
 * policy. The owner's loopback reads never pass through here.
 */

interface WithheldInfo {
  ids: Set<string>;
  suffixes: Set<string>;
  captionKeys: Set<string>;
  hiddenByMonth: Map<string, number>;
  photos: PhotoRecord[];
}

let cache: { key: string; at: number; info: WithheldInfo } | null = null;
const CACHE_MS = 5_000;

export function resetRemoteArchiveCache(): void {
  cache = null;
}

function suffixOf(id: string): string {
  const bang = id.lastIndexOf("!");
  return bang >= 0 ? id.slice(bang + 1) : id;
}

function isHiddenId(info: WithheldInfo, id: string): boolean {
  const value = String(id ?? "");
  if (!value) return false;
  return info.ids.has(value) || info.suffixes.has(suffixOf(value));
}

export async function withheldInfo(policy: PrivacyPolicy, revision = 0): Promise<WithheldInfo> {
  const key = `${dataDir()}|${revision}|${screenshotPolicyGeneration()}`;
  if (cache && cache.key === key && Date.now() - cache.at < CACHE_MS) return cache.info;
  const info: WithheldInfo = {
    ids: new Set(),
    suffixes: new Set(),
    captionKeys: new Set(),
    hiddenByMonth: new Map(),
    photos: [],
  };
  const dir = dataFile("photos");
  let names: string[] = [];
  try {
    names = (await readdir(dir)).filter((name) => name.endsWith(".json"));
  } catch {
    names = [];
  }
  for (const name of names) {
    let photos: Record<string, PhotoRecord> | undefined;
    try {
      const parsed = JSON.parse(await readFile(join(dir, name), "utf-8")) as { photos?: Record<string, PhotoRecord> };
      photos = parsed?.photos;
    } catch {
      continue;
    }
    if (!photos || typeof photos !== "object") continue;
    for (const photo of Object.values(photos)) {
      if (!photo || typeof photo !== "object" || !needsWithholding(photo)) continue;
      info.photos.push(photo);
      if (typeof photo.id === "string") {
        info.ids.add(photo.id);
        info.suffixes.add(suffixOf(photo.id));
      }
      if (typeof photo.caption === "string" && photo.caption.trim()) info.captionKeys.add(textKey(photo.caption));
      if (typeof photo.extractedText === "string" && photo.extractedText.trim()) {
        info.captionKeys.add(textKey(photo.extractedText));
      }
      if (typeof photo.month === "string") info.hiddenByMonth.set(photo.month, (info.hiddenByMonth.get(photo.month) ?? 0) + 1);
    }
  }
  void policy;
  cache = { key, at: Date.now(), info };
  return info;
}

export async function isWithheldPhotoId(id: string, policy: PrivacyPolicy, revision = 0): Promise<boolean> {
  return isHiddenId(await withheldInfo(policy, revision), id);
}

export async function filterRemoteSearchText(text: string, policy: PrivacyPolicy, revision = 0): Promise<string> {
  let parsed: SearchIndexFile;
  try {
    parsed = JSON.parse(text) as SearchIndexFile;
  } catch {
    return text;
  }
  if (!parsed || !Array.isArray(parsed.photos)) return text;
  const info = await withheldInfo(policy, revision);
  if (info.ids.size === 0 && info.suffixes.size === 0) return text;
  const prefix = typeof parsed.idPrefix === "string" ? parsed.idPrefix : "";
  const before = parsed.photos.length;
  parsed.photos = parsed.photos.filter((row) => {
    const id = String(row?.[0] ?? "");
    if (!id) return true;
    if (isHiddenId(info, id)) return false;
    if (prefix && isHiddenId(info, prefix + id)) return false;
    return true;
  });
  return parsed.photos.length === before ? text : JSON.stringify(parsed);
}

export async function filterRemoteTranslationText(text: string, policy: PrivacyPolicy, revision = 0): Promise<string> {
  let parsed: TranslationFile;
  try {
    parsed = JSON.parse(text) as TranslationFile;
  } catch {
    return text;
  }
  if (!parsed || !parsed.entries || typeof parsed.entries !== "object") return text;
  const info = await withheldInfo(policy, revision);
  if (info.captionKeys.size === 0) return text;
  let changed = false;
  for (const key of Object.keys(parsed.entries)) {
    if (info.captionKeys.has(key)) {
      delete parsed.entries[key];
      changed = true;
    }
  }
  return changed ? JSON.stringify(parsed) : text;
}

/** Removes withheld photo ids and their counts from the prebuilt index. */
export async function filterRemoteIndexText(text: string, policy: PrivacyPolicy, revision = 0): Promise<string> {
  if (policy.showWithheldScreenshots) return text;
  let parsed: ArchiveIndexFile;
  try {
    parsed = JSON.parse(text) as ArchiveIndexFile;
  } catch {
    return text;
  }
  if (!parsed || !Array.isArray(parsed.months) || !Array.isArray(parsed.sections)) return text;
  const info = await withheldInfo(policy, revision);
  if (info.photos.length === 0) return text;
  let changed = false;
  for (const month of parsed.months) {
    const hidden = info.photos.filter((p) => p.month === month.month);
    if (hidden.length === 0) continue;
    changed = true;
    month.photoCount = Math.max(0, (month.photoCount ?? 0) - hidden.length);
    month.representativeCount = Math.max(
      0,
      (month.representativeCount ?? 0) - hidden.filter((p) => p.isDuplicateRepresentative).length,
    );
    month.analyzedCount = Math.max(0, (month.analyzedCount ?? 0) - hidden.filter((p) => Boolean(p.analyzedAt)).length);
    if (month.coverPhotoId && isHiddenId(info, month.coverPhotoId)) month.coverPhotoId = null;
  }
  parsed.months = parsed.months.filter((month) => month.photoCount > 0);
  for (const section of parsed.sections) {
    if (!Array.isArray(section.days)) continue;
    for (const day of section.days) {
      if (Array.isArray(day.photoIds)) {
        const next = day.photoIds.filter((id) => !isHiddenId(info, id));
        if (next.length !== day.photoIds.length) {
          day.photoIds = next;
          changed = true;
        }
      }
      if (Array.isArray(day.summarizedPhotoIds)) {
        const next = day.summarizedPhotoIds.filter((id) => !isHiddenId(info, id));
        if (next.length !== day.summarizedPhotoIds.length) {
          day.summarizedPhotoIds = next;
          changed = true;
        }
      }
    }
    if (section.days.some((day) => day.photoIds.length === 0)) {
      const before = section.days.length;
      section.days = section.days.filter((day) => day.photoIds.length > 0);
      if (section.days.length !== before) changed = true;
    }
  }
  parsed.sections = parsed.sections.filter((section) => section.kind === "trip" || section.days.length > 0);
  return changed ? JSON.stringify(parsed) : text;
}

/** Subtracts withheld photos from the home map/summary when they are hidden. */
export async function filterRemoteHomeText(text: string, policy: PrivacyPolicy, revision = 0): Promise<string> {
  if (policy.showWithheldScreenshots) return text;
  let parsed: HomeIndexFile;
  try {
    parsed = JSON.parse(text) as HomeIndexFile;
  } catch {
    return text;
  }
  if (!parsed || !Array.isArray(parsed.places) || !parsed.totals) return text;
  const info = await withheldInfo(policy, revision);
  if (info.photos.length === 0) return text;
  let changed = false;
  parsed.totals = {
    ...parsed.totals,
    photos: Math.max(0, (parsed.totals.photos ?? 0) - info.photos.length),
    placed: Math.max(0, (parsed.totals.placed ?? 0) - info.photos.filter((p) => p.gps !== null).length),
  };
  const hiddenByPlace = new Map<string, PhotoRecord[]>();
  for (const photo of info.photos) {
    if (!photo.place) continue;
    const list = hiddenByPlace.get(photo.place) ?? [];
    list.push(photo);
    hiddenByPlace.set(photo.place, list);
  }
  const remainingPlaces: HomeIndexFile["places"] = [];
  for (const place of parsed.places) {
    const hidden = hiddenByPlace.get(place.name) ?? [];
    if (hidden.length === 0) {
      remainingPlaces.push(place);
      continue;
    }
    const nextCount = place.photoCount - hidden.length;
    if (nextCount <= 0) {
      changed = true;
      continue;
    }
    place.photoCount = nextCount;
    changed = true;
    remainingPlaces.push(place);
  }
  parsed.places = remainingPlaces;
  if (Array.isArray(parsed.excursions)) {
    const hiddenByDate = new Map<string, number>();
    for (const photo of info.photos) {
      const date = photo.takenAt?.slice(0, 10);
      if (date) hiddenByDate.set(date, (hiddenByDate.get(date) ?? 0) + 1);
    }
    for (const excursion of parsed.excursions) {
      const hidden = hiddenByDate.get(excursion.date) ?? 0;
      if (hidden > 0) {
        excursion.photoCount = Math.max(0, excursion.photoCount - hidden);
        changed = true;
      }
    }
    parsed.excursions = parsed.excursions.filter((excursion) => excursion.photoCount > 0);
  }
  // Even when only totals changed, return the recomputed object.
  return changed || info.photos.length > 0 ? JSON.stringify(parsed) : text;
}
