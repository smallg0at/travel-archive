import { afterEach, describe, expect, it } from "vitest";
import type { AiProvider, CaptionPhotoInput } from "../src/providers/types.js";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { registerSource } from "../src/localSources.js";
import { runLocalScan } from "../src/jobs/localScan.js";
import { planLocalAnalyze, runLocalAnalyze } from "../src/jobs/localAnalyze.js";
import { loadLocalIndex, loadLocalSearchIndex, loadLocalShard } from "../src/localArchiveStore.js";

const dirs: string[] = [];
const previousHome = process.env.ARCHIVE_HOME;

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

async function prepareArchive() {
  const home = await tempDir("local-analyze-home-");
  const volume = await tempDir("local-analyze-volume-");
  process.env.ARCHIVE_HOME = home;
  const sourceDir = join(volume, "photos");
  await mkdir(sourceDir);
  const photoPath = join(sourceDir, "IMG_20250412_143022.jpg");
  await writeFile(
    photoPath,
    await sharp({ create: { width: 8, height: 6, channels: 3, background: "#2277aa" } }).jpeg().toBuffer(),
  );
  const source = await registerSource({ volumeRoot: volume, relativeDir: "photos", label: "Fixture source" });
  await runLocalScan(
    { sourceId: source.sourceId, label: source.label, rootPath: sourceDir },
    () => {},
  );
  return { home, volume, source, sourceDir, photoPath };
}

