import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fingerprintFile, fingerprintVideoFile } from "../src/localFingerprint.js";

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

  it("samples the first and last MiB of large videos plus size and detects edge changes", async () => {
    const dir = await tempDir();
    const file = join(dir, "clip.avi");
    const body = Buffer.alloc(3 * 1024 * 1024 + 17, 7);
    await writeFile(file, body);
    const first = await fingerprintVideoFile(file);
    expect(first).toMatch(/^video-sha256:/);

    // A same-size change in the middle is not read by the sampled scheme.
    const middle = Buffer.from(body);
    middle[1.5 * 1024 * 1024] = 9;
    await writeFile(file, middle);
    expect(await fingerprintVideoFile(file)).toBe(first);

    // Changing the head, tail or size changes the fingerprint.
    const head = Buffer.from(body);
    head[10] = 9;
    await writeFile(file, head);
    expect(await fingerprintVideoFile(file)).not.toBe(first);

    const tail = Buffer.from(body);
    tail[tail.length - 10] = 9;
    await writeFile(file, tail);
    expect(await fingerprintVideoFile(file)).not.toBe(first);

    await writeFile(file, Buffer.concat([body, Buffer.from("x")]));
    expect(await fingerprintVideoFile(file)).not.toBe(first);
  });

  it("reads short videos whole so any middle change is detected", async () => {
    const dir = await tempDir();
    const file = join(dir, "short.mp4");
    await writeFile(file, "aaaaaaaaaa");
    const before = await fingerprintVideoFile(file);
    await writeFile(file, "aaaabaaaaa");
    expect(await fingerprintVideoFile(file)).not.toBe(before);
  });
});
