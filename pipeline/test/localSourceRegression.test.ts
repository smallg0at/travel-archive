import { afterAll, afterEach, describe, expect, it } from "vitest";
import type { IncomingMessage, ServerResponse } from "node:http";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PhotoRecord } from "@travel-archive/shared";
import type { RouteContext } from "../src/server/routes/context.js";
import type { Route } from "../src/server/http.js";

const LOCAL = "127.0.0.1";
const DATE = "2025-04-12";
const SOURCE = "source-a";
const EMPTY_SOURCE = "source-b";
const previousHome = process.env.ARCHIVE_HOME;
// `lock.ts` captures dataDir() at import time, so point ARCHIVE_HOME at this
// file's home before importing any route module.
const home = await mkdtemp(join(tmpdir(), "local-source-regression-"));
process.env.ARCHIVE_HOME = home;
const { archiveRoutes } = await import("../src/server/routes/archive.js");
const { contentRoutes } = await import("../src/server/routes/content.js");
const { saveLocalIndex, saveLocalShard } = await import("../src/localArchiveStore.js");
const { registerSource } = await import("../src/localSources.js");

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
  return { res, status: () => status, body: () => body };
}

function request(path: string, method: "GET" | "POST", data?: unknown): IncomingMessage {
  const encoded = Buffer.from(JSON.stringify(data ?? {}));
  return {
    method,
    url: path,
    headers: { "content-type": "application/json" },
    socket: { remoteAddress: LOCAL },
    async *[Symbol.asyncIterator]() {
      if (method === "POST") yield encoded;
    },
  } as unknown as IncomingMessage;
}

async function call(routes: Route[], path: string, method: "GET" | "POST", data?: unknown) {
  const pathname = new URL(path, "http://localhost").pathname;
  const entry = routes.find(([pattern, verb]) => verb === method && pattern.test(pathname));
  if (!entry) throw new Error(`No route for ${method} ${path}`);
  const [pattern, , handler] = entry;
  const result = response();
  await handler(request(path, method, data), result.res, pattern.exec(pathname)?.slice(1) ?? [], {} as RouteContext);
  return { status: result.status(), body: result.body() };
}

async function registerTestSource(sourceId: string): Promise<void> {
  const root = join(home, "volumes", sourceId);
  await mkdir(root, { recursive: true });
  await registerSource({ volumeRoot: root, relativeDir: "", label: sourceId, sourceId });
}

function cloudPhoto(): PhotoRecord {
  return {
    id: "drive!cloud-photo",
    fileName: "cloud.jpg",
    oneDrivePath: "Pictures/cloud.jpg",
    month: "2025-04",
    takenAt: `${DATE}T10:00:00.000Z`,
    dateSource: "exif",
    timeSuspect: false,
    caption: "Cloud ferry",
    bytes: 2048,
    width: 1200,
    height: 800,
    contentType: "photo",
    tags: [],
    screenshot: null,
    sensitive: null,
    place: null,
    placeNames: null,
  } as PhotoRecord;
}

function localPhoto(): PhotoRecord {
  return {
    ...cloudPhoto(),
    id: `local:${SOURCE}:2025/04/local-photo.jpg`,
    fileName: "local-photo.jpg",
    oneDrivePath: "",
    takenAt: `${DATE}T11:00:00.000Z`,
    caption: "Local pier",
    bytes: 3072,
    source: {
      kind: "local",
      sourceId: SOURCE,
      relativePath: "2025/04/local-photo.jpg",
      fingerprint: "synthetic-fingerprint",
    },
  } as PhotoRecord;
}

function day(summary: string, photoIds: string[]) {
  return {
    date: DATE,
    place: "Harbor",
    summary,
    photoIds,
    note: null,
    summarizedNote: null,
    edits: null,
    segments: [],
    summarizedPhotoIds: photoIds,
  };
}

function index(summary: string, photoId: string) {
  return {
    schemaVersion: 14,
    generatedAt: "",
    months: [{ month: "2025-04", label: "April 2025", photoCount: 1, representativeCount: 1, analyzedCount: 0, coverPhotoId: photoId }],
    sections: [{
      id: "month-2025-04",
      kind: "month",
      name: "April 2025",
      startDate: DATE,
      endDate: DATE,
      days: [day(summary, [photoId])],
      narrative: null,
      places: [],
      narrativeGeneratedAt: null,
    }],
  };
}

async function setupSyntheticArchive(): Promise<{ data: string; cloudFiles: string[] }> {
  await rm(join(home, "data"), { recursive: true, force: true });
  await rm(join(home, "volumes"), { recursive: true, force: true });
  const data = join(home, "data");
  const photos = join(data, "photos");
  const search = join(data, "search.json");
  await mkdir(photos, { recursive: true });
  await writeFile(join(data, "index.json"), JSON.stringify(index("Cloud day", "drive!cloud-photo")));
  await writeFile(join(photos, "2025-04.json"), JSON.stringify({ month: "2025-04", generatedAt: "", photos: { "drive!cloud-photo": cloudPhoto() } }));
  await writeFile(search, JSON.stringify({ schemaVersion: 2, builtAt: "", idPrefix: "drive!", photos: [], days: [[DATE, "Cloud day"]], trips: [] }));

  await registerTestSource(SOURCE);
  await registerTestSource(EMPTY_SOURCE);
  const local = localPhoto();
  await saveLocalIndex(SOURCE, index("Local day", local.id));
  await saveLocalShard(SOURCE, { month: "2025-04", generatedAt: "", photos: { [local.id]: local } });

  return {
    data,
    cloudFiles: [join(data, "index.json"), join(photos, "2025-04.json"), search],
  };
}

