import { describe, expect, it } from "vitest";
import { SCHEMA_VERSION } from "@travel-archive/shared";
import {
  ArchiveSchemaError,
  parseArchiveJson,
  validateArchiveIndex,
  validatePhotoShard,
} from "../src/archiveSchema.js";

const DATE = "2025-04-12";

function indexFixture(): Record<string, any> {
  return {
    schemaVersion: SCHEMA_VERSION,
    generatedAt: "2025-04-13T00:00:00.000Z",
    months: [
      {
        month: "2025-04",
        label: "April 2025",
        photoCount: 1,
        representativeCount: 1,
        analyzedCount: 1,
        coverPhotoId: "drive!one",
      },
    ],
    sections: [
      {
        id: "month-2025-04",
        kind: "month",
        name: "April 2025",
        startDate: DATE,
        endDate: DATE,
        days: [
          {
            date: DATE,
            place: "Oslo",
            summary: "A day in Oslo",
            photoIds: ["drive!one"],
            note: null,
            summarizedNote: "A day in Oslo",
            edits: { summary: "Edited", stops: [{ anchorPhotoId: "drive!one", title: "Harbour", summary: null }] },
            segments: [
              {
                id: "s1",
                kind: "place",
                title: "Harbour",
                summary: "Morning at the harbour",
                startTime: `${DATE}T09:00:00.000Z`,
                endTime: `${DATE}T11:00:00.000Z`,
                photoIds: ["drive!one"],
                highlights: [
                  {
                    size: "full",
                    title: "The harbour",
                    description: null,
                    photoIds: ["drive!one"],
                    documentPhotoIds: [],
                    documentTranslation: null,
                  },
                ],
              },
            ],
            summarizedPhotoIds: ["drive!one"],
          },
        ],
        narrative: null,
        places: [],
        narrativeGeneratedAt: null,
        edits: { name: "Oslo", narrative: "Edited story" },
      },
    ],
    languages: { source: "zh-Hans", available: ["en"] },
  };
}

function shardFixture(): Record<string, any> {
  return {
    month: "2025-04",
    generatedAt: "2025-04-13T00:00:00.000Z",
    photos: {
      "drive!one": {
        id: "drive!one",
        fileName: "one.jpg",
        oneDrivePath: "2025-04/one.jpg",
        source: {
          kind: "local",
          sourceId: "source-a",
          relativePath: "2025/04/one.jpg",
          fingerprint: "sha256:one",
          fileMtimeMs: 1234,
        },
        month: "2025-04",
        takenAt: `${DATE}T10:00:00.000Z`,
        dateSource: "exif",
        timeSuspect: false,
        width: 4080,
        height: 3072,
        bytes: 3_000_000,
        video: { durationMs: null, width: null, height: null, fourCC: null },
        gps: { lat: 59.91, lon: 10.75 },
        place: "Oslo, Norway",
        placeNames: { en: "Oslo", zh: "奥斯陆" },
        near: { venue: "The harbour", street: null },
        gpsSuspect: false,
        duplicateGroupId: null,
        duplicateKind: null,
        isDuplicateRepresentative: true,
        analyzedAt: `${DATE}T12:00:00.000Z`,
        contentType: "landscape",
        caption: "A harbour at dusk",
        tags: ["harbour", "dusk"],
        extractedText: null,
        notable: false,
        quality: "good",
        visibility: "feature",
        screenshot: null,
        sensitive: {
          kinds: ["email_address"],
          samples: ["a***@example.invalid"],
          flaggedAt: `${DATE}T12:00:00.000Z`,
          dismissed: false,
        },
        inheritedFrom: null,
      },
    },
  };
}

