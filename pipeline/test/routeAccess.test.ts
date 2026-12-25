import { describe, expect, it } from "vitest";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { PhotoRecord } from "@travel-archive/shared";
import { makeAccess } from "../src/access.js";
import { isReadOnlyPost } from "../src/server/readOnlyPost.js";
import { redactShardForGuest } from "../src/server/shardView.js";
import { systemRoutes } from "../src/server/routes/system.js";
import { jobRoutes } from "../src/server/routes/jobs.js";
import { syncRoutes } from "../src/server/routes/sync.js";
import { contentRoutes } from "../src/server/routes/content.js";
import { tripRoutes } from "../src/server/routes/trips.js";
import type { RouteContext } from "../src/server/routes/context.js";
import type { Route } from "../src/server/http.js";

/**
 * Two rules that are invisible until they are wrong: which answers describe
 * *this machine* (and so are refused to a guest who may read the archive), and
 * which machine-written text about withheld photos a guest may see.
 */

function req(remoteAddress: string, url: string): IncomingMessage {
  return { socket: { remoteAddress }, url, method: "GET", headers: {} } as unknown as IncomingMessage;
}

function res(): { response: ServerResponse; status: () => number; body: () => string } {
  let code = 0;
  let payload = "";
  const response = {
    setHeader: () => undefined,
    writeHead: (status: number) => {
      code = status;
    },
    end: (chunk?: unknown) => {
      payload = typeof chunk === "string" ? chunk : String(chunk ?? "");
    },
  } as unknown as ServerResponse;
  return { response, status: () => code, body: () => payload };
}

function postReq(remoteAddress: string, url: string, body: unknown): IncomingMessage {
  const payload = Buffer.from(JSON.stringify(body));
  return {
    socket: { remoteAddress },
    url,
    method: "POST",
    headers: { "content-type": "application/json" },
    async *[Symbol.asyncIterator]() {
      yield payload;
    },
  } as unknown as IncomingMessage;
}

const access = makeAccess({ password: "hunter2", exposed: true });
const ctx = {
  access,
  exposed: true,
  thumbLimiter: { take: () => true },
  restartHost: { restart: () => undefined },
  archiveAlreadyExists: async () => true,
  checkBatchesAfter: () => undefined,
} as unknown as RouteContext;

function route(routes: Route[], path: string, method = "GET"): Route {
  const found = routes.find(([pattern, verb]) => verb === method && pattern.test(path));
  if (!found) throw new Error(`no route ${method} ${path}`);
  return found;
}

async function call(routes: Route[], path: string, who: string): Promise<{ status: number; body: string }> {
  const [pattern, , handler] = route(routes, path);
  const target = req(who, path);
  const r = res();
  const groups = pattern.exec(path)?.slice(1) ?? [];
  await handler(target, r.response, groups, ctx);
  return { status: r.status(), body: r.body() };
}

async function callPost(
  routes: Route[],
  path: string,
  who: string,
  body: unknown,
): Promise<{ status: number; body: string }> {
  const [pattern, , handler] = route(routes, path, "POST");
  const target = postReq(who, path, body);
  const r = res();
  await handler(target, r.response, pattern.exec(path)?.slice(1) ?? [], ctx);
  return { status: r.status(), body: r.body() };
}

const LOCAL = "127.0.0.1";
const REMOTE = "192.168.1.40";

describe("answers about the machine are local only", () => {
  const system = systemRoutes(ctx);
  const jobs = jobRoutes(ctx);

  it("refuses generation settings to a reader on the network", async () => {
    expect((await call(system, "/config", REMOTE)).status).toBe(403);
    const local = await call(system, "/config", LOCAL);
    expect(local.status).toBe(200);
    expect(local.body).toContain("providers");
  });

  it("refuses job listings and their logs to a reader on the network", async () => {
    for (const path of ["/jobs", "/jobs/history", "/jobs/analyze/batches", "/jobs/analyze/auto"]) {
      expect((await call(jobs, path, REMOTE)).status, path).toBe(403);
    }
  });

  it("still answers the owner on this machine", async () => {
    const local = await call(jobs, "/jobs", LOCAL);
    expect(local.status).toBe(200);
    expect(Array.isArray(JSON.parse(local.body))).toBe(true);
  });

  it("hides local day and trip write routes from LAN readers", async () => {
    const content = contentRoutes(ctx);
    const trips = tripRoutes(ctx);
    expect((await callPost(content, "/days/local/source-a/2025-04-12", REMOTE, { summary: "leak" })).status).toBe(404);
    for (const [path, body] of [
      ["/trips/local/define", { startDate: "2025-04-12", endDate: "2025-04-12", name: "Trip" }],
      ["/trips/local/source-a/local-trip-x/rename", { name: "Trip" }],
      ["/trips/local/source-a/local-trip-x/edit", { narrative: "Trip text" }],
      ["/trips/local/source-a/local-trip-x/delete", {}],
    ] as const) {
      expect((await callPost(trips, path, REMOTE, body)).status, path).toBe(404);
    }
    for (const path of ["/jobs/local-organize", "/jobs/local-trip", "/jobs/local-translate"]) {
      expect((await callPost(jobRoutes(ctx), path, REMOTE, { confirmExternalAi: true })).status, path).toBe(403);
    }
  });
});

