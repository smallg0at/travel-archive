import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ArchiveIndexFile, PhotoRecord, PhotoShard } from "@travel-archive/shared";
import { pairsOf } from "../src/dedupe.js";

const originalHome = process.env.ARCHIVE_HOME;
const originalLive = process.env.ALLOW_LIVE_ONEDRIVE;
let home = "";

afterEach(async () => {
  if (originalHome === undefined) delete process.env.ARCHIVE_HOME;
  else process.env.ARCHIVE_HOME = originalHome;
  if (originalLive === undefined) delete process.env.ALLOW_LIVE_ONEDRIVE;
  else process.env.ALLOW_LIVE_ONEDRIVE = originalLive;
  vi.unstubAllGlobals();
  if (home) await rm(home, { recursive: true, force: true });
  home = "";
});

const MONTHS = Array.from({ length: 12 }, (_, i) => `2025-${String(i + 1).padStart(2, "0")}`);

function pairFor(month: string): PhotoRecord[] {
  const base: PhotoRecord = {
    id: "",
    fileName: "",
    oneDrivePath: "",
    month,
    takenAt: `${month}-12T10:00:00.000Z`,
    dateSource: "exif",
    timeSuspect: false,
    width: 100,
    height: 100,
    bytes: 10,
    gps: null,
    place: null,
    gpsSuspect: false,
    duplicateGroupId: `exact-${month}`,
    duplicateKind: "exact",
    isDuplicateRepresentative: false,
    analyzedAt: "2025-01-01T00:00:00.000Z",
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
  return [
    {
      ...base,
      id: `${month}-keep`,
      fileName: "IMG_0001.jpg",
      oneDrivePath: `/photos/${month}/IMG_0001.jpg`,
      isDuplicateRepresentative: true,
    },
    {
      ...base,
      id: `${month}-copy`,
      fileName: "IMG_0001 1.jpg",
      oneDrivePath: `/photos/${month}/IMG_0001 1.jpg`,
    },
  ];
}

async function seedMirror(withShards: boolean): Promise<void> {
  home = await mkdtemp(join(tmpdir(), "dedupe-mirror-"));
  process.env.ARCHIVE_HOME = home;
  const data = join(home, "data");
  await mkdir(join(data, "photos"), { recursive: true });
  const index: ArchiveIndexFile = {
    schemaVersion: 14,
    generatedAt: "",
    months: MONTHS.map((month) => ({
      month,
      label: month,
      photoCount: 2,
      representativeCount: 1,
      analyzedCount: 2,
      coverPhotoId: `${month}-keep`,
    })),
    sections: [],
  };
  await writeFile(join(data, "index.json"), JSON.stringify(index), "utf-8");
  if (!withShards) return;
  for (const month of MONTHS) {
    const photos = Object.fromEntries(pairFor(month).map((photo) => [photo.id, photo]));
    const shard: PhotoShard = { month, generatedAt: "", photos };
    await writeFile(join(data, "photos", `${month}.json`), JSON.stringify(shard), "utf-8");
  }
}

describe("dedupe reads", () => {
  it("plans every month from the local mirror without a Graph call", async () => {
    await seedMirror(true);
    const fetchSpy = vi.fn(async () => {
      throw new Error("Graph fetch should not be called for a complete mirror");
    });
    vi.stubGlobal("fetch", fetchSpy);

    const { groups, pairs } = await pairsOf("tok");

    expect(groups).toBe(MONTHS.length);
    expect(pairs).toHaveLength(MONTHS.length);
    expect(pairs.map((p) => p.copy.id).sort()).toEqual(MONTHS.map((month) => `${month}-copy`).sort());
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("falls back to Graph for missing shards with bounded concurrency", async () => {
    await seedMirror(false);
    process.env.ALLOW_LIVE_ONEDRIVE = "1";
    let active = 0;
    let maxActive = 0;
    const fetchSpy = vi.fn(async (input: string | URL) => {
      const url = decodeURIComponent(String(input));
      const match = /\/photos\/(\d{4}-\d{2})\.json:\/content/.exec(url);
      if (!match) return new Response("not found", { status: 404 });
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 30));
      active--;
      const photos = Object.fromEntries(pairFor(match[1]).map((photo) => [photo.id, photo]));
      const shard: PhotoShard = { month: match[1], generatedAt: "", photos };
      return new Response(JSON.stringify(shard), { status: 200, headers: { "Content-Type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchSpy);

    const { groups, pairs } = await pairsOf("tok");

    expect(fetchSpy).toHaveBeenCalledTimes(MONTHS.length);
    expect(groups).toBe(MONTHS.length);
    expect(pairs).toHaveLength(MONTHS.length);
    expect(maxActive).toBeGreaterThan(1);
    expect(maxActive).toBeLessThanOrEqual(8);
  });
});
