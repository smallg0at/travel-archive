import { afterEach, describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadLocalIndex, loadLocalShard, saveLocalShard } from "../src/localArchiveStore.js";
import { readThumb, writeThumb } from "../src/thumbStore.js";
import { runLocalScan } from "../src/jobs/localScan.js";

const dirs: string[] = [];
const previousHome = process.env.ARCHIVE_HOME;

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

async function addPhoto(root: string, text = "fixture image bytes"): Promise<string> {
  const monthDir = join(root, "2025-04");
  await mkdir(monthDir, { recursive: true });
  const file = join(monthDir, "IMG_20250412_143022.jpg");
  await writeFile(file, text);
  return file;
}

async function scan(rootPath: string, sourceId = "source-1") {
  return (await runLocalScan({ sourceId, label: "fixture source", rootPath }, () => {})).result;
}

afterEach(async () => {
  if (previousHome === undefined) delete process.env.ARCHIVE_HOME;
  else process.env.ARCHIVE_HOME = previousHome;
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("runLocalScan", () => {
  it("writes local shards and index without creating shared archive files", async () => {
    const home = await tempDir("local-scan-home-");
    const root = await tempDir("local-scan-source-");
    process.env.ARCHIVE_HOME = home;
    await addPhoto(root);

    const result = await scan(root, "source-1");
    const index = await loadLocalIndex("source-1");
    const shard = await loadLocalShard("source-1", "2025-04");

    expect(result).toMatchObject({ scanned: 1, indexed: 1 });
    expect(index.months.map((month) => month.month)).toEqual(["2025-04"]);
    expect(Object.keys(shard.photos)).toEqual(["local:source-1:2025-04/IMG_20250412_143022.jpg"]);
    expect(existsSync(join(home, "data", "index.json"))).toBe(false);
    expect(existsSync(join(home, "data", "photos"))).toBe(false);
  });

  it("preserves analysis when the source file fingerprint is unchanged", async () => {
    const home = await tempDir("local-scan-home-");
    const root = await tempDir("local-scan-source-");
    process.env.ARCHIVE_HOME = home;
    await addPhoto(root);
    await scan(root, "source-1");

    const shard = await loadLocalShard("source-1", "2025-04");
    const photo = Object.values(shard.photos)[0];
    photo.caption = "Existing caption";
    photo.analyzedAt = "2025-04-15T00:00:00.000Z";
    await saveLocalShard("source-1", shard);

    await scan(root, "source-1");

    const rescanned = Object.values((await loadLocalShard("source-1", "2025-04")).photos)[0];
    expect(rescanned.caption).toBe("Existing caption");
    expect(rescanned.analyzedAt).toBe("2025-04-15T00:00:00.000Z");
  });

  it("clears analysis when content changes at the same path", async () => {
    const home = await tempDir("local-scan-home-");
    const root = await tempDir("local-scan-source-");
    process.env.ARCHIVE_HOME = home;
    const file = await addPhoto(root, "first");
    await scan(root, "source-1");

    const shard = await loadLocalShard("source-1", "2025-04");
    const photo = Object.values(shard.photos)[0];
    photo.caption = "Stale caption";
    photo.analyzedAt = "2025-04-15T00:00:00.000Z";
    await saveLocalShard("source-1", shard);
    await writeThumb("large", photo.id, Buffer.from("stale thumbnail"));
    await writeThumb("large", photo.id, Buffer.from("stale resized thumbnail"), 1920);
    await writeFile(file, "other");

    await scan(root, "source-1");

    const rescanned = Object.values((await loadLocalShard("source-1", "2025-04")).photos)[0];
    expect(rescanned.caption).toBeNull();
    expect(rescanned.analyzedAt).toBeNull();
    expect(await readThumb("large", photo.id)).toBeNull();
    expect(await readThumb("large", photo.id, 1920)).toBeNull();
  });

  it("does not rewrite an unchanged shard on a second incremental scan", async () => {
    const home = await tempDir("local-scan-home-");
    const root = await tempDir("local-scan-source-");
    process.env.ARCHIVE_HOME = home;
    await addPhoto(root);
    const run = () =>
      runLocalScan(
        { sourceId: "source-1", label: "fixture source", rootPath: root, mode: "incremental" },
        () => {},
      );
    await run();
    const first = await loadLocalShard("source-1", "2025-04");
    const generatedAt = first.generatedAt;
    await new Promise((resolve) => setTimeout(resolve, 20));
    await run();
    const second = await loadLocalShard("source-1", "2025-04");
    expect(second.generatedAt).toBe(generatedAt);
    const photo = Object.values(second.photos)[0];
    expect(photo.source?.kind).toBe("local");
    if (photo.source?.kind === "local") expect(photo.source.fileMtimeMs).toBeTypeOf("number");
  });

  it("keeps indexed records when an online source is empty", async () => {
    const home = await tempDir("local-scan-home-");
    const root = await tempDir("local-scan-source-");
    process.env.ARCHIVE_HOME = home;
    const file = await addPhoto(root);
    await scan(root, "source-1");
    await rm(file);

    await scan(root, "source-1");

    expect(Object.keys((await loadLocalShard("source-1", "2025-04")).photos)).toHaveLength(1);
  });

  it("keeps records under ignored folders while pruning the scanned portion", async () => {
    const home = await tempDir("local-scan-home-");
    const root = await tempDir("local-scan-source-");
    process.env.ARCHIVE_HOME = home;
    await addPhoto(root);
    const otherMonth = join(root, "2025-05");
    await mkdir(otherMonth);
    await writeFile(join(otherMonth, "IMG_20250512_143022.jpg"), "another local photo");
    await scan(root, "source-1");

    await rm(join(root, "2025-04", "IMG_20250412_143022.jpg"));
    const result = await runLocalScan(
      { sourceId: "source-1", label: "fixture source", rootPath: root, ignore: (path) => path === "2025-04" },
      () => {},
    );

    expect(result.result.scanned).toBe(1);
    expect(Object.keys((await loadLocalShard("source-1", "2025-04")).photos)).toHaveLength(1);
    expect(Object.keys((await loadLocalShard("source-1", "2025-05")).photos)).toHaveLength(1);
  });

  it("does not collapse identical photos from different sources into one duplicate group", async () => {
    const home = await tempDir("local-scan-home-");
    const firstRoot = await tempDir("local-scan-source-a-");
    const secondRoot = await tempDir("local-scan-source-b-");
    process.env.ARCHIVE_HOME = home;
    await addPhoto(firstRoot, "identical media bytes");
    await addPhoto(secondRoot, "identical media bytes");

    await scan(firstRoot, "source-a");
    await scan(secondRoot, "source-b");

    const sourceAPhotos = Object.values((await loadLocalShard("source-a", "2025-04")).photos);
    const sourceBPhotos = Object.values((await loadLocalShard("source-b", "2025-04")).photos);
    expect(sourceAPhotos).toHaveLength(1);
    expect(sourceBPhotos).toHaveLength(1);
    expect(sourceAPhotos[0].source?.kind === "local" && sourceAPhotos[0].source.sourceId).toBe("source-a");
    expect(sourceBPhotos[0].source?.kind === "local" && sourceBPhotos[0].source.sourceId).toBe("source-b");
    expect([...sourceAPhotos, ...sourceBPhotos].every((photo) => photo.duplicateGroupId === null)).toBe(true);
  });
});