async function readCloud(files: string[]): Promise<string[]> {
  return Promise.all(files.map((file) => readFile(file, "utf-8")));
}

afterEach(async () => {
  await rm(join(home, "data"), { recursive: true, force: true });
  await rm(join(home, "volumes"), { recursive: true, force: true });
});

afterAll(async () => {
  if (previousHome === undefined) delete process.env.ARCHIVE_HOME;
  else process.env.ARCHIVE_HOME = previousHome;
  await rm(home, { recursive: true, force: true });
});

describe("local source regression", () => {
  it("switches OneDrive, one local source and All from synthetic data without scanning or rewriting the cloud mirror", async () => {
    const { data, cloudFiles } = await setupSyntheticArchive();
    const beforeCloud = await readCloud(cloudFiles);
    const registryPath = join(data, "local", "sources.json");
    const beforeRegistry = await readFile(registryPath, "utf-8");
    const archive = archiveRoutes({ access: { isLocal: () => true } } as unknown as RouteContext);

    const onedrive = await call(archive, "/archive/local/view/index?source=onedrive", "GET");
    expect(onedrive.status).toBe(200);
    expect(JSON.parse(onedrive.body).sections[0].days[0].summary).toBe("Cloud day");
    expect(JSON.parse(onedrive.body).sections[0].days[0].sourceGroups).toBeUndefined();

    const local = await call(archive, `/archive/local/view/index?source=local:${SOURCE}`, "GET");
    expect(local.status).toBe(200);
    expect(JSON.parse(local.body).sections[0].days[0].summary).toBe("Local day");
    expect(JSON.parse(local.body).sections[0].days[0].photoIds).toEqual([`local:${SOURCE}:2025/04/local-photo.jpg`]);

    const all = await call(archive, "/archive/local/view/index?source=all", "GET");
    expect(all.status).toBe(200);
    const mergedDay = JSON.parse(all.body).sections[0].days[0];
    expect(mergedDay.sourceGroups.map((group: { kind: string; sourceId?: string; summary: string }) => [
      group.kind,
      group.sourceId ?? null,
      group.summary,
    ])).toEqual([
      ["onedrive", null, "Cloud day"],
      ["local", SOURCE, "Local day"],
    ]);

    const allShard = await call(archive, "/archive/local/view/shard/2025-04?source=all", "GET");
    expect(allShard.status).toBe(200);
    expect(Object.keys(JSON.parse(allShard.body).photos).sort()).toEqual(["drive!cloud-photo", `local:${SOURCE}:2025/04/local-photo.jpg`]);

    const emptySource = await call(archive, `/archive/local/view/index?source=local:${EMPTY_SOURCE}`, "GET");
    expect(emptySource.status).toBe(200);
    expect(JSON.parse(emptySource.body).months).toEqual([]);

    expect(await readCloud(cloudFiles)).toEqual(beforeCloud);
    expect(await readFile(registryPath, "utf-8")).toBe(beforeRegistry);
    expect(existsSync(join(data, "local", "sources", EMPTY_SOURCE))).toBe(false);
    expect(JSON.parse(beforeRegistry).sources.every((source: { lastFullScanAt: string | null }) => source.lastFullScanAt === null)).toBe(true);
  });

  it("keeps a same-day local edit in the local partition and leaves the OneDrive day untouched", async () => {
    const { data, cloudFiles } = await setupSyntheticArchive();
    const beforeCloud = await readCloud(cloudFiles);
    const content = contentRoutes({ access: { isLocal: () => true } } as unknown as RouteContext);

    const edited = await call(content, `/days/local/${SOURCE}/${DATE}`, "POST", {
      summary: "Owner local correction",
      note: "Local note",
    });
    expect(edited.status, edited.body).toBe(200);
    expect(JSON.parse(edited.body)).toMatchObject({ date: DATE, note: "Local note", stale: true });

    const local = await call(archiveRoutes({ access: { isLocal: () => true } } as unknown as RouteContext), `/archive/local/view/index?source=local:${SOURCE}`, "GET");
    expect(local.status).toBe(200);
    expect(JSON.parse(local.body).sections[0].days[0]).toMatchObject({
      summary: "Owner local correction",
      note: "Local note",
      edits: { summary: "Owner local correction" },
    });
    expect(await readCloud(cloudFiles)).toEqual(beforeCloud);
    expect(existsSync(join(data, "local", "sources", EMPTY_SOURCE))).toBe(false);

    const all = await call(archiveRoutes({ access: { isLocal: () => true } } as unknown as RouteContext), "/archive/local/view/index?source=all", "GET");
    const groups = JSON.parse(all.body).sections[0].days[0].sourceGroups;
    expect(groups.find((group: { kind: string }) => group.kind === "onedrive").summary).toBe("Cloud day");
    expect(groups.find((group: { kind: string; sourceId?: string }) => group.kind === "local" && group.sourceId === SOURCE).summary).toBe("Owner local correction");
  });
});
