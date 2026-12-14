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
    const shard = await loadLocalShard("2025-04");
    const photo = Object.values(shard.photos)[0];

    expect(result.analyzed).toBe(1);
    expect(calls).toBe(1);
    expect(received?.mediaType).toBe("image/jpeg");
    expect(received?.imageBase64.length).toBeGreaterThan(0);
    expect(photo.caption).toBe("A test image");
    expect(photo.analyzedAt).toBeTruthy();
    expect(await loadLocalSearchIndex()).toMatchObject({ idPrefix: "", photos: [[photo.id, "2025-04-12", "a test image", "test"]] });
    expect((await loadLocalIndex()).months[0].analyzedCount).toBe(1);
    expect(await import("node:fs").then(({ existsSync }) => existsSync(join(home, "data", "index.json")))).toBe(false);
    expect(await import("node:fs").then(({ existsSync }) => existsSync(join(home, "data", "search.json")))).toBe(false);
  });

  it("clears stale local descriptions and refuses to send changed bytes to the provider", async () => {
    const { source, photoPath } = await prepareArchive();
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

    const current = Object.values((await loadLocalShard("2025-04")).photos)[0];
    expect(result.stale).toBe(1);
    expect(calls).toBe(0);
    expect(current.caption).toBeNull();
    expect(current.analyzedAt).toBeNull();
  });
});
