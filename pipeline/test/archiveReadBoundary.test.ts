import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { SCHEMA_VERSION } from "@travel-archive/shared";
import { loadIndexForReading, loadShardForReading, readShardMirror } from "../src/archiveStore.js";
import { ArchiveSchemaError } from "../src/archiveSchema.js";
import { loadLocalIndex, loadLocalShard } from "../src/localArchiveStore.js";
import { archiveRoutes } from "../src/server/routes/archive.js";
import type { RouteContext } from "../src/server/routes/context.js";
import type { Route } from "../src/server/http.js";

let home = "";
const previousHome = process.env.ARCHIVE_HOME;

function dataFile(...segments: string[]): string {
  return join(home, "data", ...segments);
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(value), "utf-8");
}

function oldIndex(): Record<string, unknown> {
  return {
    schemaVersion: 1,
    generatedAt: "2024-01-01T00:00:00.000Z",
    months: [{ month: "2025-04", label: "April 2025", photoCount: 1 }],
    sections: [
      {
        id: "month-2025-04",
        kind: "month",
        name: "April 2025",
        startDate: "2025-04-12",
        endDate: "2025-04-12",
        days: [{ date: "2025-04-12", photoIds: ["drive!one"] }],
      },
    ],
  };
}

function shard(month = "2025-04"): Record<string, unknown> {
  return {
    month,
    generatedAt: "",
    photos: {
      "drive!one": {
        id: "drive!one",
        fileName: "one.jpg",
        oneDrivePath: "2025-04/one.jpg",
        month,
      },
    },
  };
}

function response() {
  let status = 0;
  let body = "";
  const res = {
    setHeader: () => {},
    writeHead: (code: number) => {
      status = code;
    },
    end: (chunk?: unknown) => {
      body = typeof chunk === "string" ? chunk : String(chunk ?? "");
    },
  } as unknown as ServerResponse;
  return { res, status: () => status, body: () => body };
}

async function callRoute(path: string) {
  const pathname = new URL(path, "http://localhost").pathname;
  const routes: Route[] = archiveRoutes({
    access: { isLocal: () => true },
  } as unknown as RouteContext);
  const entry = routes.find(([pattern, method]) => method === "GET" && pattern.test(pathname));
  if (!entry) throw new Error(`No route for GET ${path}`);
  const [pattern, , handler] = entry;
  const req = {
    url: path,
    method: "GET",
    headers: {},
    socket: { remoteAddress: "127.0.0.1" },
  } as unknown as IncomingMessage;
  const output = response();
  await handler(req, output.res, pattern.exec(pathname)?.slice(1) ?? [], {} as RouteContext);
  return { status: output.status(), body: output.body() };
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "archive-boundary-"));
  process.env.ARCHIVE_HOME = home;
});

afterEach(async () => {
  if (previousHome === undefined) delete process.env.ARCHIVE_HOME;
  else process.env.ARCHIVE_HOME = previousHome;
  await rm(home, { recursive: true, force: true });
});

describe("archiveStore mirror reads", () => {
  it("validates and returns valid old-version index and shard mirrors", async () => {
    await writeJson(dataFile("index.json"), oldIndex());
    await writeJson(dataFile("photos", "2025-04.json"), shard());

    await expect(loadIndexForReading("tok")).resolves.toMatchObject({ schemaVersion: 1 });
    await expect(loadShardForReading("tok", "2025-04")).resolves.toMatchObject({ month: "2025-04" });
    await expect(readShardMirror("2025-04")).resolves.toMatchObject({ month: "2025-04" });
    await expect(readShardMirror("2099-01")).resolves.toBeNull();
  });

  it("rejects wrong-typed mirror index fields with file and field names", async () => {
    await writeJson(dataFile("index.json"), {
      ...oldIndex(),
      months: [{ month: 7, photoCount: 1 }],
    });

    await expect(loadIndexForReading("tok")).rejects.toThrow(ArchiveSchemaError);
    await expect(loadIndexForReading("tok")).rejects.toThrow(
      /Invalid archive JSON data\/index\.json: \$\.months\[0\]\.month must be a string \(got number 7\)/,
    );
  });

  it("rejects a mirror shard whose photos is an array instead of an object", async () => {
    await writeJson(dataFile("photos", "2025-04.json"), { ...shard(), photos: [] });

    await expect(loadShardForReading("tok", "2025-04")).rejects.toThrow(
      /data\/photos\/2025-04\.json: \$\.photos must be an object \(got array\)/,
    );
    await expect(readShardMirror("2025-04")).rejects.toThrow(/photos must be an object/);
  });

  it("rejects invalid JSON in a mirror as corrupt, not missing", async () => {
    await mkdir(dataFile("photos"), { recursive: true });
    await writeFile(dataFile("index.json"), "{ truncated", "utf-8");
    await writeFile(dataFile("photos", "2025-04.json"), "{ truncated", "utf-8");

    await expect(loadIndexForReading("tok")).rejects.toThrow(
      /data\/index\.json: \$ is not valid JSON/,
    );
    await expect(readShardMirror("2025-04")).rejects.toThrow(
      /data\/photos\/2025-04\.json: \$ is not valid JSON/,
    );
  });

  it("rejects a mirror index from a newer schema", async () => {
    await writeJson(dataFile("index.json"), { ...oldIndex(), schemaVersion: SCHEMA_VERSION + 1 });

    await expect(loadIndexForReading("tok")).rejects.toThrow(
      /data\/index\.json: \$\.schemaVersion is schema v15, newer than this build's v14/,
    );
  });
});

