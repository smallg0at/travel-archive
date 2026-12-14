import { afterEach, describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PhotoRecord } from "@travel-archive/shared";
import { SCHEMA_VERSION } from "@travel-archive/shared";
import { loadLocalSearchIndex, saveLocalIndex, saveLocalShard } from "../src/localArchiveStore.js";
import { buildLocalSearchIndex } from "../src/jobs/localSearchIndex.js";

const dirs: string[] = [];
const previousHome = process.env.ARCHIVE_HOME;
const SOURCE_ID = "source-1";

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "local-search-"));
  dirs.push(dir);
  process.env.ARCHIVE_HOME = dir;
  return dir;
}

afterEach(async () => {
  if (previousHome === undefined) delete process.env.ARCHIVE_HOME;
  else process.env.ARCHIVE_HOME = previousHome;
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function photo(id: string, caption: string): PhotoRecord {
  return {
    id,
    fileName: "photo.jpg",
    oneDrivePath: "",
    source: { kind: "local", sourceId: "source-1", relativePath: "photo.jpg", fingerprint: "sha256:fixture" },
    month: "2025-04",
    takenAt: "2025-04-03T10:00:00.000Z",
    dateSource: "exif",
    timeSuspect: false,
    width: 100,
    height: 80,
    bytes: 42,
    video: null,
    gps: null,
    place: null,
    gpsSuspect: false,
    duplicateGroupId: null,
    duplicateKind: null,
    isDuplicateRepresentative: true,
    analyzedAt: "2025-04-04T00:00:00.000Z",
    contentType: "scene",
    caption,
    tags: ["Blue", "Sky"],
    extractedText: null,
    notable: false,
    quality: null,
    visibility: null,
    screenshot: null,
    sensitive: null,
    inheritedFrom: null,
  };
}

describe("buildLocalSearchIndex", () => {
  it("writes local photo search rows under data/local and never creates shared search.json", async () => {
    const home = await tempDir();
    await saveLocalIndex(SOURCE_ID, {
      schemaVersion: SCHEMA_VERSION,
      generatedAt: new Date().toISOString(),
      months: [
        {
          month: "2025-04",
          label: "April 2025",
          photoCount: 1,
          representativeCount: 1,
          analyzedCount: 1,
          coverPhotoId: "local:source-1:photo.jpg",
        },
      ],
      sections: [],
    });
    await saveLocalShard(SOURCE_ID, {
      month: "2025-04",
      generatedAt: new Date().toISOString(),
      photos: { "local:source-1:photo.jpg": photo("local:source-1:photo.jpg", "A Blue harbour") },
    });

    const result = await buildLocalSearchIndex(SOURCE_ID);
    const search = await loadLocalSearchIndex(SOURCE_ID);

    expect(result.photos).toBe(1);
    expect(search?.idPrefix).toBe("");
    expect(search?.photos).toEqual([["local:source-1:photo.jpg", "2025-04-03", "a blue harbour", "blue sky"]]);
    expect(existsSync(join(home, "data", "local", "sources", SOURCE_ID, "search.json"))).toBe(true);
    expect(existsSync(join(home, "data", "search.json"))).toBe(false);
  });
});
