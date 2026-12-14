import { afterEach, describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AiProvider } from "../src/providers/types.js";
import {
  loadLocalIndex,
  loadLocalShard,
  loadLocalTranslations,
  saveLocalIndex,
  saveLocalShard,
} from "../src/localArchiveStore.js";
import { localPhotoRecord } from "../src/localRecord.js";
import { planLocalTranslate, runLocalTranslate } from "../src/jobs/localTranslate.js";

let home = "";
const previousHome = process.env.ARCHIVE_HOME;
const SOURCE_ID = "source-a";

async function useHome(): Promise<void> {
  home = await mkdtemp(join(tmpdir(), "local-translate-"));
  process.env.ARCHIVE_HOME = home;
}

afterEach(async () => {
  if (previousHome === undefined) delete process.env.ARCHIVE_HOME;
  else process.env.ARCHIVE_HOME = previousHome;
  if (home) await rm(home, { recursive: true, force: true });
  home = "";
});

async function seedArchive(): Promise<void> {
  const photo = {
    ...localPhotoRecord(
      {
        sourceId: SOURCE_ID,
        relativePath: "2025-04/photo.jpg",
        fingerprint: "sha256:fixture",
        fileName: "IMG_20250412_143022.jpg",
        month: "2025-04",
        takenAt: "2025-04-12T14:30:22.000Z",
        dateSource: "filename",
        timeSuspect: false,
        width: 1200,
        height: 800,
        bytes: 42,
        gps: null,
        video: null,
      },
      [],
    ),
    analyzedAt: "2025-04-13T00:00:00.000Z",
    contentType: "scene" as const,
    caption: "A local caption",
    tags: ["city"],
  };
  await saveLocalIndex(SOURCE_ID, {
    schemaVersion: 14,
    generatedAt: "",
    months: [
      {
        month: "2025-04",
        label: "April 2025",
        photoCount: 1,
        representativeCount: 1,
        analyzedCount: 1,
        coverPhotoId: photo.id,
      },
    ],
    sections: [{
      id: "month-2025-04",
      kind: "month",
      name: "April 2025",
      startDate: "2025-04-12",
      endDate: "2025-04-12",
      days: [{
        date: "2025-04-12",
        place: null,
        summary: "A local day",
        photoIds: [photo.id],
        segments: [],
        summarizedPhotoIds: [photo.id],
      }],
      narrative: null,
      places: [],
      narrativeGeneratedAt: null,
    }],
  });
  await saveLocalShard(SOURCE_ID, { month: "2025-04", generatedAt: "", photos: { [photo.id]: photo } });
}

describe("local translate", () => {
  it("plans without provider calls and saves day/caption translations only under data/local", async () => {
    await useHome();
    await seedArchive();
    const options = { sourceId: SOURCE_ID, lang: "zh-Hans", scope: "all" as const, only: null };
    const plan = await planLocalTranslate(options);
    expect(plan).toMatchObject({ missing: 2, parts: [{ part: "index", missing: 1 }, { part: "2025-04", missing: 1 }] });

    let calls = 0;
    const provider: Pick<AiProvider, "translate"> = {
      async translate(input) {
        calls++;
        return {
          items: input.items.map((item) => ({ key: item.key, text: `译文 ${item.text}` })),
          usage: { promptTokens: 10, outputTokens: 20, thoughtsTokens: 0 },
        };
      },
    };
    const result = await runLocalTranslate(options, () => {}, undefined, { provider });
    const indexTranslations = await loadLocalTranslations(SOURCE_ID, "zh-Hans", "index");
    const captionTranslations = await loadLocalTranslations(SOURCE_ID, "zh-Hans", "2025-04");
    const localIndex = await loadLocalIndex(SOURCE_ID);

    expect(result).toMatchObject({ translated: 2, failed: 0, batches: 2 });
    expect(calls).toBe(2);
    expect(Object.values(indexTranslations.entries).map((entry) => entry.t)).toEqual(["译文 A local day"]);
    expect(Object.values(captionTranslations.entries).map((entry) => entry.t)).toEqual(["译文 A local caption"]);
    expect(indexTranslations.parts).toEqual(["2025-04"]);
    expect(localIndex.months[0].month).toBe("2025-04");
    expect(existsSync(join(home, "data", "local", "sources", SOURCE_ID, "i18n", "zh-Hans", "index.json"))).toBe(true);
    expect(existsSync(join(home, "data", "local", "sources", SOURCE_ID, "i18n", "zh-Hans", "photos", "2025-04.json"))).toBe(true);
    expect(existsSync(join(home, "data", "i18n"))).toBe(false);
    expect(existsSync(join(home, "data", "index.json"))).toBe(false);
  });

  it("rejects invalid language or path components", async () => {
    await useHome();
    await expect(loadLocalTranslations(SOURCE_ID, "../secret", "index")).rejects.toThrow("Unsupported local translation language");
    await expect(loadLocalTranslations(SOURCE_ID, "zh-Hans", "../index")).rejects.toThrow("Invalid local archive month");
  });
});