describe("validateArchiveIndex", () => {
  it("accepts a current archived-shaped index and returns the input typed", () => {
    const input = indexFixture();
    expect(validateArchiveIndex(input, "index.json")).toBe(input);
  });

  it("accepts every schema version 1..14, including old files missing later optional fields", () => {
    for (let version = 1; version <= SCHEMA_VERSION; version++) {
      const old = indexFixture();
      old.schemaVersion = version;
      delete old.months[0].representativeCount;
      delete old.months[0].analyzedCount;
      delete old.months[0].coverPhotoId;
      delete old.sections[0].narrative;
      delete old.sections[0].places;
      delete old.sections[0].narrativeGeneratedAt;
      delete old.sections[0].edits;
      const day = old.sections[0].days[0];
      delete day.segments;
      delete day.summarizedPhotoIds;
      delete day.summarizedNote;
      delete day.edits;
      delete day.note;
      delete old.languages;
      expect(validateArchiveIndex(old, `index-v${version}.json`).schemaVersion).toBe(version);
    }
  });

  it("accepts local IDs and the owner-only composite sourceGroups shape", () => {
    const composite = indexFixture();
    composite.months[0].coverPhotoId = "local:source-a:2025/04/one.jpg";
    const day = composite.sections[0].days[0];
    day.photoIds = ["drive!one", "local:source-a:2025/04/one.jpg"];
    day.sourceGroups = [
      {
        kind: "onedrive",
        sectionId: "month-2025-04",
        sectionKind: "month",
        sectionName: "April 2025",
        place: "Oslo",
        summary: "Cloud text",
        note: null,
        summarizedNote: null,
        edits: null,
        segments: [],
        photoIds: ["drive!one"],
        summarizedPhotoIds: ["drive!one"],
      },
      {
        kind: "local",
        sourceId: "source-a",
        sectionId: "local:source-a:month-2025-04",
        sectionKind: "month",
        sectionName: "April 2025",
        place: "Local place",
        summary: "Local text",
        note: null,
        summarizedNote: null,
        edits: { summary: "Local edit", stops: [{ anchorPhotoId: "local:source-a:2025/04/one.jpg" }] },
        segments: [],
        photoIds: ["local:source-a:2025/04/one.jpg"],
        summarizedPhotoIds: ["local:source-a:2025/04/one.jpg"],
      },
    ];
    expect(validateArchiveIndex(composite, "composite.json")).toBe(composite);
  });

  it("rejects a newer schema before validating its potentially new shape", () => {
    const newer = { schemaVersion: SCHEMA_VERSION + 1, completely: "different" };
    expect(() => validateArchiveIndex(newer, "data/index.json")).toThrow(ArchiveSchemaError);
    expect(() => validateArchiveIndex(newer, "data/index.json")).toThrow(
      /data\/index\.json: \$\.schemaVersion is schema v15, newer than this build's v14/,
    );
  });

  it.each([
    ["root array", [], /\$ must be an object \(got array\)/],
    ["root null", null, /\$ must be an object \(got null\)/],
    ["missing generatedAt", { schemaVersion: SCHEMA_VERSION, months: [], sections: [] }, /\$\.generatedAt is missing/],
    ["string schemaVersion", { ...indexFixture(), schemaVersion: "14" }, /\$\.schemaVersion must be a finite number/],
    ["zero schemaVersion", { ...indexFixture(), schemaVersion: 0 }, /\$\.schemaVersion must be >= 1/],
    ["fractional schemaVersion", { ...indexFixture(), schemaVersion: 1.5 }, /\$\.schemaVersion must be an integer/],
    ["months object", { ...indexFixture(), months: {} }, /\$\.months must be an array/],
    [
      "month item not an object",
      { ...indexFixture(), months: [null] },
      /\$\.months\[0\] must be an object \(got null\)/,
    ],
    [
      "month missing name",
      { ...indexFixture(), months: [{ photoCount: 1 }] },
      /\$\.months\[0\]\.month is missing/,
    ],
    [
      "month photoCount wrong type",
      { ...indexFixture(), months: [{ month: "2025-04", photoCount: "one" }] },
      /\$\.months\[0\]\.photoCount must be a finite number/,
    ],
    [
      "section item wrong type",
      { ...indexFixture(), sections: ["month"] },
      /\$\.sections\[0\] must be an object/,
    ],
    [
      "section missing days",
      { ...indexFixture(), sections: [{ id: "month-2025-04" }] },
      /\$\.sections\[0\]\.days is missing/,
    ],
    [
      "day photoIds wrong type",
      {
        ...indexFixture(),
        sections: [{ ...indexFixture().sections[0], days: [{ date: DATE, photoIds: "drive!one" }] }],
      },
      /\$\.sections\[0\]\.days\[0\]\.photoIds must be an array/,
    ],
    [
      "day photoIds item wrong type",
      {
        ...indexFixture(),
        sections: [{ ...indexFixture().sections[0], days: [{ date: DATE, photoIds: ["drive!one", 7] }] }],
      },
      /\$\.sections\[0\]\.days\[0\]\.photoIds\[1\] must be a string/,
    ],
    [
      "segment item wrong type",
      {
        ...indexFixture(),
        sections: [
          {
            ...indexFixture().sections[0],
            days: [{ date: DATE, photoIds: ["drive!one"], segments: ["s1"] }],
          },
        ],
      },
      /\$\.sections\[0\]\.days\[0\]\.segments\[0\] must be an object/,
    ],
    [
      "composite local group missing sourceId",
      {
        ...indexFixture(),
        sections: [
          {
            ...indexFixture().sections[0],
            days: [
              {
                date: DATE,
                photoIds: ["local:source-a:one"],
                sourceGroups: [{ kind: "local", sectionId: "s", photoIds: ["local:source-a:one"] }],
              },
            ],
          },
        ],
      },
      /\$\.sections\[0\]\.days\[0\]\.sourceGroups\[0\]\.sourceId is missing/,
    ],
    [
      "languages wrong shape",
      { ...indexFixture(), languages: { source: "en", available: "zh-Hans" } },
      /\$\.languages\.available must be an array/,
    ],
  ])("rejects %s", (_name, raw, pattern) => {
    expect(() => validateArchiveIndex(raw, "data/index.json")).toThrow(pattern as RegExp);
  });
});

