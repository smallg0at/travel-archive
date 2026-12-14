import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractExifFile } from "../src/exif.js";

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("extractExifFile", () => {
  it("accepts a path and degrades cleanly when the file has no EXIF", async () => {
    const dir = await mkdtemp(join(tmpdir(), "exif-file-"));
    dirs.push(dir);
    const file = join(dir, "plain.jpg");
    await writeFile(file, Buffer.alloc(0));

    await expect(extractExifFile(file)).resolves.toEqual({ takenAt: null, gps: null });
  });
});
