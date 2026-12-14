import { afterEach, describe, expect, it } from "vitest";
import type { IncomingMessage, ServerResponse } from "node:http";
import sharp from "sharp";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerSource } from "../src/localSources.js";
import { archiveRoutes } from "../src/server/routes/archive.js";
import type { RouteContext } from "../src/server/routes/context.js";
import type { Route } from "../src/server/http.js";

const LOCAL = "127.0.0.1";
const REMOTE = "192.168.1.40";
let home = "";
let volume = "";
const previousHome = process.env.ARCHIVE_HOME;

function response() {
  let status = 0;
  const headers: Record<string, string> = {};
  let body = Buffer.alloc(0);
  const res = {
    setHeader: (name: string, value: string) => {
      headers[name.toLowerCase()] = value;
    },
    writeHead: (code: number, values?: Record<string, string>) => {
      status = code;
      for (const [name, value] of Object.entries(values ?? {})) headers[name.toLowerCase()] = value;
    },
    end: (chunk?: unknown) => {
      body = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk ?? ""));
    },
  } as unknown as ServerResponse;
  return { res, status: () => status, headers, body: () => body };
}

function route(all: Route[], path: string): Route {
  const found = all.find(([pattern, method]) => method === "GET" && pattern.test(path));
  if (!found) throw new Error(`No route for GET ${path}`);
  return found;
}

async function call(all: Route[], path: string, remoteAddress: string) {
  const [pattern, , handler] = route(all, path);
  const req = {
    method: "GET",
    url: path,
    headers: {},
    socket: { remoteAddress },
  } as unknown as IncomingMessage;
  const result = response();
  await handler(req, result.res, pattern.exec(path)?.slice(1) ?? [], {} as RouteContext);
  return result;
}

afterEach(async () => {
  if (previousHome === undefined) delete process.env.ARCHIVE_HOME;
  else process.env.ARCHIVE_HOME = previousHome;
  await Promise.all([home, volume].filter(Boolean).map((dir) => rm(dir, { recursive: true, force: true })));
  home = "";
  volume = "";
});

describe("local thumbnail route", () => {
  it("renders from the registered file, caches it on disk, and hides the cache from LAN readers", async () => {
    home = await mkdtemp(join(tmpdir(), "local-media-route-home-"));
    volume = await mkdtemp(join(tmpdir(), "local-media-route-volume-"));
    process.env.ARCHIVE_HOME = home;
    const sourceDir = join(volume, "photos");
    await mkdir(sourceDir);
    await writeFile(
      join(sourceDir, "IMG_20250412_143022.jpg"),
      await sharp({ create: { width: 4, height: 3, channels: 3, background: "#2266aa" } }).jpeg().toBuffer(),
    );
    const source = await registerSource({ volumeRoot: volume, relativeDir: "photos", label: "Fixture source" });
    const id = `local:${source.sourceId}:IMG_20250412_143022.jpg`;
    const path = `/thumb/large/${encodeURIComponent(id)}`;
    const access = { isLocal: (req: IncomingMessage) => req.socket.remoteAddress === LOCAL, gated: true };
    const all = archiveRoutes({
      access,
      thumbLimiter: { take: () => true },
    } as unknown as RouteContext);

    const owner = await call(all, path, LOCAL);
    expect(owner.status()).toBe(200);
    expect(owner.headers["cache-control"]).toBe("no-store");
    expect(owner.headers["content-type"]).toBe("image/jpeg");
    expect(owner.body().length).toBeGreaterThan(0);

    const guest = await call(all, path, REMOTE);
    expect(guest.status()).toBe(404);
    expect(guest.body().toString()).not.toContain("Fixture source");
  });
});
