import { describe, expect, it } from "vitest";
import type { ArchiveIndexFile, DayRecord, PhotoRecord, PhotoShard } from "@travel-archive/shared";
import { SCHEMA_VERSION } from "@travel-archive/shared";
import { findExcursions } from "../src/jobs/tripGeography.js";

const dates = ["2024-01-01", "2024-01-15", "2024-01-31", "2024-02-01"];

function photo(id: string, date: string, time: string, away: boolean): PhotoRecord {
  const place = away ? "Away City, Example" : "Home City, Example";
  return {
    id,
    fileName: `${id}.jpg`,
    oneDrivePath: "",
    month: date.slice(0, 7),
    takenAt: `${date}T${time}:00.000Z`,
    dateSource: "exif",
    timeSuspect: false,
    width: 20,
    height: 20,
    bytes: 42,
    gps: away ? { lat: 1, lon: 1 } : { lat: 0, lon: 0 },
    place,
    placeNames: { en: place, zh: null },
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
  } as PhotoRecord;
}

function day(date: string, photos: PhotoRecord[]): DayRecord {
  return {
    date,
    place: null,
    summary: null,
    photoIds: photos.map((photo) => photo.id),
    segments: [],
    summarizedPhotoIds: [],
    note: null,
    summarizedNote: null,
  };
}

function fixture(tripDate = false): { index: ArchiveIndexFile; shards: Map<string, PhotoShard> } {
  const records = [
    photo("home-1", dates[0], "12:00", false),
    photo("home-2", dates[1], "12:00", false),
    photo("home-3", dates[2], "12:00", false),
    ...Array.from({ length: 10 }, (_, i) => photo(`away-${i}`, dates[3], `08:${String(i).padStart(2, "0")}`, true)),
    ...Array.from({ length: 3 }, (_, i) => photo(`return-${i}`, dates[3], `18:0${i}`, false)),
  ];
  const byMonth = new Map<string, PhotoRecord[]>();
  for (const record of records) {
    const list = byMonth.get(record.month) ?? [];
    list.push(record);
    byMonth.set(record.month, list);
  }
  const shards = new Map([...byMonth].map(([month, monthPhotos]) => [
    month,
    { month, generatedAt: "", photos: Object.fromEntries(monthPhotos.map((record) => [record.id, record])) },
  ]));
  const januaryDays = records.filter((record) => record.month === "2024-01");
  const februaryDay = day(dates[3], records.filter((record) => record.month === "2024-02"));
  const index: ArchiveIndexFile = {
    schemaVersion: SCHEMA_VERSION,
    generatedAt: "",
    months: [],
    sections: [
      {
        id: "month-2024-01",
        kind: "month",
        name: "January 2024",
        startDate: dates[0],
        endDate: dates[2],
        days: [...new Set(januaryDays.map((record) => record.takenAt!.slice(0, 10)))].map((date) =>
          day(date, januaryDays.filter((record) => record.takenAt?.startsWith(date))),
        ),
        narrative: null,
        places: [],
        narrativeGeneratedAt: null,
      },
      {
        id: tripDate ? "trip-2024-02" : "month-2024-02",
        kind: tripDate ? "trip" : "month",
        name: tripDate ? "Away trip" : "February 2024",
        startDate: dates[3],
        endDate: dates[3],
        days: [februaryDay],
        narrative: tripDate ? "A trip" : null,
        places: [],
        narrativeGeneratedAt: null,
      },
    ],
  };
  return { index, shards };
}

describe("trip and day-out geography", () => {
  it("finds a day out after home is established and keeps its source data", () => {
    const { index, shards } = fixture();

    expect(findExcursions(index, shards)).toEqual([
      {
        date: dates[3],
        name: "Away City",
        nameEn: "Away City",
        nameZh: null,
        awayKm: expect.any(Number),
        photoCount: 10,
      },
    ]);
  });

  it("does not also classify a date owned by a trip section as a day out", () => {
    const { index, shards } = fixture(true);

    expect(findExcursions(index, shards)).toEqual([]);
  });
});
