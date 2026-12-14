import { afterEach, describe, expect, it } from "vitest";
import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerSource } from "../src/localSources.js";
import { saveLocalIndex, saveLocalSearchIndex, saveLocalShard, saveLocalTranslations } from "../src/localArchiveStore.js";
import { archiveRoutes } from "../src/server/routes/archive.js";
import type { RouteContext } from "../src/server/routes/context.js";
import type { Route } from "../src/server/http.js";

const LOCAL = "127.0.0.1";
const REMOTE = "192.168.1.40";
let home = "";
const previousHome = process.env.ARCHIVE_HOME;

function response() {
  let status = 0;
  let body = "";
  const headers: Record<string, string> = {};
  const res = {
    setHeader: (name: string, value: unknown) => {
      headers[name.toLowerCase()] = String(value);
    },
    writeHead: (code: number) => {
      status = code;
    },
    end: (chunk?: unknown) => {
      body = typeof chunk === "string" ? chunk : String(chunk ?? "");
    },
  } as unknown as ServerResponse;
  return { res, status: () => status, body: () => body, header: (name: string) => headers[name.toLowerCase()] };
}

function routes(): Route[] {
  const ctx = {
    access: { isLocal: (req: IncomingMessage) => req.socket.remoteAddress === LOCAL },
  } as unknown as RouteContext;
  return archiveRoutes(ctx);
}

async function call(path: string, remoteAddress: string) {
  const pathname = new URL(path, "http://localhost").pathname;
  const all = routes();
  const entry = all.find(([pattern, method]) => method === "GET" && pattern.test(pathname));
  if (!entry) throw new Error(`No route for GET ${path}`);
  const [pattern, , handler] = entry;
  const req = { url: path, method: "GET", headers: {}, socket: { remoteAddress } } as unknown as IncomingMessage;
  const result = response();
  await handler(req, result.res, pattern.exec(pathname)?.slice(1) ?? [], {} as RouteContext);
  return { status: result.status(), body: result.body(), headers: result };
}

async function registerTestSource(sourceId: string): Promise<void> {
  const root = join(home, "volumes", sourceId);
  await mkdir(root, { recursive: true });
  await registerSource({ volumeRoot: root, relativeDir: "", label: sourceId, sourceId });
}

afterEach(async () => {
  if (previousHome === undefined) delete process.env.ARCHIVE_HOME;
  else process.env.ARCHIVE_HOME = previousHome;
  if (home) await rm(home, { recursive: true, force: true });
  home = "";
});

