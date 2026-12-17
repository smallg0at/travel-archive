import { afterEach, describe, expect, it } from "vitest";
import type { IncomingMessage, ServerResponse } from "node:http";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SCHEMA_VERSION } from "@travel-archive/shared";
import { localSourceRoutes } from "../src/server/routes/localSources.js";
import type { RouteContext } from "../src/server/routes/context.js";
import type { Route } from "../src/server/http.js";
import type { ArchiveIndexFile, PhotoRecord, PhotoShard, SearchIndexFile } from "@travel-archive/shared";
import {
  applyUsbMirror,
  inspectUsbMirror,
  UsbMirrorError,
} from "../src/localUsbMirror.js";
import { MIRROR_DIR } from "../src/localMirror.js";
import { MIRROR_BASELINE_FILE } from "../src/localMirrorState.js";
import { saveLocalSearchIndex, saveLocalShard } from "../src/localArchiveStore.js";
import {
  readRegistry,
  setSourceMirror,
  SOURCE_MARKER_FILE,
} from "../src/localSources.js";

const SOURCE_ID = "local-usbfixture01";
const MONTH = "2025-04";

let home = "";
let volume = "";
const previousHome = process.env.ARCHIVE_HOME;

afterEach(async () => {
  if (previousHome === undefined) delete process.env.ARCHIVE_HOME;
  else process.env.ARCHIVE_HOME = previousHome;
  await Promise.all([home, volume].filter(Boolean).map((dir) => rm(dir, { recursive: true, force: true })));
  home = "";
  volume = "";
});

function photo(): PhotoRecord {
  return {
    id: `local:${SOURCE_ID}:2025/04/a.jpg`,
    fileName: "a.jpg",
    oneDrivePath: "",
    month: MONTH,
    source: {
      kind: "local",
      sourceId: SOURCE_ID,
      relativePath: "2025/04/a.jpg",
      fingerprint: "sha256:fixture",
    },
    takenAt: "2025-04-12T10:00:00.000Z",
    dateSource: "exif",
    timeSuspect: false,
    width: 1200,
    height: 800,
    bytes: 1234,
    video: null,
    gps: null,
    place: null,
    caption: "Fixture caption",
    tags: ["fixture"],
    contentType: "scene",
    extractedText: null,
    notable: false,
    quality: null,
    visibility: null,
    screenshot: null,
    sensitive: null,
    inheritedFrom: null,
  } as PhotoRecord;
}

function indexFile(): ArchiveIndexFile {
  const id = photo().id;
  return {
    schemaVersion: SCHEMA_VERSION,
    generatedAt: "2025-04-12T10:00:00.000Z",
    months: [
      {
        month: MONTH,
        label: "April 2025",
        photoCount: 1,
        representativeCount: 1,
        analyzedCount: 1,
        coverPhotoId: id,
      },
    ],
    sections: [
      {
        kind: "year",
        year: 2025,
        days: [
          {
            date: "2025-04-12",
            place: null,
            summary: "Fixture day",
            photoIds: [id],
            note: null,
            summarizedNote: null,
            edits: null,
            sourceGroups: null,
          },
        ],
      } as ArchiveIndexFile["sections"][number],
    ],
  } as ArchiveIndexFile;
}

function shardFile(): PhotoShard {
  const p = photo();
  return { month: MONTH, generatedAt: "2025-04-12T10:00:00.000Z", photos: { [p.id]: p } };
}

function searchFile(): SearchIndexFile {
  return {
    schemaVersion: 2,
    builtAt: "2025-04-12T10:00:00.000Z",
    idPrefix: "",
    photos: [[photo().id, "2025-04-12", "fixture caption", "fixture"]],
    days: [],
    trips: [],
  };
}

async function writeJson(file: string, value: unknown): Promise<string> {
  const body = JSON.stringify(value, null, 2);
  await mkdir(join(file, ".."), { recursive: true });
  await writeFile(file, body, "utf-8");
  return body;
}

async function makeUsbFixture(): Promise<{ sourceDir: string; mirror: string }> {
  volume = await mkdtemp(join(tmpdir(), "usb-mirror-volume-"));
  const sourceDir = join(volume, "photos");
  const mirror = join(sourceDir, MIRROR_DIR);
  await mkdir(mirror, { recursive: true });
  await writeFile(
    join(sourceDir, SOURCE_MARKER_FILE),
    `${JSON.stringify({ version: 1, sourceId: SOURCE_ID, label: "USB fixture", createdAt: "2025-04-01T00:00:00.000Z" }, null, 2)}\n`,
    "utf-8",
  );
  await writeJson(join(mirror, "index.json"), indexFile());
  await writeJson(join(mirror, "photos", `${MONTH}.json`), shardFile());
  await writeJson(join(mirror, "search.json"), searchFile());
  await writeJson(join(mirror, "home.json"), {
    schemaVersion: 2,
    builtAt: "2025-04-12T10:00:00.000Z",
    places: [],
    totals: { placed: 0, photos: 1, days: 1, countries: 0 },
  });
  return { sourceDir, mirror };
}

