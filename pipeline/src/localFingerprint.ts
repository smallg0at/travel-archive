import { createReadStream } from "node:fs";
import { createHash } from "node:crypto";
import { open } from "node:fs/promises";

const VIDEO_SAMPLE_BYTES = 1024 * 1024;

/**
 * Hashes file contents without loading the complete media into memory.
 *
 * This is deliberately stronger than `size + mtime`: a file can be replaced
 * in place while preserving both. Callers must resolve and validate the path
 * against a registered source before opening it.
 */
export async function fingerprintFile(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  return `sha256:${hash.digest("hex")}`;
}

async function readExact(handle: Awaited<ReturnType<typeof open>>, buffer: Buffer, position: number): Promise<void> {
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, position + offset);
    if (bytesRead === 0) throw new Error("unexpected end of file while fingerprinting");
    offset += bytesRead;
  }
}

/**
 * Video identity: file size plus SHA-256 of the first and last 1 MiB.
 *
 * Videos are the largest files on a camera card and their blocks are the slow
 * part of a rescan. Sampling both ends plus the exact size catches normal
 * edits, renames and truncations without reading the middle of a multi-GB
 * file. Files up to 2 MiB are read whole, so for them this is the full hash.
 * The `video-sha256:` prefix keeps the scheme distinguishable from legacy
 * full-file `sha256:` records.
 */
export async function fingerprintVideoFile(filePath: string): Promise<string> {
  const handle = await open(filePath, "r");
  try {
    const { size } = await handle.stat();
    const hash = createHash("sha256");
    hash.update(`size:${size}\0`);
    if (size <= VIDEO_SAMPLE_BYTES * 2) {
      const buffer = Buffer.alloc(size);
      if (size > 0) await readExact(handle, buffer, 0);
      hash.update(buffer);
    } else {
      const head = Buffer.alloc(VIDEO_SAMPLE_BYTES);
      const tail = Buffer.alloc(VIDEO_SAMPLE_BYTES);
      await readExact(handle, head, 0);
      await readExact(handle, tail, size - VIDEO_SAMPLE_BYTES);
      hash.update(head);
      hash.update(tail);
    }
    return `video-sha256:${hash.digest("hex")}`;
  } finally {
    await handle.close();
  }
}

/**
 * Picks the algorithm that matches the record already on disk. Legacy records
 * keep their full-file `sha256:` identity once verified, so upgrading does
 * not throw away captions and analysis just because the scheme changed.
 */
export async function fingerprintVideoLike(filePath: string, existing: string | undefined): Promise<string> {
  if (existing && !existing.startsWith("video-sha256:")) return fingerprintFile(filePath);
  return fingerprintVideoFile(filePath);
}

/** Fingerprints the exact in-memory bytes that will be sent for analysis. */
export function fingerprintBytes(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}
