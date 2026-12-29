import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dataDir, dataFile } from "../src/paths.js";
import { env } from "../src/env.js";
import { readSavedEnv, saveConfig } from "../src/configStore.js";
import { adoptPhotosFolderFromArchive, inferPhotosFolderFromPaths } from "../src/archivePhotosFolder.js";

const originalLive = process.env.ALLOW_LIVE_ONEDRIVE;

async function writeArchive(paths: string[]): Promise<void> {
  await mkdir(dataFile("photos"), { recursive: true });
  const photos: Record<string, { oneDrivePath: string }> = {};
  paths.forEach((oneDrivePath, i) => {
    photos[`photo-${i}`] = { oneDrivePath };
  });
  await writeFile(
    dataFile("index.json"),
    JSON.stringify({
      schemaVersion: 14,
      generatedAt: "",
      months: [{ month: "2025-01", label: "January 2025", photoCount: paths.length, representativeCount: 0, analyzedCount: 0, coverPhotoId: null }],
      sections: [],
    }),
  );
  await writeFile(dataFile("photos", "2025-01.json"), JSON.stringify({ month: "2025-01", generatedAt: "", photos }));
}

function graphJson(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

afterEach(async () => {
  vi.unstubAllGlobals();
  if (originalLive === undefined) delete process.env.ALLOW_LIVE_ONEDRIVE;
  else process.env.ALLOW_LIVE_ONEDRIVE = originalLive;
  await saveConfig({ ONEDRIVE_PHOTOS_FOLDER: null });
  await rm(dataDir(), { recursive: true, force: true });
});

describe("inferPhotosFolderFromPaths", () => {
  it("strips year/month folders under a nested library root", () => {
    expect(
      inferPhotosFolderFromPaths([
        "图片/本机照片/2015/IMG_1.jpg",
        "图片/本机照片/2016/01/IMG_2.jpg",
        "图片/本机照片/loose.jpg",
      ]),
    ).toBe("图片/本机照片");
  });

  it("handles flat yyyy-mm folders and loose files at the root", () => {
    expect(inferPhotosFolderFromPaths(["Travel/2025-04/a.jpg", "Travel/2025-05/b.jpg"])).toBe("Travel");
    expect(inferPhotosFolderFromPaths(["Travel/a.jpg", "Travel/b.jpg"])).toBe("Travel");
  });

  it("removes a trailing date folder when every sample happens to share it", () => {
    expect(inferPhotosFolderFromPaths(["Travel/2025/04/a.jpg", "Travel/2025/04/b.jpg"])).toBe("Travel");
    expect(inferPhotosFolderFromPaths(["Travel/2025/a.jpg"])).toBe("Travel");
  });

  it("returns null when paths do not share a root or contain no folder", () => {
    expect(inferPhotosFolderFromPaths(["One/2025/a.jpg", "Two/2025/b.jpg"])).toBeNull();
    expect(inferPhotosFolderFromPaths(["a.jpg"])).toBeNull();
    expect(inferPhotosFolderFromPaths([])).toBeNull();
  });
});

describe("adoptPhotosFolderFromArchive", () => {
  it("saves the archive root when the configured default folder is missing", async () => {
    process.env.ALLOW_LIVE_ONEDRIVE = "1";
    expect(env.photosFolder).toBe("Pictures/Travel");
    await writeArchive(["图片/本机照片/2015/IMG_1.jpg", "图片/本机照片/2016/IMG_2.jpg"]);
    const requested: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL) => {
        const url = decodeURIComponent(String(input));
        requested.push(url);
        if (url.includes("/me/drive/root:/Pictures/Travel:/children")) {
          return graphJson({ error: { code: "itemNotFound", message: "not found" } }, 404);
        }
        if (url.includes("/me/drive/root:/图片/本机照片:/children")) return graphJson({ value: [] });
        return graphJson({ error: { code: "itemNotFound", message: "not found" } }, 404);
      }),
    );

    const adopted = await adoptPhotosFolderFromArchive("tok");

    expect(adopted).toBe("图片/本机照片");
    expect(env.photosFolder).toBe("图片/本机照片");
    expect((await readSavedEnv()).ONEDRIVE_PHOTOS_FOLDER).toBe("图片/本机照片");
    expect(requested.some((url) => url.includes("Pictures/Travel"))).toBe(true);
    expect(requested.some((url) => url.includes("图片/本机照片"))).toBe(true);
  });

  it("leaves an existing configured folder alone", async () => {
    process.env.ALLOW_LIVE_ONEDRIVE = "1";
    await saveConfig({ ONEDRIVE_PHOTOS_FOLDER: "Travel" });
    await writeArchive(["Other/2025/a.jpg"]);
    const requested: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL) => {
        const url = decodeURIComponent(String(input));
        requested.push(url);
        if (url.includes("/me/drive/root:/Travel:/children")) return graphJson({ value: [] });
        return graphJson({ error: { code: "itemNotFound", message: "not found" } }, 404);
      }),
    );

    const adopted = await adoptPhotosFolderFromArchive("tok");

    expect(adopted).toBeNull();
    expect(env.photosFolder).toBe("Travel");
    expect(requested).toHaveLength(1);
  });

  it("does not save a candidate that OneDrive rejects", async () => {
    process.env.ALLOW_LIVE_ONEDRIVE = "1";
    await writeArchive(["Ghost/2025/a.jpg"]);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => graphJson({ error: { code: "itemNotFound", message: "not found" } }, 404)),
    );

    const adopted = await adoptPhotosFolderFromArchive("tok");

    expect(adopted).toBeNull();
    expect(env.photosFolder).toBe("Pictures/Travel");
    expect((await readSavedEnv()).ONEDRIVE_PHOTOS_FOLDER).toBeUndefined();
  });
});
