import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fingerprintFile } from "../src/localFingerprint.js";

const dirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "local-fingerprint-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("fingerprintFile", () => {
  it("detects an in-place replacement with the same byte length", async () => {
    const file = join(await tempDir(), "photo.jpg");
    await writeFile(file, "first");
    const before = await fingerprintFile(file);

    await writeFile(file, "other");

    expect(await fingerprintFile(file)).not.toBe(before);
  });

  it("returns the same fingerprint for identical contents", async () => {
    const dir = await tempDir();
    const first = join(dir, "first.jpg");
    const second = join(dir, "second.jpg");
    await writeFile(first, "same bytes");
    await writeFile(second, "same bytes");

    expect(await fingerprintFile(first)).toBe(await fingerprintFile(second));
  });
});