describe("local archive read routes", () => {
  it("serves local archive data to the owner and hides every local endpoint from LAN readers", async () => {
    home = await mkdtemp(join(tmpdir(), "local-archive-routes-"));
    process.env.ARCHIVE_HOME = home;
    await registerTestSource("source-a");
    await saveLocalIndex("source-a", {
      schemaVersion: 14,
      generatedAt: new Date().toISOString(),
      months: [],
      sections: [],
    });
    await saveLocalShard("source-a", { month: "2025-04", generatedAt: "", photos: {} });
    await saveLocalSearchIndex("source-a", {
      schemaVersion: 2,
      builtAt: new Date().toISOString(),
      idPrefix: "",
      photos: [],
      days: [],
      trips: [],
    });

    for (const path of [
      "/archive/local/index?source=local:source-a",
      "/archive/local/search?source=local:source-a",
      "/archive/local/shard/2025-04?source=local:source-a",
    ]) {
      const owner = await call(path, LOCAL);
      expect(owner.status, path).toBe(200);
      expect(JSON.parse(owner.body)).toBeTruthy();
      expect(owner.headers.header("cache-control"), path).toBe("no-store");

      const guest = await call(path, REMOTE);
      expect(guest.status, path).toBe(404);
      expect(guest.body).not.toContain("local");
    }

    expect(existsSync(join(home, "data", "index.json"))).toBe(false);
    expect(existsSync(join(home, "data", "search.json"))).toBe(false);
  });

  it("composes owner-only index, shard and search responses without modifying the cloud mirror", async () => {
    home = await mkdtemp(join(tmpdir(), "local-composite-routes-"));
    process.env.ARCHIVE_HOME = home;
    const data = join(home, "data");
    const photosDir = join(data, "photos");
    await mkdir(photosDir, { recursive: true });
    const cloudI18nDir = join(data, "i18n", "zh-Hans", "photos");
    await mkdir(cloudI18nDir, { recursive: true });

    const date = "2025-04-12";
    const cloudPhoto = {
      id: "drive!one",
      fileName: "cloud.jpg",
      oneDrivePath: "2025-04/cloud.jpg",
      takenAt: `${date}T12:00:00.000Z`,
      timeSuspect: false,
      dateSource: "filename",
      width: 10,
      height: 10,
      bytes: 42,
      gps: null,
      gpsSuspect: false,
      contentType: null,
      caption: "cloud caption",
      tags: [],
      extractedText: null,
      notable: false,
      quality: null,
      visibility: null,
      place: null,
      placeNames: null,
      near: null,
      sensitive: null,
      analyzedAt: null,
      duplicateGroupId: null,
      duplicateKind: null,
      isDuplicateRepresentative: true,
      inheritedFrom: null,
      video: null,
    };
    const localPhoto = {
      ...cloudPhoto,
      id: "local:source-a:one",
      fileName: "local.jpg",
      oneDrivePath: "",
      caption: "local caption",
      source: {
        kind: "local",
        sourceId: "source-a",
        relativePath: "local.jpg",
        fingerprint: "sha256:local",
      },
    };
    const cloudDay = {
      date,
      place: "Cloud place",
      summary: "Cloud day",
      photoIds: ["drive!one"],
      note: null,
      summarizedNote: null,
      edits: { summary: "Cloud edit" },
      segments: [],
      summarizedPhotoIds: ["drive!one"],
    };
    const localDay = {
      ...cloudDay,
      place: "Local place",
      summary: "Local day",
      photoIds: ["local:source-a:one"],
      edits: { summary: "Local edit" },
      summarizedPhotoIds: ["local:source-a:one"],
    };
    await writeFile(
      join(data, "index.json"),
      JSON.stringify({
        schemaVersion: 14,
        generatedAt: "",
        months: [{ month: "2025-04", label: "April 2025", photoCount: 1, representativeCount: 1, analyzedCount: 1, coverPhotoId: "drive!one" }],
        sections: [{
          id: "month-2025-04",
          kind: "month",
          name: "April 2025",
          startDate: date,
          endDate: date,
          days: [cloudDay],
          narrative: null,
          places: [],
          narrativeGeneratedAt: null,
        }],
      }),
    );
    await writeFile(
      join(photosDir, "2025-04.json"),
      JSON.stringify({ month: "2025-04", generatedAt: "", photos: { "drive!one": cloudPhoto } }),
    );
    await writeFile(
      join(data, "search.json"),
      JSON.stringify({
        schemaVersion: 2,
        builtAt: "",
        idPrefix: "drive!",
        photos: [["one", date, "cloud caption", ""]],
        days: [[date, "Cloud day"]],
        trips: [],
      }),
    );
    await writeFile(
      join(data, "i18n", "zh-Hans", "index.json"),
      JSON.stringify({ lang: "zh-Hans", sourceLang: "en", generatedAt: "", entries: { cloud: { t: "云端", via: "mt" } } }),
    );
    await writeFile(
      join(cloudI18nDir, "2025-04.json"),
      JSON.stringify({ lang: "zh-Hans", sourceLang: "en", generatedAt: "", entries: { cloudCaption: { t: "云端说明", via: "mt" } } }),
    );
    await registerTestSource("source-a");
    await saveLocalIndex("source-a", {
      schemaVersion: 14,
      generatedAt: "",
      months: [{ month: "2025-04", label: "April 2025", photoCount: 1, representativeCount: 1, analyzedCount: 1, coverPhotoId: localPhoto.id }],
      sections: [{
        id: "month-2025-04",
        kind: "month",
        name: "April 2025",
        startDate: date,
        endDate: date,
        days: [localDay],
        narrative: null,
        places: [],
        narrativeGeneratedAt: null,
      }],
    });
    await saveLocalShard("source-a", { month: "2025-04", generatedAt: "", photos: { [localPhoto.id]: localPhoto as never } });
    await saveLocalSearchIndex("source-a", {
      schemaVersion: 2,
      builtAt: "",
      idPrefix: "",
      photos: [[localPhoto.id, date, "local caption", ""]],
      days: [[date, "Local day"]],
      trips: [],
    });
    await saveLocalTranslations("source-a", "zh-Hans", "index", {
      lang: "zh-Hans",
      sourceLang: "en",
      generatedAt: "",
      entries: { local: { t: "本地", via: "mt" } },
      parts: ["2025-04"],
      owner: {},
      tripOwner: {},
    });
    await saveLocalTranslations("source-a", "zh-Hans", "2025-04", {
      lang: "zh-Hans",
      sourceLang: "en",
      generatedAt: "",
      entries: { localCaption: { t: "本地说明", via: "mt" } },
    });
    const cloudIndexBefore = await readFile(join(data, "index.json"), "utf-8");
    const cloudShardBefore = await readFile(join(photosDir, "2025-04.json"), "utf-8");
    const cloudSearchBefore = await readFile(join(data, "search.json"), "utf-8");
    const cloudI18nIndexBefore = await readFile(join(data, "i18n", "zh-Hans", "index.json"), "utf-8");
    const cloudI18nShardBefore = await readFile(join(cloudI18nDir, "2025-04.json"), "utf-8");

    const index = await call("/archive/local/view/index", LOCAL);
    expect(index.status).toBe(200);
    expect(index.headers.header("cache-control")).toBe("no-store");
    const mergedIndex = JSON.parse(index.body);
    expect(mergedIndex.months[0].photoCount).toBe(2);
    expect(mergedIndex.sections[0].days[0].sourceGroups.map((group: { kind: string; sourceId?: string; summary: string }) => [group.kind, group.sourceId ?? null, group.summary])).toEqual([
      ["onedrive", null, "Cloud day"],
      ["local", "source-a", "Local day"],
    ]);

    const shard = await call("/archive/local/view/shard/2025-04", LOCAL);
    expect(shard.status).toBe(200);
    expect(shard.headers.header("cache-control")).toBe("no-store");
    expect(Object.keys(JSON.parse(shard.body).photos).sort()).toEqual(["drive!one", "local:source-a:one"]);

    const search = await call("/archive/local/view/search", LOCAL);
    expect(search.status).toBe(200);
    expect(search.headers.header("cache-control")).toBe("no-store");
    expect(JSON.parse(search.body).photos.map(([id]: string[]) => id)).toEqual(["drive!one", "local:source-a:one"]);

    const i18n = await call("/archive/local/view/i18n/zh-Hans/index", LOCAL);
    expect(i18n.status).toBe(200);
    expect(i18n.headers.header("cache-control")).toBe("no-store");
    expect(JSON.parse(i18n.body)).toMatchObject({
      onedrive: { entries: { cloud: { t: "云端" } } },
      locals: { "source-a": { entries: { local: { t: "本地" } } } },
    });

    const i18nShard = await call("/archive/local/view/i18n/zh-Hans/shard/2025-04", LOCAL);
    expect(i18nShard.status).toBe(200);
    expect(i18nShard.headers.header("cache-control")).toBe("no-store");
    expect(JSON.parse(i18nShard.body)).toMatchObject({
      onedrive: { entries: { cloudCaption: { t: "云端说明" } } },
      locals: { "source-a": { entries: { localCaption: { t: "本地说明" } } } },
    });

    for (const path of [
      "/archive/local/view/index",
      "/archive/local/view/shard/2025-04",
      "/archive/local/view/search",
      "/archive/local/view/i18n/zh-Hans/index",
      "/archive/local/view/i18n/zh-Hans/shard/2025-04",
    ]) {
      expect((await call(path, REMOTE)).status).toBe(404);
    }
    expect(await readFile(join(data, "index.json"), "utf-8")).toBe(cloudIndexBefore);
    expect(await readFile(join(photosDir, "2025-04.json"), "utf-8")).toBe(cloudShardBefore);
    expect(await readFile(join(data, "search.json"), "utf-8")).toBe(cloudSearchBefore);
    expect(await readFile(join(data, "i18n", "zh-Hans", "index.json"), "utf-8")).toBe(cloudI18nIndexBefore);
    expect(await readFile(join(cloudI18nDir, "2025-04.json"), "utf-8")).toBe(cloudI18nShardBefore);
    expect(existsSync(join(data, "local", "sources", "source-a", "index.json"))).toBe(true);
  });

  it("includes a physical local shard even when the local index omits its month", async () => {
    home = await mkdtemp(join(tmpdir(), "local-shard-index-gap-"));
    process.env.ARCHIVE_HOME = home;
    await registerTestSource("source-a");
    const data = join(home, "data");
    const photosDir = join(data, "photos");
    await mkdir(photosDir, { recursive: true });
    await writeFile(join(photosDir, "2025-04.json"), JSON.stringify({ month: "2025-04", generatedAt: "", photos: {} }));
    await saveLocalIndex("source-a", { schemaVersion: 14, generatedAt: "", months: [], sections: [] });
    const id = "local:source-a:orphan";
    await saveLocalShard("source-a", {
      month: "2025-04",
      generatedAt: "",
      photos: {
        [id]: {
          id,
          fileName: "photo.jpg",
          oneDrivePath: "",
          source: { kind: "local", sourceId: "source-a", relativePath: "photo.jpg", fingerprint: "sha256:one" },
          takenAt: "2025-04-12T12:00:00.000Z",
        } as never,
      },
    });

    const result = await call("/archive/local/view/shard/2025-04", LOCAL);
    expect(result.status).toBe(200);
    expect(Object.keys(JSON.parse(result.body).photos)).toEqual([id]);
    await expect(call("/archive/local/view/shard/2025-13", LOCAL)).rejects.toThrow("No route");
  });

  it("serves the OneDrive index if the local index is corrupt, without caching the response", async () => {
    home = await mkdtemp(join(tmpdir(), "local-index-corrupt-"));
    process.env.ARCHIVE_HOME = home;
    const data = join(home, "data");
    await registerTestSource("source-a");
    await mkdir(join(data, "local", "sources", "source-a"), { recursive: true });
    await writeFile(join(data, "index.json"), JSON.stringify({
      schemaVersion: 14,
      generatedAt: "",
      months: [{ month: "2025-04", label: "April 2025", photoCount: 1, representativeCount: 1, analyzedCount: 0, coverPhotoId: null }],
      sections: [],
    }));
    await writeFile(join(data, "local", "sources", "source-a", "index.json"), "{bad json");

    const result = await call("/archive/local/view/index", LOCAL);
    expect(result.status).toBe(200);
    expect(JSON.parse(result.body).months).toHaveLength(1);
    expect(result.headers.header("x-local-archive-state")).toBe("unavailable");
    expect(result.headers.header("cache-control")).toBe("no-store");
  });
});