describe("USB mirror inspection and import", () => {
  it("inspects a plain folder as a registration and refuses to import it", async () => {
    home = await mkdtemp(join(tmpdir(), "usb-mirror-home-"));
    volume = await mkdtemp(join(tmpdir(), "usb-mirror-volume-"));
    process.env.ARCHIVE_HOME = home;
    const plain = join(volume, "ordinary");
    await mkdir(plain);
    await expect(inspectUsbMirror(plain)).resolves.toEqual({ kind: "register", label: "ordinary" });
    await expect(applyUsbMirror(plain)).rejects.toMatchObject({ code: "not-a-mirror" });
    expect(existsSync(join(plain, SOURCE_MARKER_FILE))).toBe(false);
  });

  it("imports a valid mirror into a fresh host store without changing the USB or starting a scan", async () => {
    home = await mkdtemp(join(tmpdir(), "usb-mirror-home-"));
    process.env.ARCHIVE_HOME = home;
    const { sourceDir, mirror } = await makeUsbFixture();
    const beforeIndex = await readFile(join(mirror, "index.json"), "utf-8");
    const beforeShard = await readFile(join(mirror, "photos", `${MONTH}.json`), "utf-8");
    const markerBefore = await readFile(join(sourceDir, SOURCE_MARKER_FILE), "utf-8");

    const inspected = await inspectUsbMirror(sourceDir);
    expect(inspected).toEqual({
      kind: "import",
      mirror: {
        sourceId: SOURCE_ID,
        label: "USB fixture",
        months: 1,
        photos: 1,
        schemaVersion: SCHEMA_VERSION,
        generatedAt: "2025-04-12T10:00:00.000Z",
      },
    });

    const result = await applyUsbMirror(sourceDir);
    expect(result.action).toBe("imported");
    expect(result.source).toMatchObject({ sourceId: SOURCE_ID, label: "USB fixture", mirror: true });
    expect(result.pulled).toBe(4);
    expect(result.pushed).toBe(0);
    const hostRoot = join(home, "data", "local", "sources", SOURCE_ID);
    expect(await readFile(join(hostRoot, "index.json"), "utf-8")).toBe(beforeIndex);
    expect(await readFile(join(hostRoot, "photos", `${MONTH}.json`), "utf-8")).toBe(beforeShard);
    expect(existsSync(join(hostRoot, MIRROR_BASELINE_FILE))).toBe(true);
    expect(await readFile(join(sourceDir, SOURCE_MARKER_FILE), "utf-8")).toBe(markerBefore);
    expect(await readFile(join(mirror, "index.json"), "utf-8")).toBe(beforeIndex);
    expect(existsSync(join(sourceDir, MIRROR_DIR, MIRROR_BASELINE_FILE))).toBe(false);
    expect(existsSync(join(home, "data", "jobs"))).toBe(false);
    expect((await readRegistry()).sources).toHaveLength(1);

    const again = await inspectUsbMirror(sourceDir);
    expect(again.kind).toBe("sync");
  });

  it("exposes inspect and import only on loopback and returns conflict status on sync conflicts", async () => {
    home = await mkdtemp(join(tmpdir(), "usb-mirror-home-"));
    process.env.ARCHIVE_HOME = home;
    const { sourceDir, mirror } = await makeUsbFixture();
    const localRoute = (path: string, method: "POST", who: string, data: unknown) => {
      const routes = localSourceRoutes({
        access: { isLocal: (req: IncomingMessage) => req.socket.remoteAddress === "127.0.0.1" },
      } as unknown as RouteContext);
      const entry = routes.find(([pattern, verb]) => verb === method && pattern.test(path)) as Route;
      if (!entry) throw new Error(`No route for ${path}`);
      const [pattern, , handler] = entry;
      const encoded = Buffer.from(JSON.stringify(data));
      const req = {
        method,
        url: path,
        headers: { "content-type": "application/json" },
        socket: { remoteAddress: who },
        async *[Symbol.asyncIterator]() {
          yield encoded;
        },
      } as unknown as IncomingMessage;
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
      return handler(req, res, pattern.exec(path)?.slice(1) ?? [], {} as RouteContext).then(() => ({
        status,
        body: JSON.parse(body) as Record<string, unknown>,
      }));
    };

    const remote = await localRoute("/sources/local/inspect", "POST", "192.168.1.40", { directoryPath: sourceDir });
    expect(remote.status).toBe(404);
    const invalid = await localRoute("/sources/local/inspect", "POST", "127.0.0.1", { directoryPath: "relative/path" });
    expect(invalid.status).toBe(400);
    expect(invalid.body.code).toBe("invalid-path");
    const inspected = await localRoute("/sources/local/inspect", "POST", "127.0.0.1", { directoryPath: sourceDir });
    expect(inspected.status).toBe(200);
    expect(inspected.body).toMatchObject({ kind: "import", mirror: { sourceId: SOURCE_ID, label: "USB fixture" } });

    const remoteImport = await localRoute("/sources/local/import", "POST", "192.168.1.40", { directoryPath: sourceDir });
    expect(remoteImport.status).toBe(404);
    const applied = await localRoute("/sources/local/import", "POST", "127.0.0.1", { directoryPath: sourceDir });
    expect(applied.status).toBe(200);
    expect(applied.body).toMatchObject({ action: "imported", source: { sourceId: SOURCE_ID } });

    const hostRoot = join(home, "data", "local", "sources", SOURCE_ID);
    await writeJson(join(hostRoot, "home.json"), { schemaVersion: 2, builtAt: "2025-05-01T00:00:00.000Z", places: [], totals: { placed: 0, photos: 1, days: 1, countries: 0 }, marker: "host" });
    await writeJson(join(mirror, "home.json"), { schemaVersion: 2, builtAt: "2025-05-02T00:00:00.000Z", places: [], totals: { placed: 0, photos: 1, days: 1, countries: 0 }, marker: "mirror" });
    const conflict = await localRoute("/sources/local/import", "POST", "127.0.0.1", { directoryPath: sourceDir });
    expect(conflict.status).toBe(409);
    expect(conflict.body).toMatchObject({ code: "sync-conflict", conflicts: ["home.json"], canPreferLocal: true });
    const resolved = await localRoute("/sources/local/import", "POST", "127.0.0.1", {
      directoryPath: sourceDir,
      resolution: "mirror",
    });
    expect(resolved.status).toBe(200);
    expect(resolved.body).toMatchObject({ action: "synced", pulled: 1, pushed: 0 });
  });

  it("rejects a corrupted mirror instead of falling back to registration", async () => {
    home = await mkdtemp(join(tmpdir(), "usb-mirror-home-"));
    process.env.ARCHIVE_HOME = home;
    const { sourceDir, mirror } = await makeUsbFixture();
    await writeFile(join(mirror, "index.json"), "{not json", "utf-8");
    await expect(inspectUsbMirror(sourceDir)).rejects.toMatchObject({ code: "mirror-corrupt" });
    await rm(join(mirror, "index.json"));
    await expect(inspectUsbMirror(sourceDir)).rejects.toMatchObject({ code: "mirror-incomplete" });
    const newer = { ...indexFile(), schemaVersion: SCHEMA_VERSION + 1 };
    await writeJson(join(mirror, "index.json"), newer);
    await expect(inspectUsbMirror(sourceDir)).rejects.toMatchObject({ code: "mirror-unsupported" });
  });
});

