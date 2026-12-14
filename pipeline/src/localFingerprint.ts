import { createReadStream } from "node:fs";
import { createHash } from "node:crypto";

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

/** Fingerprints the exact in-memory bytes that will be sent for analysis. */
export function fingerprintBytes(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}
