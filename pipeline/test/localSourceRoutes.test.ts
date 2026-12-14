import { afterEach, describe, expect, it } from "vitest";
import type { IncomingMessage, ServerResponse } from "node:http";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import { localSourceRoutes } from "../src/server/routes/localSources.js";
import { SOURCE_MARKER_FILE } from "../src/localSources.js";
import type { RouteContext } from "../src/server/routes/context.js";
import type { Route } from "../src/server/http.js";

const LOCAL = "127.0.0.1";
const REMOTE = "192.168.1.40";
let home = "";
let volume = "";
const previousHome = process.env.ARCHIVE_HOME;

function response() {
  let status = 0;
  let body = "";
  const res = {
    setHeader: () => undefined,
    writeHead: (code: number) => {
      status = code;
    },
    end: (chunk?: unknown) => {
      body = typeof chunk === "string" ? chunk : String(chunk ?? "");
    },
  } as unknown as ServerResponse;
  return { res, status: () => status, body: () => body };
}

function request(path: string, method: "GET" | "POST", who: string, data?: unknown): IncomingMessage {
  const body = Buffer.from(JSON.stringify(data ?? {}));
  return {
    method,
    url: path,
    headers: { "content-type": "application/json" },
    socket: { remoteAddress: who },
    async *[Symbol.asyncIterator]() {
      if (method === "POST") yield body;
    },
  } as unknown as IncomingMessage;
}

function findRoute(all: Route[], path: string, method: "GET" | "POST"): Route {
  const route = all.find(([pattern, verb]) => verb === method && pattern.test(path));
  if (!route) throw new Error(`No route for ${method} ${path}`);
  return route;
}

async function call(all: Route[], path: string, method: "GET" | "POST", who: string, data?: unknown) {
  const [pattern, , handler] = findRoute(all, path, method);
  const req = request(path, method, who, data);
  const result = response();
  await handler(req, result.res, pattern.exec(path)?.slice(1) ?? [], {} as RouteContext);
  return { status: result.status(), body: result.body() };
}

afterEach(async () => {
  if (previousHome === undefined) delete process.env.ARCHIVE_HOME;
  else process.env.ARCHIVE_HOME = previousHome;
  await Promise.all(
    [home, volume].filter(Boolean).map((dir) => rm(dir, { recursive: true, force: true })),
  );
  home = "";
  volume = "";
});

