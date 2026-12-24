import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { dataDir, dataFile } from "../src/paths.js";
import { writeSync } from "../src/syncStore.js";
import type { ArchiveIndexFile } from "@travel-archive/shared";

vi.mock("../src/auth.js", () => ({
  getCachedAccessToken: async () => "tok",
  getAccessToken: async () => "tok",
}));

const { runSync } = await import("../src/jobs/sync.js");

const originalLive = process.env.ALLOW_LIVE_ONEDRIVE;
beforeEach(async () => {
  process.env.ALLOW_LIVE_ONEDRIVE = "1";
  await rm(dataDir(), { recursive: true, force: true });
  await writeSync({
    pins: [],
    syncedETag: null,
    syncedAt: null,
    checkedAt: null,
    dirty: false,
    lastState: null,
  });
});

afterEach(() => {
  if (originalLive === undefined) delete process.env.ALLOW_LIVE_ONEDRIVE;
  else process.env.ALLOW_LIVE_ONEDRIVE = originalLive;
  vi.unstubAllGlobals();
});

const MONTHS = Array.from({ length: 12 }, (_, i) => `2025-${String(i + 1).padStart(2, "0")}`);

describe("full metadata pull", () => {
  it("bounds shard and translation downloads, writes every file, and holds the archive lock", async () => {
    const folder = process.env.ONEDRIVE_METADATA_FOLDER!;
    const index: ArchiveIndexFile = {
      schemaVersion: 14,
      generatedAt: "",
      months: MONTHS.map((month) => ({
        month,
        label: month,
        photoCount: 0,
        representativeCount: 0,
        analyzedCount: 0,
        coverPhotoId: null,
      })),
      sections: [],
    };
    const json = (value: unknown) =>
      new Response(JSON.stringify(value), { status: 200, headers: { "Content-Type": "application/json" } });
    const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    let activeShards = 0;
    let maxShards = 0;
    let activeParts = 0;
    let maxParts = 0;
    let lockSeen = false;

    const fetchStub = vi.fn(async (input: string | URL) => {
      const url = decodeURIComponent(String(input));
      if (url.includes("$select=eTag,lastModifiedDateTime")) {
        return json({ eTag: "etag-sync-test", lastModifiedDateTime: new Date().toISOString() });
      }
      if (!url.includes("/content")) return new Response("not found", { status: 404 });

      if (url.includes(`/${folder}/i18n/zh-Hans/index.json:/content`)) {
        return json({ lang: "zh-Hans", sourceLang: "en", generatedAt: "", entries: {}, parts: MONTHS });
      }
      if (url.includes(`/${folder}/home.json:/content`) || url.includes(`/${folder}/search.json:/content`)) {
        return new Response("not found", { status: 404 });
      }
      const part = new RegExp(`/${folder}/i18n/zh-Hans/photos/(\\d{4}-\\d{2})\\.json:/content`).exec(url);
      if (part) {
        activeParts++;
        maxParts = Math.max(maxParts, activeParts);
        await delay(30);
        activeParts--;
        return json({ lang: "zh-Hans", sourceLang: "en", generatedAt: "", entries: {} });
      }
      const shard = new RegExp(`/${folder}/photos/(\\d{4}-\\d{2})\\.json:/content`).exec(url);
      if (shard) {
        activeShards++;
        maxShards = Math.max(maxShards, activeShards);
        if (existsSync(dataFile(".archive-lock"))) lockSeen = true;
        await delay(30);
        activeShards--;
        return json({ month: shard[1], generatedAt: "", photos: {} });
      }
      if (url.includes(`/${folder}/index.json:/content`)) return json(index);
      return new Response("not found", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchStub);

    const progress: string[] = [];
    const result = await runSync({}, (p) => {
      if (p.message) progress.push(p.message);
    }, undefined, async () => null);

    expect(maxShards).toBeGreaterThan(1);
    expect(maxShards).toBeLessThanOrEqual(8);
    expect(maxParts).toBeGreaterThan(1);
    expect(maxParts).toBeLessThanOrEqual(8);
    expect(lockSeen).toBe(true);
    expect(existsSync(dataFile(".archive-lock"))).toBe(false);
    expect(result.metadataPulled).toBe(1 + MONTHS.length + 1 + MONTHS.length);
    for (const month of MONTHS) {
      expect(existsSync(dataFile("photos", `${month}.json`))).toBe(true);
      expect(existsSync(dataFile("i18n", "zh-Hans", "photos", `${month}.json`))).toBe(true);
    }
    expect(existsSync(dataFile("i18n", "zh-Hans", "index.json"))).toBe(true);
    expect(progress.some((line) => line.includes("Pulled 2025-12"))).toBe(true);
  });

  it("stops scheduling downloads after an abort and releases the lock", async () => {
    const folder = process.env.ONEDRIVE_METADATA_FOLDER!;
    const index: ArchiveIndexFile = {
      schemaVersion: 14,
      generatedAt: "",
      months: MONTHS.map((month) => ({
        month,
        label: month,
        photoCount: 0,
        representativeCount: 0,
        analyzedCount: 0,
        coverPhotoId: null,
      })),
      sections: [],
    };
    const json = (value: unknown) =>
      new Response(JSON.stringify(value), { status: 200, headers: { "Content-Type": "application/json" } });
    const controller = new AbortController();
    let shardRequests = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL) => {
        const url = decodeURIComponent(String(input));
        if (url.includes("$select=eTag,lastModifiedDateTime")) {
          return json({ eTag: "etag-sync-abort", lastModifiedDateTime: new Date().toISOString() });
        }
        if (!url.includes("/content")) return new Response("not found", { status: 404 });
        if (url.includes(`/${folder}/home.json:/content`) || url.includes(`/${folder}/search.json:/content`)) {
          return new Response("not found", { status: 404 });
        }
        if (url.includes(`/${folder}/index.json:/content`)) return json(index);
        if (new RegExp(`/${folder}/photos/(\\d{4}-\\d{2})\\.json:/content`).test(url)) {
          shardRequests++;
          controller.abort();
          await new Promise((resolve) => setTimeout(resolve, 10));
          return json({ month: "2025-01", generatedAt: "", photos: {} });
        }
        return new Response("not found", { status: 404 });
      }),
    );

    const result = await runSync({}, () => {}, controller.signal, async () => null);

    expect(result.metadataPulled).toBeLessThanOrEqual(1 + 8);
    expect(shardRequests).toBeLessThanOrEqual(8);
    expect(existsSync(dataFile(".archive-lock"))).toBe(false);
    expect(existsSync(dataFile("photos", "2025-12.json"))).toBe(false);
  });
});