describe("POSTs that only read", () => {
  it("names exactly the two thumbnail queries", () => {
    expect(isReadOnlyPost("POST", "/thumb/sizes")).toBe(true);
    expect(isReadOnlyPost("POST", "/thumb/warm")).toBe(true);
    expect(isReadOnlyPost("POST", "/sync")).toBe(false);
    expect(isReadOnlyPost("POST", "/jobs/scan")).toBe(false);
    expect(isReadOnlyPost("GET", "/thumb/sizes")).toBe(false);
  });

  it("lets a remote reader warm, through the same budget a cache miss uses", async () => {
    let spent = 0;
    const limited = { ...ctx, thumbLimiter: { take: () => (spent++, true) } } as unknown as RouteContext;
    const routes = syncRoutes(limited);
    const [pattern, , handler] = route(routes, "/thumb/warm", "POST");
    const target = postReq(REMOTE, "/thumb/warm", { size: "large", ids: [] });
    const r = res();
    await handler(target, r.response, pattern.exec("/thumb/warm")?.slice(1) ?? [], limited);
    expect(r.status()).toBe(202);
    expect(spent).toBe(1);
  });

  it("refuses a remote warm once the budget is gone", async () => {
    const blocked = { ...ctx, thumbLimiter: { take: () => false } } as unknown as RouteContext;
    const routes = syncRoutes(blocked);
    const [pattern, , handler] = route(routes, "/thumb/warm", "POST");
    const target = postReq(REMOTE, "/thumb/warm", { size: "large", ids: [] });
    const r = res();
    await handler(target, r.response, pattern.exec("/thumb/warm")?.slice(1) ?? [], blocked);
    expect(r.status()).toBe(429);
  });
});

describe("local media ids stay out of remote thumbnail jobs", () => {
  it("does not warm a local id through Graph or spend the remote thumbnail budget", async () => {
    let spent = 0;
    const limited = { ...ctx, thumbLimiter: { take: () => (spent++, true) } } as unknown as RouteContext;
    const routes = syncRoutes(limited);
    const [pattern, , handler] = route(routes, "/thumb/warm", "POST");
    const target = postReq(REMOTE, "/thumb/warm", { size: "large", ids: ["local:local-abcdefgh:2025/photo.jpg"] });
    const r = res();
    await handler(target, r.response, pattern.exec("/thumb/warm")?.slice(1) ?? [], limited);

    expect(r.status()).toBe(202);
    expect(JSON.parse(r.body())).toMatchObject({ requested: 0, ignoredLocal: 1 });
    expect(spent).toBe(0);
  });

  it("does not reveal local thumbnail cache sizes to a remote reader", async () => {
    const routes = syncRoutes(ctx);
    const [pattern, , handler] = route(routes, "/thumb/sizes", "POST");
    const target = postReq(REMOTE, "/thumb/sizes", {
      size: "large",
      ids: ["local:local-abcdefgh:2025/photo.jpg"],
    });
    const r = res();
    await handler(target, r.response, pattern.exec("/thumb/sizes")?.slice(1) ?? [], ctx);

    expect(r.status()).toBe(200);
    expect(JSON.parse(r.body()).sizes).toEqual({});
  });
});

describe("a shard read from the network", () => {
  const photo = (over: Record<string, unknown>) =>
    ({
      id: "A!1",
      fileName: "IMG_0001.jpg",
      oneDrivePath: "/Photos/2026/IMG_0001.jpg",
      month: "2026-11",
      extractedText: "OCR line",
      caption: "A caption",
      sensitive: null,
      screenshot: { analyzable: true, sourceApp: "com.google.android.apps.maps" },
      ...over,
    }) as unknown as PhotoRecord;

  const shard = (photos: Record<string, PhotoRecord>) => JSON.stringify({ month: "2026-11", photos });

  it("keeps an ordinary photo untouched, byte for byte", () => {
    const text = shard({ "A!1": photo({}) });
    expect(redactShardForGuest(text)).toBe(text);
  });

  it("drops the OCR text and the folder path of a screenshot nothing describes", () => {
    const text = shard({ "A!1": photo({ screenshot: { analyzable: false }, extractedText: "card 4111 1111" }) });
    const out = JSON.parse(redactShardForGuest(text)) as { photos: Record<string, Record<string, unknown>> };
    const kept = out.photos["A!1"];
    expect(kept.extractedText).toBeUndefined();
    expect(kept.oneDrivePath).toBeUndefined();
    expect(kept.caption).toBe("A caption");
    expect(kept.fileName).toBe("IMG_0001.jpg");
  });

  it("empties the matched excerpts of a flagged photo but keeps the kinds", () => {
    const text = shard({
      "A!1": photo({
        sensitive: { kinds: ["card_number"], samples: ["4111 **** **** 1111"], flaggedAt: "2026-11-01T00:00:00Z", dismissed: false },
      }),
    });
    const out = JSON.parse(redactShardForGuest(text)) as { photos: Record<string, Record<string, unknown>> };
    const flag = out.photos["A!1"].sensitive as { kinds: string[]; samples: string[] };
    expect(flag.kinds).toEqual(["card_number"]);
    expect(flag.samples).toEqual([]);
  });

  it("leaves a dismissed flag alone", () => {
    const text = shard({
      "A!1": photo({
        sensitive: { kinds: ["phone"], samples: ["+44 ****"], flaggedAt: "2026-11-01T00:00:00Z", dismissed: true },
      }),
    });
    expect(redactShardForGuest(text)).toBe(text);
  });

  it("does not turn a malformed shard into an exception", () => {
    expect(redactShardForGuest("{not json")).toBe("{not json");
  });
});
