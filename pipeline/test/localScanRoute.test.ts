import { afterEach, describe, expect, it } from "vitest";
import type { IncomingMessage, ServerResponse } from "node:http";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readRegistry, registerSource } from "../src/localSources.js";
import type { RouteContext } from "../src/server/routes/context.js";
import type { Route } from "../src/server/http.js";
import type { JobRecord } from "@travel-archive/shared";

const LOCAL = "127.0.0.1";
const REMOTE = "192.168.1.40";
const dirs: string[] = [];
const previousHome = process.env.ARCHIVE_HOME;

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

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

function postRequest(path: string, remoteAddress: string, data: unknown): IncomingMessage {
  const body = Buffer.from(JSON.stringify(data));
  return {
    method: "POST",
    url: path,
    headers: { "content-type": "application/json" },
    socket: { remoteAddress },
    async *[Symbol.asyncIterator]() {
      yield body;
    },
  } as unknown as IncomingMessage;
}

function routes(jobRoutes: (ctx: RouteContext) => Route[]): Route[] {
  const ctx = {
    access: { isLocal: (req: IncomingMessage) => req.socket.remoteAddress === LOCAL },
    checkBatchesAfter: () => undefined,
  } as unknown as RouteContext;
  return jobRoutes(ctx);
}

function route(all: Route[], path: string): Route {
  const found = all.find(([pattern, method]) => method === "POST" && pattern.test(path));
  if (!found) throw new Error(`No route for POST ${path}`);
  return found;
}

async function call(all: Route[], path: string, who: string, data: unknown) {
  const [pattern, , handler] = route(all, path);
  const req = postRequest(path, who, data);
  const result = response();
  await handler(req, result.res, pattern.exec(path)?.slice(1) ?? [], {} as RouteContext);
  return { status: result.status(), body: result.body() };
}

function waitForTerminal(id: string, api: typeof import("../src/server/jobs.js")): Promise<JobRecord> {
  return new Promise((resolve, reject) => {
    const done = (job: JobRecord) => {
      if (job.status === "running" || job.status === "queued") return;
      stop();
      if (job.status === "failed") reject(new Error(job.error ?? "local scan failed"));
      else resolve(job);
    };
    const stop = api.subscribe(id, done);
    const current = api.getJob(id);
    if (current) done(current);
  });
}

