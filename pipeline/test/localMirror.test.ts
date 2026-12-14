import { afterEach, describe, expect, it } from "vitest";
import type { IncomingMessage, ServerResponse } from "node:http";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  emptyLocalIndex,
  emptyLocalShard,
  emptyLocalTranslations,
  saveLocalIndex,
  saveLocalShard,
  saveLocalTranslations,
} from "../src/localArchiveStore.js";
import { registerSource, readRegistry } from "../src/localSources.js";
import { MIRROR_DIR } from "../src/localMirror.js";
import { localSourceRoutes } from "../src/server/routes/localSources.js";
import { runLocalScan } from "../src/jobs/localScan.js";
import type { RouteContext } from "../src/server/routes/context.js";
import type { Route } from "../src/server/http.js";

let home = "";
let volume = "";
const previousHome = process.env.ARCHIVE_HOME;

function request(path: string, data: unknown): IncomingMessage {
  const body = Buffer.from(JSON.stringify(data));
  return {
    method: "POST",
    url: path,
    headers: { "content-type": "application/json" },
    socket: { remoteAddress: "127.0.0.1" },
    async *[Symbol.asyncIterator]() {
      yield body;
    },
  } as unknown as IncomingMessage;
}

async function callMirror(sourceId: string, mirror: boolean) {
  const all = localSourceRoutes({
    access: { isLocal: () => true },
  } as unknown as RouteContext);
  const path = "/sources/local/mirror";
  const route = all.find(([pattern, verb]) => verb === "POST" && pattern.test(path)) as Route;
  const [pattern, , handler] = route;
  let status = 0;
  let text = "";
  const res = {
    setHeader: () => undefined,
    writeHead: (code: number) => {
      status = code;
    },
    end: (chunk?: unknown) => {
      text = typeof chunk === "string" ? chunk : String(chunk ?? "");
    },
  } as unknown as ServerResponse;
  await handler(request(path, { sourceId, mirror }), res, pattern.exec(path)?.slice(1) ?? [], {} as RouteContext);
  return { status, body: JSON.parse(text) as Record<string, unknown> };
}

afterEach(async () => {
  if (previousHome === undefined) delete process.env.ARCHIVE_HOME;
  else process.env.ARCHIVE_HOME = previousHome;
  await Promise.all([home, volume].filter(Boolean).map((dir) => rm(dir, { recursive: true, force: true })));
  home = "";
  volume = "";
});

