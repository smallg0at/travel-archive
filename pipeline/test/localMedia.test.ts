import { afterEach, describe, expect, it } from "vitest";
import { lstat, mkdtemp, mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseLocalPhotoId, resolveLocalPhotoFile } from "../src/localMedia.js";
import { registerSource } from "../src/localSources.js";

const dirs: string[] = [];
const previousHome = process.env.ARCHIVE_HOME;

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  if (previousHome === undefined) delete process.env.ARCHIVE_HOME;
  else process.env.ARCHIVE_HOME = previousHome;
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("parseLocalPhotoId", () => {
  it("keeps a canonical relative path and refuses path syntax", () => {
    expect(parseLocalPhotoId("local:local-abcdefgh:DCIM/photos/IMG_1.jpg")).toEqual({
      kind: "local",
      sourceId: "local-abcdefgh",
      relativePath: "DCIM/photos/IMG_1.jpg",
    });
    expect(parseLocalPhotoId("local:local-abcdefgh:../outside.jpg").kind).toBe("invalid");
    expect(parseLocalPhotoId("local:local-abcdefgh:C:/outside.jpg").kind).toBe("invalid");
    expect(parseLocalPhotoId("cloud-id")).toEqual({ kind: "not-local" });
  });
});

describe("resolveLocalPhotoFile", () => {
  it("resolves only a file inside the registered marker directory", async () => {
    const home = await tempDir("local-media-home-");
    const volume = await tempDir("local-media-volume-");
    process.env.ARCHIVE_HOME = home;
    const sourceDir = join(volume, "DCIM", "photos");
    await mkdir(sourceDir, { recursive: true });
    const photoPath = join(sourceDir, "IMG_20250412_143022.jpg");
    await writeFile(photoPath, "fixture");
    const source = await registerSource({
      volumeRoot: volume,
      relativeDir: "DCIM/photos",
      label: "Fixture source",
    });

    await expect(
      resolveLocalPhotoFile(`local:${source.sourceId}:IMG_20250412_143022.jpg`, { volumeRoots: [volume] }),
    ).resolves.toMatchObject({
      kind: "file",
      sourceId: source.sourceId,
      label: "Fixture source",
      path: await realpath(photoPath),
    });
  });

  it("returns an explicit missing state for a deleted file", async () => {
    const home = await tempDir("local-media-home-");
    const volume = await tempDir("local-media-volume-");
    process.env.ARCHIVE_HOME = home;
    const sourceDir = join(volume, "photos");
    await mkdir(sourceDir);
    const source = await registerSource({ volumeRoot: volume, relativeDir: "photos", label: "Fixture source" });

    await expect(
      resolveLocalPhotoFile(`local:${source.sourceId}:missing.jpg`, { volumeRoots: [volume] }),
    ).resolves.toMatchObject({ kind: "missing", label: "Fixture source" });
  });

  it("refuses a symlinked file even when its ID is syntactically valid", async (context) => {
    const home = await tempDir("local-media-home-");
    const volume = await tempDir("local-media-volume-");
    const outside = await tempDir("local-media-outside-");
    process.env.ARCHIVE_HOME = home;
    const sourceDir = join(volume, "photos");
    await mkdir(sourceDir);
    const target = join(outside, "secret.jpg");
    await writeFile(target, "outside");
    try {
      await symlink(target, join(sourceDir, "linked.jpg"), process.platform === "win32" ? "file" : "file");
    } catch {
      context.skip();
      return;
    }
    const source = await registerSource({ volumeRoot: volume, relativeDir: "photos", label: "Fixture source" });

    const result = await resolveLocalPhotoFile(`local:${source.sourceId}:linked.jpg`, { volumeRoots: [volume] });
    expect(result.kind).toBe("invalid");
    expect(await lstat(join(sourceDir, "linked.jpg")).then((stat) => stat.isSymbolicLink())).toBe(true);
  });
});