afterEach(async () => {
  if (previousHome === undefined) delete process.env.ARCHIVE_HOME;
  else process.env.ARCHIVE_HOME = previousHome;
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("POST /jobs/local-scan", () => {
  it("is loopback-only and runs only after an explicit request", async () => {
    const home = await tempDir("local-scan-job-home-");
    const volume = await tempDir("local-scan-job-volume-");
    process.env.ARCHIVE_HOME = home;
    // Import the job registry only after ARCHIVE_HOME points at this fixture.
    // Its bookkeeping directory is otherwise captured at module evaluation.
    const [{ jobRoutes }, jobsApi] = await Promise.all([
      import("../src/server/routes/jobs.js"),
      import("../src/server/jobs.js"),
    ]);
    const all = routes(jobRoutes);
    const photoDir = join(volume, "photos");
    await mkdir(photoDir);
    await writeFile(join(photoDir, "IMG_20250412_143022.jpg"), "fixture image bytes");
    const source = await registerSource({
      volumeRoot: volume,
      relativeDir: "photos",
      label: "Fixture source",
    });

    // Nothing scans while the source is merely registered.
    const sourceArchive = join(home, "data", "local", "sources", source.sourceId);
    expect(existsSync(join(sourceArchive, "photos", "2025-04.json"))).toBe(false);

    const invalidMode = await call(all, "/jobs/local-scan", LOCAL, {
      sourceId: source.sourceId,
      volumeRoots: [volume],
      mode: "fast",
    });
    expect(invalidMode.status).toBe(400);

    const denied = await call(all, "/jobs/local-scan", REMOTE, {
      sourceId: source.sourceId,
      volumeRoots: [volume],
    });
    expect(denied.status).toBe(403);
    expect(existsSync(join(sourceArchive, "photos", "2025-04.json"))).toBe(false);

    const accepted = await call(all, "/jobs/local-scan", LOCAL, {
      sourceId: source.sourceId,
      volumeRoots: [volume],
    });
    expect(accepted.status).toBe(202);
    const started = JSON.parse(accepted.body) as { id: string };
    const finished = await waitForTerminal(started.id, jobsApi);

    expect(finished?.status).toBe("done");
    expect(finished?.result?.indexed).toBe(1);
    expect(existsSync(join(sourceArchive, "photos", "2025-04.json"))).toBe(true);
    const firstShard = JSON.parse(await readFile(join(sourceArchive, "photos", "2025-04.json"), "utf-8")) as {
      photos: Record<string, { source?: { fileMtimeMs?: number } }>;
    };
    expect(Object.values(firstShard.photos)[0].source?.fileMtimeMs).toBeTypeOf("number");

    // The default HTTP scan is incremental; explicit full mode still works.
    const incrementalAccepted = await call(all, "/jobs/local-scan", LOCAL, {
      sourceId: source.sourceId,
      volumeRoots: [volume],
      mode: "incremental",
    });
    expect(incrementalAccepted.status).toBe(202);
    const incrementalFinished = await waitForTerminal(JSON.parse(incrementalAccepted.body).id, jobsApi);
    expect(incrementalFinished?.status).toBe("done");
    expect(incrementalFinished?.result?.indexed).toBe(1);

    const fullAccepted = await call(all, "/jobs/local-scan", LOCAL, {
      sourceId: source.sourceId,
      volumeRoots: [volume],
      mode: "full",
    });
    expect(fullAccepted.status).toBe(202);
    const fullFinished = await waitForTerminal(JSON.parse(fullAccepted.body).id, jobsApi);
    expect(fullFinished?.status).toBe("done");
    expect(fullFinished?.result?.indexed).toBe(1);
    expect(existsSync(join(home, "data", "photos", "2025-04.json"))).toBe(false);
    expect((await readRegistry()).sources[0].lastFullScanAt).toBeTruthy();

    const plan = await call(all, "/jobs/local-analyze/plan", LOCAL, { sourceId: source.sourceId });
    expect(plan.status).toBe(200);
    expect(JSON.parse(plan.body).total).toBe(1);
    const unconfirmed = await call(all, "/jobs/local-analyze", LOCAL, {
      sourceId: source.sourceId,
      confirmExternalAi: false,
    });
    expect(unconfirmed.status).toBe(428);
    expect(unconfirmed.body).toContain("configured AI provider");

    const organizePlan = await call(all, "/jobs/local-organize/plan", LOCAL, { sourceId: source.sourceId });
    expect(organizePlan.status).toBe(200);
    const organizeUnconfirmed = await call(all, "/jobs/local-organize", LOCAL, { sourceId: source.sourceId, confirmExternalAi: false });
    expect(organizeUnconfirmed.status).toBe(428);
    expect(organizeUnconfirmed.body).toContain("captions and day notes");

    const tripPlan = await call(all, "/jobs/local-trip/plan", LOCAL, {
      sourceId: source.sourceId,
      startDate: "2025-04-12",
      endDate: "2025-04-12",
    });
    expect(tripPlan.status).toBe(200);
    expect(JSON.parse(tripPlan.body)).toMatchObject({
      days: 1,
      missingSummaries: 1,
      daySummaryCalls: 0,
      willWriteNarrative: false,
      modelCalls: 0,
    });
    const tripUnconfirmed = await call(all, "/jobs/local-trip", LOCAL, {
      sourceId: source.sourceId,
      startDate: "2025-04-12",
      endDate: "2025-04-12",
      confirmExternalAi: false,
    });
    expect(tripUnconfirmed.status).toBe(428);

    const translatePlan = await call(all, "/jobs/local-translate/plan", LOCAL, { sourceId: source.sourceId, lang: "zh-Hans", scope: "all" });
    expect(translatePlan.status).toBe(200);
    const translateUnconfirmed = await call(all, "/jobs/local-translate", LOCAL, {
      sourceId: source.sourceId,
      lang: "zh-Hans",
      scope: "all",
      confirmExternalAi: false,
    });
    expect(translateUnconfirmed.status).toBe(428);

    // A scan that loses its drive mid-way is not a successful scan, even
    // though the records already fingerprinted are kept in the host index.
    const partialDir = join(volume, "partial");
    await mkdir(join(partialDir, "2025-05"), { recursive: true });
    await writeFile(join(partialDir, "2025-05", "IMG_20250512_143022.jpg"), "dated fixture bytes");
    // A link is deliberately not traversed: the directory walk is incomplete
    // even though the ordinary photo above can still be fingerprinted.
    await symlink(volume, join(partialDir, "linked-dir"), process.platform === "win32" ? "junction" : "dir");
    const partialSource = await registerSource({
      volumeRoot: volume,
      relativeDir: "partial",
      label: "Partial source",
    });
    const partialAccepted = await call(all, "/jobs/local-scan", LOCAL, {
      sourceId: partialSource.sourceId,
      volumeRoots: [volume],
      mode: "full",
    });
    expect(partialAccepted.status).toBe(202);
    const partialJobId = (JSON.parse(partialAccepted.body) as { id: string }).id;
    await expect(waitForTerminal(partialJobId, jobsApi)).rejects.toThrow(/Local scan incomplete/);
    const partialJob = jobsApi.getJob(partialJobId);
    expect(partialJob?.status).toBe("failed");
    expect(partialJob?.error).toContain("Local scan incomplete");
    expect(partialJob?.error).toContain("could not be read in full");
    expect(partialJob?.error).toContain("Existing photos were kept");
    expect(partialJob?.result).toBeNull();
    expect(
      existsSync(join(home, "data", "local", "sources", partialSource.sourceId, "photos", "2025-05.json")),
    ).toBe(true);
    const partialRegistry = await readRegistry();
    expect(partialRegistry.sources.find((s) => s.sourceId === partialSource.sourceId)?.lastFullScanAt).toBeNull();
  }, 20_000);
});