describe("local archive store reads", () => {
  it("accepts an old local index missing later optional fields", async () => {
    await writeJson(dataFile("local", "sources", "source-a", "index.json"), {
      ...oldIndex(),
      sections: [
        {
          id: "month-2025-04",
          kind: "month",
          name: "April 2025",
          startDate: "2025-04-12",
          endDate: "2025-04-12",
          days: [{ date: "2025-04-12", photoIds: ["local:source-a:one"] }],
        },
      ],
    });
    await expect(loadLocalIndex("source-a")).resolves.toMatchObject({ schemaVersion: 1 });
  });

  it("rejects a malformed local index array item and names the file and field", async () => {
    await writeJson(dataFile("local", "sources", "source-a", "index.json"), {
      ...oldIndex(),
      sections: [
        {
          id: "month-2025-04",
          kind: "month",
          name: "April 2025",
          startDate: "2025-04-12",
          endDate: "2025-04-12",
          days: [{ date: "2025-04-12", photoIds: ["local:source-a:one", 5] }],
        },
      ],
    });

    await expect(loadLocalIndex("source-a")).rejects.toThrow(
      /data\/local\/sources\/source-a\/index\.json: \$\.sections\[0\]\.days\[0\]\.photoIds\[1\] must be a string/,
    );
  });

  it("rejects a malformed local shard photo record", async () => {
    await writeJson(dataFile("local", "sources", "source-a", "photos", "2025-04.json"), {
      month: "2025-04",
      generatedAt: "",
      photos: {
        "local:source-a:one": {
          id: "local:source-a:one",
          source: {
            kind: "local",
            sourceId: "source-a",
            relativePath: "one.jpg",
            fingerprint: "sha256:one",
          },
          tags: "not-an-array",
        },
      },
    });

    await expect(loadLocalShard("source-a", "2025-04")).rejects.toThrow(
      /data\/local\/sources\/source-a\/photos\/2025-04\.json: \$\.photos\["local:source-a:one"\]\.tags must be an array/,
    );
  });
});

describe("typed archive routes", () => {
  it("returns a 500 naming the route, file and invalid field for a malformed OneDrive index", async () => {
    await writeJson(dataFile("index.json"), {
      ...oldIndex(),
      months: [{ month: "2025-04", photoCount: "one" }],
    });

    const result = await callRoute("/archive/local/view/index?source=onedrive");
    expect(result.status).toBe(500);
    const error = (JSON.parse(result.body) as { error: string }).error;
    expect(error).toMatch(/OneDrive archive index is invalid/);
    expect(error).toMatch(/data\/index\.json/);
    expect(error).toMatch(/\$\.months\[0\]\.photoCount must be a finite number/);
  });

  it("returns a 500 naming the route, file and invalid field for a malformed OneDrive shard", async () => {
    await writeJson(dataFile("photos", "2025-04.json"), {
      ...shard(),
      photos: { "drive!one": { id: 42 } },
    });

    const result = await callRoute("/archive/local/view/shard/2025-04?source=onedrive");
    expect(result.status).toBe(500);
    const error = (JSON.parse(result.body) as { error: string }).error;
    expect(error).toMatch(/OneDrive archive shard is invalid/);
    expect(error).toMatch(/data\/photos\/2025-04\.json/);
    expect(error).toMatch(/\$\.photos\["drive!one"\]\.id must be a string/);
  });
});
