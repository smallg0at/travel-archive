import { afterEach, describe, expect, it } from "vitest";
import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveLocalIndex, saveLocalSearchIndex, saveLocalShard } from "../src/localArchiveStore.js";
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

function routes(): Route[] {
  const ctx = {
    access: { isLocal: (req: IncomingMessage) => req.socket.remoteAddress === LOCAL },
  } as unknown as RouteContext;
  return archiveRoutes(ctx);
}

async function call(path: string, remoteAddress: string) {
  const all = routes();
  const entry = all.find(([pattern, method]) => method === "GET" && pattern.test(path));
  if (!entry) throw new Error(`No route for GET ${path}`);
  const [pattern, , handler] = entry;
  const req = { url: path, method: "GET", headers: {}, socket: { remoteAddress } } as unknown as IncomingMessage;
  const result = response();
  await handler(req, result.res, pattern.exec(path)?.slice(1) ?? [], {} as RouteContext);
  return { status: result.status(), body: result.body() };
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
    await saveLocalIndex({
      schemaVersion: 14,
      generatedAt: new Date().toISOString(),
      months: [],
      sections: [],
    });
    await saveLocalShard({ month: "2025-04", generatedAt: "", photos: {} });
    await saveLocalSearchIndex({
      schemaVersion: 2,
      builtAt: new Date().toISOString(),
      idPrefix: "",
      photos: [],
      days: [],
      trips: [],
    });

    for (const path of ["/archive/local/index", "/archive/local/search", "/archive/local/shard/2025-04"]) {
      const owner = await call(path, LOCAL);
      expect(owner.status, path).toBe(200);
      expect(JSON.parse(owner.body)).toBeTruthy();

      const guest = await call(path, REMOTE);
      expect(guest.status, path).toBe(404);
      expect(guest.body).not.toContain("local");
    }

    expect(existsSync(join(home, "data", "index.json"))).toBe(false);
    expect(existsSync(join(home, "data", "search.json"))).toBe(false);
  });
});