afterEach(async () => {
  if (previousHome === undefined) delete process.env.ARCHIVE_HOME;
  else process.env.ARCHIVE_HOME = previousHome;
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("local analyze", () => {
  it("plans local records and writes captions only to data/local with an injected provider", async () => {
    const { home, source } = await prepareArchive();
    const plan = await planLocalAnalyze({ sourceId: source.sourceId });
    expect(plan).toMatchObject({ total: 1, months: [{ month: "2025-04", count: 1 }] });

    let calls = 0;
    let received: CaptionPhotoInput | null = null;
    const provider: Pick<AiProvider, "captionPhoto"> = {
      async captionPhoto(input) {
        calls++;
        received = input;
        return {
          contentType: "scene",
          caption: "A test image",
          tags: ["test"],
          extractedText: null,
          notable: false,
        };
      },
    };

    const result = await runLocalAnalyze(
      { sourceId: source.sourceId },
      () => {},
      undefined,
      { provider, assertGazetteerReady: async () => {} },
    );
    const shard = await loadLocalShard(source.sourceId, "2025-04");
    const photo = Object.values(shard.photos)[0];

    expect(result.analyzed).toBe(1);
    expect(calls).toBe(1);
    expect(received?.mediaType).toBe("image/jpeg");
    expect(received?.imageBase64.length).toBeGreaterThan(0);
    expect(photo.caption).toBe("A test image");
    expect(photo.analyzedAt).toBeTruthy();
    expect(await loadLocalSearchIndex(source.sourceId)).toMatchObject({ idPrefix: "", photos: [[photo.id, "2025-04-12", "a test image", "test"]] });
    expect((await loadLocalIndex(source.sourceId)).months[0].analyzedCount).toBe(1);
    expect(await import("node:fs").then(({ existsSync }) => existsSync(join(home, "data", "index.json")))).toBe(false);
    expect(await import("node:fs").then(({ existsSync }) => existsSync(join(home, "data", "search.json")))).toBe(false);
  });

  it("clears stale local descriptions and refuses to send changed bytes to the provider", async () => {
    const { source, photoPath, sourceDir } = await prepareArchive();
    await writeFile(
      photoPath,
      await sharp({ create: { width: 8, height: 6, channels: 3, background: "#aa3322" } }).jpeg().toBuffer(),
    );

    let calls = 0;
    const result = await runLocalAnalyze(
      { sourceId: source.sourceId },
      () => {},
      undefined,
      {
        provider: {
          async captionPhoto() {
            calls++;
            throw new Error("changed bytes must not reach the provider");
          },
        },
        assertGazetteerReady: async () => {},
      },
    );

    const current = Object.values((await loadLocalShard(source.sourceId, "2025-04")).photos)[0];
    expect(result.stale).toBe(1);
    expect(calls).toBe(0);
    expect(current.caption).toBeNull();
    expect(current.analyzedAt).toBeNull();
    expect(current.source?.kind === "local" && current.source.pendingFingerprint).toMatch(/^sha256:/);

    await expect(planLocalAnalyze({ sourceId: source.sourceId })).resolves.toMatchObject({ total: 0 });
    const retry = await runLocalAnalyze(
      { sourceId: source.sourceId },
      () => {},
      undefined,
      {
        provider: {
          async captionPhoto() {
            calls++;
            throw new Error("pending file must wait for scan");
          },
        },
        assertGazetteerReady: async () => {},
      },
    );
    expect(retry.stale).toBe(0);
    expect(calls).toBe(0);

    await runLocalScan(
      { sourceId: source.sourceId, label: source.label, rootPath: sourceDir },
      () => {},
    );
    const rescanned = Object.values((await loadLocalShard(source.sourceId, "2025-04")).photos)[0];
    expect(rescanned.source?.kind === "local" && rescanned.source.pendingFingerprint).toBeFalsy();
    expect(rescanned.analyzedAt).toBeNull();
  });

  it("reassigns duplicate groups after a member changes and excludes it until rescan", async () => {
    const home = await tempDir("local-analyze-duplicates-home-");
    const volume = await tempDir("local-analyze-duplicates-volume-");
    process.env.ARCHIVE_HOME = home;
    const sourceDir = join(volume, "photos");
    await mkdir(join(sourceDir, "a"), { recursive: true });
    await mkdir(join(sourceDir, "b"), { recursive: true });
    const fileName = "IMG_20250412_143022.jpg";
    const original = await sharp({ create: { width: 8, height: 6, channels: 3, background: "#2277aa" } }).jpeg().toBuffer();
    await writeFile(join(sourceDir, "a", fileName), original);
    await writeFile(join(sourceDir, "b", fileName), original);
    const source = await registerSource({ volumeRoot: volume, relativeDir: "photos", label: "Duplicate fixture" });
    await runLocalScan({ sourceId: source.sourceId, label: source.label, rootPath: sourceDir }, () => {});

    const before = Object.values((await loadLocalShard(source.sourceId, "2025-04")).photos);
    expect(before).toHaveLength(2);
    expect(before.every((photo) => photo.duplicateGroupId !== null)).toBe(true);
    const representative = before.find((photo) => photo.isDuplicateRepresentative)!;
    const relativePath = representative.source?.kind === "local" ? representative.source.relativePath : "";
    const changedPath = join(sourceDir, ...relativePath.split("/"));
    await writeFile(
      changedPath,
      await sharp({ create: { width: 8, height: 6, channels: 3, background: "#aa3322" } }).jpeg().toBuffer(),
    );

    let calls = 0;
    const result = await runLocalAnalyze(
      { sourceId: source.sourceId },
      () => {},
      undefined,
      {
        provider: {
          async captionPhoto() {
            calls++;
            throw new Error("changed duplicate must not reach the provider");
          },
        },
        assertGazetteerReady: async () => {},
      },
    );

    const after = Object.values((await loadLocalShard(source.sourceId, "2025-04")).photos);
    expect(result.stale).toBe(1);
    expect(calls).toBe(0);
    expect(after.every((photo) => photo.duplicateGroupId === null)).toBe(true);
    const pending = after.find((photo) => photo.source?.kind === "local" && photo.source.pendingFingerprint);
    expect(pending?.source?.kind === "local" && pending.source.pendingFingerprint).toMatch(/^sha256:/);
    await expect(planLocalAnalyze({ sourceId: source.sourceId })).resolves.toMatchObject({ total: 1 });
  });

  it("runs local caption calls concurrently and keeps every result in the shard", async () => {
    const home = await tempDir("local-analyze-parallel-home-");
    const volume = await tempDir("local-analyze-parallel-volume-");
    process.env.ARCHIVE_HOME = home;
    const sourceDir = join(volume, "photos");
    await mkdir(sourceDir);
    for (let i = 0; i < 4; i++) {
      await writeFile(
        join(sourceDir, `IMG_20250412_1430${i}0.jpg`),
        await sharp({
          create: { width: 8, height: 6, channels: 3, background: { r: 30 + i * 50, g: 80, b: 160 } },
        }).jpeg().toBuffer(),
      );
    }
    const source = await registerSource({ volumeRoot: volume, relativeDir: "photos", label: "Parallel fixture" });
    await runLocalScan({ sourceId: source.sourceId, label: source.label, rootPath: sourceDir }, () => {});
    await expect(planLocalAnalyze({ sourceId: source.sourceId })).resolves.toMatchObject({ total: 4 });

    let calls = 0;
    let active = 0;
    let maxActive = 0;
    const provider: Pick<AiProvider, "captionPhoto"> = {
      async captionPhoto() {
        const current = ++calls;
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 50));
        active--;
        return {
          contentType: "scene",
          caption: `Caption ${current}`,
          tags: ["parallel"],
          extractedText: null,
          notable: false,
        };
      },
    };
    const progress: number[] = [];
    const result = await runLocalAnalyze(
      { sourceId: source.sourceId },
      (update) => {
        if (update.done !== undefined) progress.push(update.done);
      },
      undefined,
      { provider, assertGazetteerReady: async () => {}, concurrency: 2 },
    );

    expect(maxActive).toBe(2);
    expect(calls).toBe(4);
    expect(result.analyzed).toBe(4);
    expect(progress.at(-1)).toBe(4);
    const shard = await loadLocalShard(source.sourceId, "2025-04");
    const photos = Object.values(shard.photos);
    expect(photos).toHaveLength(4);
    expect(photos.every((photo) => photo.analyzedAt && photo.caption?.startsWith("Caption "))).toBe(true);
    expect(new Set(photos.map((photo) => photo.caption)).size).toBe(4);
    expect((await loadLocalIndex(source.sourceId)).months[0].analyzedCount).toBe(4);
  });

  it("sends several local photos in one captionPhotos request when the provider batches", async () => {
    const home = await tempDir("local-analyze-batch-home-");
    const volume = await tempDir("local-analyze-batch-volume-");
    process.env.ARCHIVE_HOME = home;
    const sourceDir = join(volume, "photos");
    await mkdir(sourceDir);
    for (let i = 0; i < 4; i++) {
      await writeFile(
        join(sourceDir, `IMG_20250412_1430${i}0.jpg`),
        await sharp({
          create: { width: 8, height: 6, channels: 3, background: { r: 30 + i * 50, g: 80, b: 160 } },
        }).jpeg().toBuffer(),
      );
    }
    const source = await registerSource({ volumeRoot: volume, relativeDir: "photos", label: "Batch fixture" });
    await runLocalScan({ sourceId: source.sourceId, label: source.label, rootPath: sourceDir }, () => {});
    await expect(planLocalAnalyze({ sourceId: source.sourceId })).resolves.toMatchObject({ total: 4 });

    const batchSizes: number[] = [];
    let batchCalls = 0;
    let singleCalls = 0;
    const provider: Pick<AiProvider, "captionPhoto"> & { captionPhotos: NonNullable<AiProvider["captionPhotos"]>; batchSize: number } = {
      async captionPhoto() {
        singleCalls++;
        throw new Error("single path must not run when captionPhotos is available");
      },
      async captionPhotos(inputs) {
        const n = ++batchCalls;
        batchSizes.push(inputs.length);
        await new Promise((resolve) => setTimeout(resolve, 30));
        return inputs.map((_, i) => ({
          contentType: "scene" as const,
          caption: `Batch ${n}-${i}`,
          tags: ["batch"],
          extractedText: null,
          notable: false,
        }));
      },
      batchSize: 2,
    };
    const result = await runLocalAnalyze(
      { sourceId: source.sourceId },
      () => {},
      undefined,
      { provider, assertGazetteerReady: async () => {}, concurrency: 2 },
    );

    expect(singleCalls).toBe(0);
    expect(batchSizes.sort()).toEqual([2, 2]);
    expect(result.analyzed).toBe(4);
    const shard = await loadLocalShard(source.sourceId, "2025-04");
    const photos = Object.values(shard.photos);
    expect(photos).toHaveLength(4);
    expect(photos.every((photo) => photo.analyzedAt && /^Batch [12]-\d$/.test(photo.caption ?? ""))).toBe(true);
    expect(new Set(photos.map((photo) => photo.caption)).size).toBe(4);
  });

  it("aborts the in-flight caption request and finishes promptly when cancelled", async () => {
    const { source } = await prepareArchive();
    const controller = new AbortController();
    let receivedSignal: AbortSignal | undefined;
    let started = 0;
    const startedAt = Date.now();
    const result = await runLocalAnalyze(
      { sourceId: source.sourceId },
      () => {},
      controller.signal,
      {
        provider: {
          async captionPhoto() {
            throw new Error("single path must not run");
          },
          async captionPhotos(_inputs, signal) {
            started++;
            receivedSignal = signal;
            setTimeout(() => controller.abort(), 25);
            return new Promise((_resolve, reject) => {
              signal?.addEventListener("abort", () => reject(new Error("aborted by user")), { once: true });
            });
          },
          batchSize: 6,
        },
        assertGazetteerReady: async () => {},
        concurrency: 2,
      },
    );
    expect(started).toBe(1);
    expect(receivedSignal?.aborted).toBe(true);
    expect(result.analyzed).toBe(0);
    expect(result.failed).toBe(0);
    expect(Date.now() - startedAt).toBeLessThan(1000);
  });
});
