import { createHash } from "node:crypto";
import { dataFile } from "./paths.js";
import { writeFileAtomic } from "./atomicWrite.js";
import { isSourceId } from "./localSources.js";
import { readFile } from "node:fs/promises";

/**
 * Per-source baseline of the last content known to be identical in the host
 * store and the source-side `.travel-archive` mirror.
 *
 * Lives beside the host source store (`data/local/sources/<id>/.mirror-sync.json`)
 * and is deliberately never mirrored itself. A file whose content differs from
 * the baseline on only one side can be copied over safely; one that differs on
 * both sides is a conflict and is never overwritten without an explicit choice.
 */
export const MIRROR_BASELINE_FILE = ".mirror-sync.json";

interface MirrorBaselineFile {
  version: 1;
  files: Record<string, string>;
}

const chains = new Map<string, Promise<unknown>>();

function baselinePath(sourceId: string): string {
  if (!isSourceId(sourceId)) throw new Error(`Invalid local source id ${JSON.stringify(sourceId)}`);
  return dataFile("local", "sources", sourceId, MIRROR_BASELINE_FILE);
}

export function hashMirrorText(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export async function readMirrorBaseline(sourceId: string): Promise<Record<string, string>> {
  let text: string;
  try {
    text = await readFile(baselinePath(sourceId), "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    return {};
  }
  try {
    const parsed = JSON.parse(text) as Partial<MirrorBaselineFile>;
    if (!parsed || parsed.version !== 1 || !parsed.files || typeof parsed.files !== "object" || Array.isArray(parsed.files)) {
      return {};
    }
    const files: Record<string, string> = {};
    for (const [rel, hash] of Object.entries(parsed.files)) {
      if (typeof hash === "string" && /^[0-9a-f]{64}$/.test(hash) && isSafeMirrorRelative(rel)) files[rel] = hash;
    }
    return files;
  } catch {
    return {};
  }
}

function isSafeMirrorRelative(rel: string): boolean {
  if (!rel || rel.startsWith("/") || rel.includes("\\") || rel.endsWith("/")) return false;
  return rel.split("/").every((segment) => {
    if (!segment || segment === "." || segment === ".." || segment.startsWith(".") || /[:]/.test(segment)) return false;
    return true;
  });
}

/**
 * Read-merge-write baseline updates. Kept per source so parallel shard saves
 * cannot drop one another's hashes. Never mirrored; callers normally swallow
 * failures because the mirror itself has already been written.
 */
export function updateMirrorBaseline(
  sourceId: string,
  updates: Record<string, string | null>,
): Promise<void> {
  const previous = chains.get(sourceId) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(async () => {
    if (!isSourceId(sourceId)) return;
    const files = await readMirrorBaseline(sourceId);
    let changed = false;
    for (const [rel, hash] of Object.entries(updates)) {
      if (!isSafeMirrorRelative(rel)) continue;
      if (hash === null) {
        if (rel in files) {
          delete files[rel];
          changed = true;
        }
      } else if (files[rel] !== hash) {
        files[rel] = hash;
        changed = true;
      }
    }
    if (!changed) return;
    const body = JSON.stringify({ version: 1, files } satisfies MirrorBaselineFile, null, 2);
    await writeFileAtomic(baselinePath(sourceId), body);
  });
  chains.set(sourceId, next);
  return next;
}
