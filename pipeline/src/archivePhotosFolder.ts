import { readFile } from "node:fs/promises";
import type { ArchiveIndexFile } from "@travel-archive/shared";
import { dataFile } from "./paths.js";
import { env } from "./env.js";
import { saveConfig } from "./configStore.js";
import { GraphError, listFolderFileNames } from "./graph.js";

const YEAR_FOLDER = /^\d{4}$/;
const MONTH_FOLDER = /^(0[1-9]|1[0-2])$/;
const FLAT_MONTH_FOLDER = /^\d{4}-(0[1-9]|1[0-2])$/;

/**
 * Infers the configured OneDrive photo root from the paths saved in archive
 * shards. Every photo sits below the same root, so the common folder prefix is
 * that root; when every sample happens to sit in a single year or month, the
 * trailing date folders are stripped so the result is still the library root.
 */
export function inferPhotosFolderFromPaths(paths: Iterable<string>): string | null {
  let common: string[] | null = null;
  let seen = 0;
  for (const raw of paths) {
    if (typeof raw !== "string" || !raw.trim()) continue;
    const parts = raw.replace(/\\/g, "/").split("/").filter(Boolean);
    if (parts.length < 2) continue;
    const folder = parts.slice(0, -1);
    if (folder.some((part) => part === "." || part === "..")) continue;
    seen++;
    if (common === null) {
      common = [...folder];
      continue;
    }
    let i = 0;
    while (i < common.length && i < folder.length && common[i] === folder[i]) i++;
    common = common.slice(0, i);
    if (common.length === 0) return null;
  }
  if (!common || seen === 0) return null;

  while (common.length > 1) {
    const last = common[common.length - 1];
    const previous = common[common.length - 2];
    if (
      YEAR_FOLDER.test(last) ||
      FLAT_MONTH_FOLDER.test(last) ||
      (YEAR_FOLDER.test(previous) && MONTH_FOLDER.test(last))
    ) {
      common.pop();
    } else {
      break;
    }
  }
  return common.length ? common.join("/") : null;
}

async function archivedPhotoPaths(): Promise<string[]> {
  let index: ArchiveIndexFile;
  try {
    index = JSON.parse(await readFile(dataFile("index.json"), "utf-8")) as ArchiveIndexFile;
  } catch {
    return [];
  }
  if (!Array.isArray(index.months)) return [];
  const paths: string[] = [];
  for (const month of index.months) {
    if (!month || !FLAT_MONTH_FOLDER.test(month.month)) continue;
    try {
      const shard = JSON.parse(await readFile(dataFile("photos", `${month.month}.json`), "utf-8")) as {
        photos?: Record<string, { oneDrivePath?: unknown }>;
      };
      for (const photo of Object.values(shard.photos ?? {})) {
        if (typeof photo?.oneDrivePath === "string") paths.push(photo.oneDrivePath);
      }
    } catch {
      // A missing shard does not invalidate the paths from the others.
    }
  }
  return paths;
}

/**
 * After an explicit sync, gives a fresh machine the real OneDrive photo root
 * recorded by the archive instead of leaving it stuck on the default
 * `Pictures/Travel`. Never replaces a configured folder that still exists.
 */
export async function adoptPhotosFolderFromArchive(token: string): Promise<string | null> {
  const candidate = inferPhotosFolderFromPaths(await archivedPhotoPaths());
  if (!candidate) return null;
  const current = env.photosFolder.replace(/^\/+|\/+$/g, "");
  if (candidate === current) return null;

  try {
    await listFolderFileNames(token, env.photosFolder);
    return null;
  } catch (error) {
    if (!(error instanceof GraphError && error.status === 404)) return null;
  }
  try {
    await listFolderFileNames(token, candidate);
  } catch {
    return null;
  }
  await saveConfig({ ONEDRIVE_PHOTOS_FOLDER: candidate });
  return env.photosFolder === candidate ? candidate : null;
}