describe("local source metadata mirror", () => {
  it("writes byte-identical host and source-folder copies, and can be turned off without scanning", async () => {
    home = await mkdtemp(join(tmpdir(), "local-mirror-home-"));
    volume = await mkdtemp(join(tmpdir(), "local-mirror-volume-"));
    process.env.ARCHIVE_HOME = home;
    const sourceDir = join(volume, "photos");
    await mkdir(sourceDir);
    const source = await registerSource({ volumeRoot: volume, relativeDir: "photos", label: "Mirror fixture" });
    expect(source.mirror).toBe(true);
    expect(source.mirrorLastWriteAt).toBeNull();

    await saveLocalIndex(source.sourceId, emptyLocalIndex());
    await saveLocalShard(source.sourceId, emptyLocalShard("2025-04"));
    await saveLocalTranslations(source.sourceId, "zh-Hans", "index", emptyLocalTranslations(source.sourceId, "zh-Hans", "index"));

    const mirror = join(sourceDir, MIRROR_DIR);
    const pairs = [
      ["index.json", "index.json"],
      [join("photos", "2025-04.json"), join("photos", "2025-04.json")],
      [join("i18n", "zh-Hans", "index.json"), join("i18n", "zh-Hans", "index.json")],
    ];
    for (const [hostRel, mirrorRel] of pairs) {
      const host = await readFile(join(home, "data", "local", "sources", source.sourceId, hostRel), "utf-8");
      const copy = await readFile(join(mirror, mirrorRel), "utf-8");
      expect(copy).toBe(host);
    }
    const afterWrite = (await readRegistry()).sources[0];
    expect(afterWrite.mirrorLastWriteAt).toBeTruthy();
    expect(afterWrite.mirrorLastError).toBeNull();

    // A scan backfill skips files whose mirror copy is already byte-identical.
    const beforeBackfill = (await stat(join(mirror, "photos", "2025-04.json"))).mtimeMs;
    const { mirrorLocalArchive } = await import("../src/localMirror.js");
    await mirrorLocalArchive(source.sourceId);
    expect((await stat(join(mirror, "photos", "2025-04.json"))).mtimeMs).toBe(beforeBackfill);

    // Turning the switch off changes only the registry: no scan, no file rewrite.
    const off = await callMirror(source.sourceId, false);
    expect(off.status).toBe(200);
    expect(off.body.mirror).toBe(false);
    const oldMirror = await readFile(join(mirror, "index.json"), "utf-8");
    await saveLocalIndex(source.sourceId, emptyLocalIndex());
    expect(await readFile(join(mirror, "index.json"), "utf-8")).toBe(oldMirror);
    const hostAfter = await readFile(join(home, "data", "local", "sources", source.sourceId, "index.json"), "utf-8");
    expect(hostAfter).not.toBe(oldMirror);
  });

  it("keeps the host save working when the mirror target is blocked", async () => {
    home = await mkdtemp(join(tmpdir(), "local-mirror-blocked-home-"));
    volume = await mkdtemp(join(tmpdir(), "local-mirror-blocked-volume-"));
    process.env.ARCHIVE_HOME = home;
    const sourceDir = join(volume, "photos");
    await mkdir(sourceDir);
    const source = await registerSource({ volumeRoot: volume, relativeDir: "photos", label: "Blocked mirror" });
    // A file where the mirror folder should be simulates a read-only or
    // otherwise unwritable destination without relying on OS chmod semantics.
    await writeFile(join(sourceDir, MIRROR_DIR), "not a directory");
    await expect(saveLocalShard(source.sourceId, emptyLocalShard("2025-04"))).resolves.toBeUndefined();
    expect(existsSync(join(home, "data", "local", "sources", source.sourceId, "photos", "2025-04.json"))).toBe(true);
    const blocked = (await readRegistry()).sources[0];
    expect(blocked.mirrorLastError).toBeTruthy();
    expect((await stat(join(sourceDir, MIRROR_DIR))).isFile()).toBe(true);

    // Removing the obstacle lets a later save clear the error.
    await rm(join(sourceDir, MIRROR_DIR));
    await saveLocalShard(source.sourceId, emptyLocalShard("2025-04"));
    const recovered = (await readRegistry()).sources[0];
    expect(recovered.mirrorLastError).toBeNull();
    expect(recovered.mirrorLastWriteAt).toBeTruthy();
    expect(existsSync(join(sourceDir, MIRROR_DIR, "photos", "2025-04.json"))).toBe(true);
  });

  it("mirrors a real scan and ignores the mirror folder on the next scan", async () => {
    home = await mkdtemp(join(tmpdir(), "local-mirror-scan-home-"));
    volume = await mkdtemp(join(tmpdir(), "local-mirror-scan-volume-"));
    process.env.ARCHIVE_HOME = home;
    const sourceDir = join(volume, "photos");
    await mkdir(join(sourceDir, "2025-04"), { recursive: true });
    await writeFile(join(sourceDir, "2025-04", "IMG_20250412_143022.jpg"), "fixture image bytes");
    const source = await registerSource({ volumeRoot: volume, relativeDir: "photos", label: "Scan mirror" });
    const run = () => runLocalScan({ sourceId: source.sourceId, label: source.label, rootPath: sourceDir }, () => {});
    const first = await run();
    expect(first.result).toMatchObject({ scanned: 1, indexed: 1 });

    const mirror = join(sourceDir, MIRROR_DIR);
    for (const rel of ["index.json", "home.json", join("photos", "2025-04.json")]) {
      const host = await readFile(join(home, "data", "local", "sources", source.sourceId, rel), "utf-8");
      expect(await readFile(join(mirror, rel), "utf-8")).toBe(host);
    }
    // The mirror contains JSON only, and a rescan does not index it as media.
    const second = await run();
    expect(second.result).toMatchObject({ scanned: 1, indexed: 1 });

    // A rescan that changes no month still backfills a missing mirror copy.
    await rm(mirror, { recursive: true, force: true });
    const third = await run();
    expect(third.result).toMatchObject({ scanned: 1, indexed: 1, removed: 0 });
    expect(existsSync(join(mirror, "index.json"))).toBe(true);
    expect(existsSync(join(mirror, "photos", "2025-04.json"))).toBe(true);
  });
});