describe("local source management routes", () => {
  it("allows explicit local registration and resolution, never exposing either to LAN readers", async () => {
    home = await mkdtemp(join(tmpdir(), "local-source-api-home-"));
    volume = await mkdtemp(join(tmpdir(), "local-source-api-volume-"));
    process.env.ARCHIVE_HOME = home;
    await mkdir(join(volume, "photos"));
    const ctx = {
      access: { isLocal: (req: IncomingMessage) => req.socket.remoteAddress === LOCAL },
    } as unknown as RouteContext;
    const all = localSourceRoutes(ctx);

    expect((await call(all, "/sources/local", "GET", REMOTE)).status).toBe(404);
    const denied = await call(all, "/sources/local", "POST", REMOTE, {
      volumeRoot: volume,
      relativeDir: "photos",
      label: "Fixture source",
    });
    expect(denied.status).toBe(404);
    expect(existsSync(join(volume, "photos", SOURCE_MARKER_FILE))).toBe(false);

    const registered = await call(all, "/sources/local", "POST", LOCAL, {
      volumeRoot: volume,
      relativeDir: "photos",
      label: "Fixture source",
    });
    expect(registered.status).toBe(201);
    const source = JSON.parse(registered.body) as { sourceId: string };
    expect(source.sourceId).toBeTruthy();
    expect(existsSync(join(volume, "photos", SOURCE_MARKER_FILE))).toBe(true);

    const resolved = await call(all, "/sources/local/resolve", "POST", LOCAL, {
      sourceId: source.sourceId,
      volumeRoots: [volume],
    });
    expect(resolved.status).toBe(200);
    expect(JSON.parse(resolved.body)).toMatchObject({ status: "online", sourceId: source.sourceId });

    // Background presence polling sends no volume list: it must only inspect
    // the recorded mount and still prove the marker and folder are there.
    const presence = await call(all, "/sources/local/resolve", "POST", LOCAL, {
      sourceId: source.sourceId,
      volumeRoots: [],
    });
    expect(presence.status).toBe(200);
    expect(JSON.parse(presence.body)).toMatchObject({
      status: "online",
      sourceId: source.sourceId,
      matchedBy: "last-mount-path",
    });
    expect(
      (await call(all, "/sources/local/resolve", "POST", REMOTE, {
        sourceId: source.sourceId,
        volumeRoots: [volume],
      })).status,
    ).toBe(404);

    // Registration and resolution do not trigger a scan or create an index.
    expect(existsSync(join(home, "data", "local", "photos"))).toBe(false);
    expect(existsSync(join(volume, "photos", SOURCE_MARKER_FILE))).toBe(true);
    const registry = JSON.parse(await readFile(join(home, "data", "local", "sources.json"), "utf-8")) as {
      sources: { sourceId: string }[];
    };
    expect(registry.sources[0].sourceId).toBe(source.sourceId);

    expect((await call(all, "/sources/local/mirror", "POST", REMOTE, { sourceId: source.sourceId, mirror: false })).status).toBe(404);
    expect((await call(all, "/sources/local/mirror", "POST", LOCAL, { sourceId: "local-missing", mirror: false })).status).toBe(404);
    expect((await call(all, "/sources/local/mirror", "POST", LOCAL, { sourceId: source.sourceId, mirror: "no" })).status).toBe(400);
    const mirrorOff = await call(all, "/sources/local/mirror", "POST", LOCAL, { sourceId: source.sourceId, mirror: false });
    expect(mirrorOff.status).toBe(200);
    expect(JSON.parse(mirrorOff.body)).toMatchObject({ sourceId: source.sourceId, mirror: false });
    // Toggling the preference does not scan or create mirror files.
    expect(existsSync(join(volume, "photos", ".travel-archive"))).toBe(false);

    const selectedFolder = join(volume, "selected");
    await mkdir(selectedFolder);
    const selected = await call(all, "/sources/local", "POST", LOCAL, {
      directoryPath: selectedFolder,
      label: "Selected folder",
    });
    expect(selected.status).toBe(201);
    const selectedSource = JSON.parse(selected.body) as { sourceId: string };
    expect(existsSync(join(selectedFolder, SOURCE_MARKER_FILE))).toBe(true);

    const selectedResolved = await call(all, "/sources/local/resolve", "POST", LOCAL, {
      sourceId: selectedSource.sourceId,
      volumeRoots: [parse(selectedFolder).root],
    });
    expect(selectedResolved.status).toBe(200);
    expect(JSON.parse(selectedResolved.body)).toMatchObject({ status: "online", sourceId: selectedSource.sourceId });

    expect((await call(all, "/sources/local/remove", "POST", REMOTE, { sourceId: selectedSource.sourceId })).status).toBe(404);
    expect((await call(all, "/sources/local/remove", "POST", LOCAL, { sourceId: selectedSource.sourceId })).status).toBe(200);
    expect(existsSync(join(selectedFolder, SOURCE_MARKER_FILE))).toBe(true);
    const afterRemoval = JSON.parse(await readFile(join(home, "data", "local", "sources.json"), "utf-8")) as {
      sources: { sourceId: string }[];
    };
    expect(afterRemoval.sources.map((entry) => entry.sourceId)).toEqual([source.sourceId]);
  });

  it("renames a source without changing its id, index or offline registration", async () => {
    home = await mkdtemp(join(tmpdir(), "local-source-rename-home-"));
    volume = await mkdtemp(join(tmpdir(), "local-source-rename-volume-"));
    process.env.ARCHIVE_HOME = home;
    const folder = join(volume, "photos");
    await mkdir(folder);
    const ctx = {
      access: { isLocal: (req: IncomingMessage) => req.socket.remoteAddress === LOCAL },
    } as unknown as RouteContext;
    const all = localSourceRoutes(ctx);
    const registered = await call(all, "/sources/local", "POST", LOCAL, { volumeRoot: volume, relativeDir: "photos", label: "Old name" });
    expect(registered.status).toBe(201);
    const source = JSON.parse(registered.body) as { sourceId: string; lastFullScanAt: string | null };
    const marker = JSON.parse(await readFile(join(folder, SOURCE_MARKER_FILE), "utf-8")) as { sourceId: string; label: string };
    expect(marker).toMatchObject({ sourceId: source.sourceId, label: "Old name" });

    expect((await call(all, "/sources/local/rename", "POST", REMOTE, { sourceId: source.sourceId, label: "Hijacked" })).status).toBe(404);
    expect((await call(all, "/sources/local/rename", "POST", LOCAL, { sourceId: source.sourceId, label: "   " })).status).toBe(400);
    expect((await call(all, "/sources/local/rename", "POST", LOCAL, { sourceId: "local-missing", label: "Nope" })).status).toBe(404);

    const online = await call(all, "/sources/local/rename", "POST", LOCAL, { sourceId: source.sourceId, label: "New name", volumeRoots: [volume] });
    expect(online.status).toBe(200);
    expect(JSON.parse(online.body)).toMatchObject({ sourceId: source.sourceId, label: "New name", lastFullScanAt: source.lastFullScanAt });
    expect(JSON.parse(await readFile(join(folder, SOURCE_MARKER_FILE), "utf-8"))).toMatchObject({ sourceId: source.sourceId, label: "New name" });

    await rm(folder, { recursive: true, force: true });
    const offline = await call(all, "/sources/local/rename", "POST", LOCAL, { sourceId: source.sourceId, label: "Offline name", volumeRoots: [volume] });
    expect(offline.status).toBe(200);
    const presence = await call(all, "/sources/local/resolve", "POST", LOCAL, { sourceId: source.sourceId, volumeRoots: [] });
    expect(presence.status).toBe(200);
    expect(JSON.parse(presence.body)).toMatchObject({ status: "offline", sourceId: source.sourceId });
    const registry = JSON.parse(await readFile(join(home, "data", "local", "sources.json"), "utf-8")) as {
      sources: { sourceId: string; label: string }[];
    };
    expect(registry.sources).toEqual([expect.objectContaining({ sourceId: source.sourceId, label: "Offline name" })]);
    expect(existsSync(join(home, "data", "local", "photos"))).toBe(false);
  });
});
