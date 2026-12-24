import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ArchiveIndexFile, PhotoRecord, PhotoShard } from "@travel-archive/shared";

const h = vi.hoisted(() => ({
  loadedMonths: [] as string[],
  captions: 0,
  shards: new Map<string, PhotoShard>(),
  index: null as ArchiveIndexFile | null,
}));

vi.mock("../src/auth.js", () => ({
  getAccessToken: async () => "tok",
}));

vi.mock("../src/graph.js", () => ({
  downloadThumbnailBuffer: async () => Buffer.from("image"),
}));

vi.mock("../src/geocodeOffline.js", () => ({
  offlinePlace: async () => null,
  placeString: () => "",
  assertGazetteerReady: async () => {},
}));

vi.mock("../src/localThumb.js", () => ({
  renderCapability: async () => ({ ffmpeg: false }),
}));

vi.mock("../src/providers/index.js", () => ({
  getProvider: () => ({
    async captionPhoto() {
      h.captions++;
      return { contentType: "scene", caption: "caption", tags: [], extractedText: null, notable: false };
    },
  }),
}));

vi.mock("../src/archiveStore.js", () => ({
  loadIndex: async () => h.index,
  loadIndexForReading: async () => h.index,
  loadShard: async (_token: string, month: string) => h.shards.get(month),
  loadShardForReading: async (_token: string, month: string) => h.shards.get(month),
  loadShardForWriting: async (_token: string, month: string) => {
    h.loadedMonths.push(month);
    const shard = h.shards.get(month);
    if (!shard) throw new Error(`unexpected shard load: ${month}`);
    return shard;
  },
  saveShard: async () => {},
  saveIndex: async () => {},
}));

const { runAnalyze } = await import("../src/jobs/analyze.js");

function makePhoto(month: string, n: number): PhotoRecord {
  const id = `${month}-${n}`;
  return {
    id,
    fileName: `${id}.jpg`,
    oneDrivePath: `/photos/${month}/${id}.jpg`,
    month,
    takenAt: `${month}-1${n}T10:00:00.000Z`,
    dateSource: "exif",
    timeSuspect: false,
    width: 100,
    height: 100,
    bytes: 100,
    gps: null,
    place: null,
    gpsSuspect: false,
    duplicateGroupId: null,
    duplicateKind: null,
    isDuplicateRepresentative: false,
    analyzedAt: null,
    contentType: null,
    caption: null,
    tags: [],
    extractedText: null,
    notable: false,
    quality: null,
    visibility: null,
    screenshot: null,
    sensitive: null,
    inheritedFrom: null,
  };
}

function setFixture(counts: Record<string, number>): void {
  h.loadedMonths = [];
  h.captions = 0;
  h.shards = new Map();
  const months = Object.keys(counts);
  h.index = {
    schemaVersion: 14,
    generatedAt: "",
    months: months.map((month) => ({
      month,
      label: month,
      photoCount: counts[month],
      representativeCount: counts[month],
      analyzedCount: 0,
      coverPhotoId: `${month}-1`,
    })),
    sections: [],
  };
  for (const month of months) {
    const photos = Array.from({ length: counts[month] }, (_, i) => makePhoto(month, i + 1));
    h.shards.set(month, {
      month,
      generatedAt: "",
      photos: Object.fromEntries(photos.map((photo) => [photo.id, photo])),
    });
  }
}

beforeEach(() => {
  setFixture({ "2025-01": 1, "2025-02": 1, "2025-03": 1, "2025-04": 1 });
});

describe("runAnalyze planning budget", () => {
  it("stops loading shards once the limit is filled", async () => {
    const result = await runAnalyze({ from: null, to: null, limit: 2 }, () => {});

    expect(result.analyzed).toBe(2);
    expect(h.captions).toBe(2);
    expect(h.loadedMonths).toEqual(["2025-01", "2025-02"]);
  });

  it("does not load a later month when the first month already covers the limit", async () => {
    setFixture({ "2025-01": 3, "2025-02": 2 });

    const result = await runAnalyze({ from: null, to: null, limit: 2 }, () => {});

    expect(result.analyzed).toBe(2);
    expect(h.captions).toBe(2);
    expect(h.loadedMonths).toEqual(["2025-01"]);
  });
});