describe("USB mirror sync", () => {
  async function importedHome() {
    home = await mkdtemp(join(tmpdir(), "usb-mirror-home-"));
    process.env.ARCHIVE_HOME = home;
    const fixture = await makeUsbFixture();
    const result = await applyUsbMirror(fixture.sourceDir);
    expect(result.action).toBe("imported");
    return fixture;
  }

  it("treats automatic host saves as already synced and pulls mirror-only changes", async () => {
    const { sourceDir, mirror } = await importedHome();
    const hostRoot = join(home, "data", "local", "sources", SOURCE_ID);
    await saveLocalShard(SOURCE_ID, shardFile());
    // saveLocalShard mirrored the same bytes and advanced the baseline.
    const same = await applyUsbMirror(sourceDir);
    expect(same).toMatchObject({ action: "synced", pulled: 0, pushed: 0, mirrorError: null });
    expect(same.unchanged).toBeGreaterThanOrEqual(4);

    const nextSearch = searchFile();
    nextSearch.photos = [[photo().id, "2025-04-12", "caption from another computer", "fixture"]];
    const mirrorSearch = await writeJson(join(mirror, "search.json"), nextSearch);
    expect(await readFile(join(hostRoot, "search.json"), "utf-8")).not.toBe(mirrorSearch);
    const pulled = await applyUsbMirror(sourceDir);
    expect(pulled).toMatchObject({ action: "synced", pulled: 1, pushed: 0, mirrorError: null });
    expect(await readFile(join(hostRoot, "search.json"), "utf-8")).toBe(mirrorSearch);
    expect(await applyUsbMirror(sourceDir)).toMatchObject({ pulled: 0, pushed: 0 });
  });

  it("pushes host-only changes when the mirror is enabled and skips them when it is off", async () => {
    const { sourceDir, mirror } = await importedHome();
    const hostRoot = join(home, "data", "local", "sources", SOURCE_ID);
    await setSourceMirror(SOURCE_ID, false);
    const search = searchFile();
    search.photos = [[photo().id, "2025-04-12", "new host caption", "fixture"]];
    await saveLocalSearchIndex(SOURCE_ID, search);
    const skipped = await applyUsbMirror(sourceDir);
    expect(skipped).toMatchObject({ pushed: 0, localOnly: 1, mirrorError: null });
    expect(JSON.parse(await readFile(join(mirror, "search.json"), "utf-8"))).toEqual(searchFile());

    await setSourceMirror(SOURCE_ID, true);
    const pushed = await applyUsbMirror(sourceDir);
    expect(pushed).toMatchObject({ pushed: 1, pulled: 0, localOnly: 0, mirrorError: null });
    expect(JSON.parse(await readFile(join(mirror, "search.json"), "utf-8"))).toEqual(search);
    // Baseline advanced, so the next sync has nothing to do.
    expect(await applyUsbMirror(sourceDir)).toMatchObject({ pushed: 0, pulled: 0 });
  });

  it("stops on conflicting changes and applies the chosen side only after confirmation", async () => {
    const { sourceDir, mirror } = await importedHome();
    const hostRoot = join(home, "data", "local", "sources", SOURCE_ID);
    const hostHome = { schemaVersion: 2, builtAt: "2025-05-01T00:00:00.000Z", places: [], totals: { placed: 0, photos: 1, days: 1, countries: 0 }, marker: "host" };
    const mirrorHome = { ...hostHome, marker: "mirror", builtAt: "2025-05-02T00:00:00.000Z" };
    const hostText = await writeJson(join(hostRoot, "home.json"), hostHome);
    const mirrorText = await writeJson(join(mirror, "home.json"), mirrorHome);

    let conflict: UsbMirrorError | null = null;
    try {
      await applyUsbMirror(sourceDir);
    } catch (error) {
      conflict = error as UsbMirrorError;
    }
    expect(conflict).toBeInstanceOf(UsbMirrorError);
    expect(conflict?.code).toBe("sync-conflict");
    expect(conflict?.conflicts).toEqual(["home.json"]);
    expect(conflict?.canPreferLocal).toBe(true);
    expect(await readFile(join(hostRoot, "home.json"), "utf-8")).toBe(hostText);
    expect(await readFile(join(mirror, "home.json"), "utf-8")).toBe(mirrorText);

    const keepMirror = await applyUsbMirror(sourceDir, { resolution: "mirror" });
    expect(keepMirror).toMatchObject({ pulled: 1, pushed: 0, mirrorError: null });
    expect(await readFile(join(hostRoot, "home.json"), "utf-8")).toBe(mirrorText);

    // Both sides change again; now choose the host copy and push it to USB.
    const hostText2 = await writeJson(join(hostRoot, "home.json"), { ...hostHome, marker: "host-2" });
    await writeJson(join(mirror, "home.json"), { ...mirrorHome, marker: "mirror-2" });
    const keepLocal = await applyUsbMirror(sourceDir, { resolution: "local" });
    expect(keepLocal).toMatchObject({ pushed: 1, pulled: 0, mirrorError: null });
    expect(await readFile(join(mirror, "home.json"), "utf-8")).toBe(hostText2);

    // A read-only mirror stops local-wins without touching either copy.
    await writeJson(join(hostRoot, "home.json"), { ...hostHome, marker: "host-3" });
    await writeJson(join(mirror, "home.json"), { ...mirrorHome, marker: "mirror-3" });
    await setSourceMirror(SOURCE_ID, false);
    let offConflict: UsbMirrorError | null = null;
    try {
      await applyUsbMirror(sourceDir);
    } catch (error) {
      offConflict = error as UsbMirrorError;
    }
    expect(offConflict?.code).toBe("sync-conflict");
    expect(offConflict?.canPreferLocal).toBe(false);
    await expect(applyUsbMirror(sourceDir, { resolution: "local" })).rejects.toMatchObject({
      code: "mirror-disabled",
    });
  });
});