describe("validatePhotoShard", () => {
  it("accepts a current archived-shaped shard", () => {
    const input = shardFixture();
    expect(validatePhotoShard(input, "data/photos/2025-04.json", "2025-04")).toBe(input);
  });

  it("accepts old/minimal local records whose later optional fields are absent", () => {
    const minimalLocal = {
      month: "2025-04",
      generatedAt: "",
      photos: {
        "local:source-a:2025/04/one.jpg": {
          id: "local:source-a:2025/04/one.jpg",
          fileName: "one.jpg",
          source: {
            kind: "local",
            sourceId: "source-a",
            relativePath: "2025/04/one.jpg",
            fingerprint: "sha256:one",
          },
        },
      },
    };
    expect(validatePhotoShard(minimalLocal, "data/photos/2025-04.json", "2025-04")).toBe(minimalLocal);
  });

  it("rejects a shard whose own month disagrees with its slot", () => {
    const wrongMonth = { ...shardFixture(), month: "2025-05" };
    expect(() => validatePhotoShard(wrongMonth, "data/photos/2025-04.json", "2025-04")).toThrow(
      /data\/photos\/2025-04\.json: \$\.month file holds month "2025-05"; expected "2025-04"/,
    );
  });

  it.each([
    ["root string", "shard", /\$ must be an object/],
    ["missing month", { generatedAt: "", photos: {} }, /\$\.month is missing/],
    ["wrong month type", { month: 202504, generatedAt: "", photos: {} }, /\$\.month must be a string/],
    ["missing generatedAt", { month: "2025-04", photos: {} }, /\$\.generatedAt is missing/],
    ["photos array", { month: "2025-04", generatedAt: "", photos: [] }, /\$\.photos must be an object \(got array\)/],
    ["photos null", { month: "2025-04", generatedAt: "", photos: null }, /\$\.photos must be an object \(got null\)/],
    [
      "photo entry string",
      { month: "2025-04", generatedAt: "", photos: { "drive!one": "bad" } },
      /\$\.photos\["drive!one"\] must be an object/,
    ],
    [
      "photo missing id",
      { month: "2025-04", generatedAt: "", photos: { "drive!one": { fileName: "one.jpg" } } },
      /\$\.photos\["drive!one"\]\.id is missing/,
    ],
    [
      "photo id wrong type",
      { month: "2025-04", generatedAt: "", photos: { "drive!one": { id: 42 } } },
      /\$\.photos\["drive!one"\]\.id must be a string/,
    ],
    [
      "photo tags wrong type",
      { month: "2025-04", generatedAt: "", photos: { "drive!one": { id: "drive!one", tags: "one two" } } },
      /\$\.photos\["drive!one"\]\.tags must be an array/,
    ],
    [
      "photo GPS field wrong type",
      {
        month: "2025-04",
        generatedAt: "",
        photos: { "drive!one": { id: "drive!one", gps: { lat: "59.9", lon: 10.7 } } },
      },
      /\$\.photos\["drive!one"\]\.gps\.lat must be a finite number/,
    ],
    [
      "photo video wrong type",
      { month: "2025-04", generatedAt: "", photos: { "drive!one": { id: "drive!one", video: "mp4" } } },
      /\$\.photos\["drive!one"\]\.video must be an object/,
    ],
    [
      "local source missing fingerprint",
      {
        month: "2025-04",
        generatedAt: "",
        photos: {
          "drive!one": {
            id: "drive!one",
            source: { kind: "local", sourceId: "source-a", relativePath: "one.jpg" },
          },
        },
      },
      /\$\.photos\["drive!one"\]\.source\.fingerprint is missing/,
    ],
    [
      "unknown source kind",
      {
        month: "2025-04",
        generatedAt: "",
        photos: { "drive!one": { id: "drive!one", source: { kind: "usb" } } },
      },
      /\$\.photos\["drive!one"\]\.source\.kind must be onedrive or local/,
    ],
  ])("rejects %s", (_name, raw, pattern) => {
    expect(() => validatePhotoShard(raw, "data/photos/2025-04.json", "2025-04")).toThrow(pattern as RegExp);
  });
});

describe("parseArchiveJson", () => {
  it("throws a file-named error for invalid JSON instead of leaking a raw SyntaxError", () => {
    expect(() => parseArchiveJson("{ truncated", "data/index.json")).toThrow(ArchiveSchemaError);
    expect(() => parseArchiveJson("{ truncated", "data/index.json")).toThrow(
      /data\/index\.json: \$ is not valid JSON/,
    );
  });
});
