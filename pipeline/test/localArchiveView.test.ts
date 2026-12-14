import { describe, expect, it } from "vitest";
import type { ArchiveIndexFile, DayRecord, PhotoRecord, PhotoShard, SearchIndexFile, TripRecord } from "@travel-archive/shared";
import { composeArchiveIndex, composePhotoShard, composeSearchIndex } from "../src/server/localArchiveView.js";

const date = "2025-04-12";

function day(summary: string, photoId: string): DayRecord {
  return {
    date,
    place: `${summary} place`,
    summary,
    photoIds: [photoId],
    note: `${summary} note`,
    summarizedNote: null,
    edits: { summary: `${summary} edited` },
    segments: [],
    summarizedPhotoIds: [photoId],
  };
}

function section(id: string, kind: TripRecord["kind"], name: string, record: DayRecord): TripRecord {
  return {
    id,
    kind,
    name,
    startDate: date,
    endDate: date,
    days: [record],
    narrative: kind === "trip" ? `${name} narrative` : null,
    places: [],
    narrativeGeneratedAt: null,
  };
}

function index(sectionRecord: TripRecord, coverPhotoId: string): ArchiveIndexFile {
  return {
    schemaVersion: 14,
    generatedAt: "2025-04-13T00:00:00.000Z",
    months: [
      {
        month: "2025-04",
        label: "April 2025",
        photoCount: 1,
        representativeCount: 1,
        analyzedCount: 1,
        coverPhotoId,
      },
    ],
    sections: [sectionRecord],
  };
}

function photo(id: string, source?: PhotoRecord["source"]): PhotoRecord {
  return {
    id,
    fileName: `${id}.jpg`,
    oneDrivePath: "",
    source,
    takenAt: `${date}T12:00:00.000Z`,
    timeSuspect: false,
    dateSource: "filename",
    width: 10,
    height: 10,
    bytes: 42,
    gps: null,
    gpsSuspect: false,
    contentType: null,
    caption: null,
    tags: [],
    extractedText: null,
    notable: false,
    quality: null,
    visibility: null,
    place: null,
    placeNames: null,
    near: null,
    sensitive: null,
    analyzedAt: null,
    duplicateGroupId: null,
    duplicateKind: null,
    isDuplicateRepresentative: true,
    inheritedFrom: null,
    video: null,
  } as PhotoRecord;
}

describe("owner-only local archive view composition", () => {
  it("merges same-day photos while preserving each source's summary and edits", () => {
    const cloud = index(section("month-2025-04", "month", "April 2025", day("Cloud summary", "drive!one")), "drive!one");
    const local = index(section("month-2025-04", "month", "April 2025", day("Local summary", "local:source-a:one")), "local:source-a:one");
    cloud.schemaVersion = 13;

    const result = composeArchiveIndex(cloud, [{ sourceId: "source-a", index: local }]);
    const cloudDay = result.sections.find((entry) => entry.id === "month-2025-04")!.days[0];

    expect(result.months[0]).toMatchObject({ photoCount: 2, representativeCount: 2, analyzedCount: 2, coverPhotoId: "drive!one" });
    expect(result.schemaVersion).toBe(14);
    expect(cloudDay.photoIds).toEqual(["drive!one"]);
    expect(cloudDay.summary).toBe("Cloud summary");
    expect(cloudDay.sourceGroups?.map((group) => [group.kind, group.kind === "local" ? group.sourceId : null, group.summary, group.edits?.summary])).toEqual([
      ["onedrive", null, "Cloud summary", "Cloud summary edited"],
      ["local", "source-a", "Local summary", "Local summary edited"],
    ]);
    expect(cloudDay.sourceGroups?.[1].sectionId).toBe("local:source-a:month-2025-04");
    expect(result.sections).toHaveLength(1);
  });

  it("keeps overlapping cloud/local trip sections source-scoped without double-counting photos", () => {
    const cloud = index(section("trip-cloud", "trip", "Cloud trip", day("Cloud summary", "drive!one")), "drive!one");
    const local = index(section("local-trip-local", "trip", "Local trip", day("Local summary", "local:source-a:one")), "local:source-a:one");
    const result = composeArchiveIndex(cloud, [{ sourceId: "source-a", index: local }]);
    const cloudTrip = result.sections.find((entry) => entry.id === "trip-cloud")!;
    const localTrip = result.sections.find((entry) => entry.id === "local:source-a:local-trip-local")!;

    expect(cloudTrip.days[0].photoIds).toEqual(["drive!one"]);
    expect(localTrip.days[0].photoIds).toEqual(["local:source-a:one"]);
    expect(cloudTrip.days[0].sourceGroups).toEqual(localTrip.days[0].sourceGroups);
    expect(cloudTrip.days[0].sourceGroups).toHaveLength(2);
    expect(cloudTrip.days[0].photoIds.length + localTrip.days[0].photoIds.length).toBe(2);
  });

  it("merges month shards without mutating either input and rejects cross-partition leaks", () => {
    const cloudShard: PhotoShard = {
      month: "2025-04",
      generatedAt: "",
      photos: { "drive!one": photo("drive!one") },
    };
    const localShard: PhotoShard = {
      month: "2025-04",
      generatedAt: "",
      photos: {
        "local:source-a:one": photo("local:source-a:one", {
          kind: "local",
          sourceId: "source-a",
          relativePath: "one.jpg",
          fingerprint: "sha256:one",
        }),
      },
    };
    const result = composePhotoShard("2025-04", cloudShard, [{ sourceId: "source-a", shard: localShard }])!;

    expect(Object.keys(result.photos).sort()).toEqual(["drive!one", "local:source-a:one"]);
    expect(Object.keys(cloudShard.photos)).toEqual(["drive!one"]);
    expect(Object.keys(localShard.photos)).toEqual(["local:source-a:one"]);
    expect(() =>
      composePhotoShard(
        "2025-04",
        { ...cloudShard, photos: { "drive!one": photo("drive!one", { kind: "local", sourceId: "source-a", relativePath: "one.jpg", fingerprint: "sha256:one" }) } },
        [{ sourceId: "source-a", shard: localShard }],
      ),
    ).toThrow("was found in the OneDrive shard");
  });

  it("expands cloud ids and combines search text without writing a merged index", () => {
    const cloud: SearchIndexFile = {
      schemaVersion: 2,
      builtAt: "",
      idPrefix: "drive!",
      photos: [["one", date, "cloud caption", "cloud"]],
      days: [[date, "cloud summary"]],
      trips: [["trip-cloud", "Cloud trip", date, date]],
    };
    const local: SearchIndexFile = {
      schemaVersion: 2,
      builtAt: "",
      idPrefix: "",
      photos: [["local:source-a:one", date, "local caption", "local"]],
      days: [[date, "local summary"]],
      trips: [["local-trip-trip-2025-04-12", "Local trip", date, date]],
    };

    const result = composeSearchIndex(cloud, [{ sourceId: "source-a", index: local }])!;
    expect(result.idPrefix).toBe("");
    expect(result.photos.map(([id]) => id)).toEqual(["drive!one", "local:source-a:one"]);
    expect(result.days).toEqual([[date, "cloud summary local summary"]]);
    expect(result.trips.map(([id]) => id)).toEqual(["trip-cloud", "local:source-a:local-trip-trip-2025-04-12"]);
    expect(cloud.photos[0][0]).toBe("one");
    expect(local.trips[0][0]).toBe("local-trip-trip-2025-04-12");
  });
});
