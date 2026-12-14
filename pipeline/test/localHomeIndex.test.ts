import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ArchiveIndexFile, DayRecord, PhotoRecord, PhotoShard } from "@travel-archive/shared";
import { SCHEMA_VERSION } from "@travel-archive/shared";
import { loadLocalHomeIndex, saveLocalIndex, saveLocalShard } from "../src/localArchiveStore.js";
import { buildLocalHomeIndex } from "../src/jobs/localHomeIndex.js";

let home: string;
const previousHome = process.env.ARCHIVE_HOME;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "local-home-index-"));
  process.env.ARCHIVE_HOME = home;
});

afterEach(async () => {
  if (previousHome === undefined) delete process.env.ARCHIVE_HOME;
  else process.env.ARCHIVE_HOME = previousHome;
  await rm(home, { recursive: true, force: true });
});

const date = "2024-11-03";
const month = date.slice(0, 7);

function photo(id: string, changes: Partial<PhotoRecord> = {}): PhotoRecord {
  return {
    id: `local:source-a:${id}`,
    fileName: `${id}.jpg`,
    oneDrivePath: "",
    source: { kind: "local", sourceId: "source-a", relativePath: `${id}.jpg`, fingerprint: `sha256:${id}` },
    month,
    takenAt: `${date}T12:00:00.000Z`,
    dateSource: "exif",
    timeSuspect: false,
    width: 20,
    height: 20,
    bytes: 42,
    video: null,
    gps: { lat: 40.1, lon: -0.5 },
    place: "Harbour, Example",
    placeNames: { en: "Harbour, Example", zh: "海港，示例" },
    near: null,
    gpsSuspect: false,
    duplicateGroupId: null,
    duplicateKind: null,
    isDuplicateRepresentative: true,
    analyzedAt: null,
    contentType: null,
    caption: null,
    tags: [],
    extractedText: null,
    notable: false,
    quality: null,
    visibility: null,
    sensitive: null,
    inheritedFrom: null,
    ...changes,
  } as PhotoRecord;
}

function makeIndex(photos: PhotoRecord[]): ArchiveIndexFile {
  const day: DayRecord = {
    date,
    place: "Harbour, Example",
    summary: null,
    photoIds: photos.map((photo) => photo.id),
    segments: [],
    summarizedPhotoIds: [],
    note: null,
    summarizedNote: null,
  };
  return {
    schemaVersion: SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    months: [
      {
        month,
        label: "November 2024",
        photoCount: photos.length,
        representativeCount: photos.length,
        analyzedCount: 0,
        coverPhotoId: photos[0]?.id ?? null,
      },
    ],
    sections: [
      {
        id: `month-${month}`,
        kind: "month",
        name: "November 2024",
        startDate: date,
        endDate: date,
        days: [day],
        narrative: null,
        places: [],
        narrativeGeneratedAt: null,
      },
    ],
  };
}

describe("local home index", () => {
  it("derives local place totals and writes only under data/local", async () => {
    const records = [
      photo("first"),
      photo("second", { gps: { lat: 40.3, lon: -0.3 } }),
      photo("duplicate", {
        gps: { lat: 80, lon: 80 },
        duplicateGroupId: "duplicate-group",
        isDuplicateRepresentative: false,
      }),
      photo("suspect", { gpsSuspect: true }),
      photo("withheld", { sensitive: { kinds: ["passport_or_id"], samples: [], flaggedAt: date, dismissed: false } }),
      photo("unplaced", { place: null, gps: null }),
    ];
    const shard: PhotoShard = { month, generatedAt: "", photos: Object.fromEntries(records.map((record) => [record.id, record])) };
    await saveLocalShard("source-a", shard);
    await saveLocalIndex("source-a", makeIndex(records));

    const result = await buildLocalHomeIndex("source-a");
    const homeIndex = await loadLocalHomeIndex("source-a");

    expect(result).toMatchObject({ places: 1, placed: 2, countries: 1, excursions: 0 });
    expect(homeIndex).toMatchObject({
      schemaVersion: 2,
      totals: { photos: 6, placed: 2, days: 1, countries: 1 },
      places: [
        {
          name: "Harbour, Example",
          lat: 40.2,
          lon: -0.4,
          photoCount: 2,
          days: [date],
        },
      ],
      excursions: [],
    });
    expect(await readdir(join(home, "data"))).toEqual(["local"]);
    expect(existsSync(join(home, "data", "local", "sources", "source-a", "home.json"))).toBe(true);
    expect(existsSync(join(home, "data", "home.json"))).toBe(false);
  });

  it("does not create an empty derived file when only read", async () => {
    await expect(loadLocalHomeIndex("source-a")).resolves.toBeNull();
    expect(existsSync(join(home, "data"))).toBe(false);
  });
});
