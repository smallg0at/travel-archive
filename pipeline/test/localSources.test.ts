import { afterEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  LocalSourceError,
  SOURCE_MARKER_FILE,
  defaultRegistryPath,
  LEGACY_REGISTRY_VERSION,
  inspectSourceMarker,
  isSourceId,
  ensureRegistryVersionForSource,
  REGISTRY_VERSION,
  markFullScan,
  normalizeRelativeDir,
  readRegistry,
  readSourceMarker,
  recordMount,
  registerSource,
  removeSource,
  resolveSource,
  resolveSources,
  sourceDir,
  writeRegistry,
  writeSourceMarker,
  type LocalSourceErrorCode,
  type LocalSourceRegistration,
  type SourceMarker,
} from "../src/localSources.js";
import { archiveHome } from "../src/paths.js";

/**
 * Everything here runs against `mkdtemp` fixtures. No real volume is mounted,
 * no OneDrive path is read, and the registry is always an explicit temp file —
 * `pipeline/data` is never touched even though the vitest setup gives this run
 * its own ARCHIVE_HOME.
 */

const NOW = "2026-12-14T06:20:41.000Z";
const CARD_A = "local-aaaaaaaaaaaaaaaa";
const CARD_B = "local-bbbbbbbbbbbbbbbb";

const dirs: string[] = [];

async function tempDir(prefix = "local-sources-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function throwsCode(fn: () => unknown, code: LocalSourceErrorCode): void {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(LocalSourceError);
  expect((caught as LocalSourceError).code).toBe(code);
}

async function rejectsCode(promise: Promise<unknown>, code: LocalSourceErrorCode): Promise<void> {
  await expect(promise).rejects.toBeInstanceOf(LocalSourceError);
  await expect(promise).rejects.toMatchObject({ code });
}

function markerFor(sourceId: string, label = "Card"): SourceMarker {
  return { version: 1, sourceId, label, createdAt: NOW };
}

async function registerCard(
  relativeDir = "DCIM/photos",
  registry?: string,
): Promise<{ root: string; dir: string; entry: LocalSourceRegistration; registry: string }> {
  const file = registry ?? join(await tempDir("registry-"), "sources.json");
  const root = await tempDir("volume-");
  const dir = join(root, ...relativeDir.split("/"));
  await mkdir(dir, { recursive: true });
  const entry = await registerSource({ volumeRoot: root, relativeDir, label: "Card", now: NOW }, file);
  return { root, dir, entry, registry: file };
}

describe("normalizeRelativeDir", () => {
  it("accepts Windows and POSIX spellings and normalises them to one", () => {
    expect(normalizeRelativeDir("DCIM\\100CANON")).toBe("DCIM/100CANON");
    expect(normalizeRelativeDir("./DCIM//2024/")).toBe("DCIM/2024");
    expect(normalizeRelativeDir("DCIM/./2024")).toBe("DCIM/2024");
  });

  it("treats the volume root as the empty path", () => {
    expect(normalizeRelativeDir("")).toBe("");
    expect(normalizeRelativeDir(".")).toBe("");
    expect(normalizeRelativeDir("./")).toBe("");
  });

  it("refuses traversal instead of sanitising it", () => {
    for (const hostile of ["..", "../photos", "DCIM/../../etc", "DCIM/..", "a/./../b"]) {
      throwsCode(() => normalizeRelativeDir(hostile), "invalid-path");
    }
  });

  it("refuses absolute paths, drive letters and UNC roots", () => {
    for (const hostile of ["/tmp/photos", "\\\\server\\share", "C:\\DCIM", "c:/DCIM", "//server/share"]) {
      throwsCode(() => normalizeRelativeDir(hostile), "invalid-path");
    }
  });

  it("refuses NTFS streams and NUL bytes", () => {
    throwsCode(() => normalizeRelativeDir("DCIM:secret"), "invalid-path");
    throwsCode(() => normalizeRelativeDir("DCIM\0photos"), "invalid-path");
  });
});

describe("sourceDir", () => {
  it("joins a relative directory under the volume root", async () => {
    const root = await tempDir();
    expect(sourceDir(root, "DCIM/photos")).toBe(join(root, "DCIM", "photos"));
  });

  it("refuses a relative root and an escaping directory", async () => {
    throwsCode(() => sourceDir("not-absolute", "DCIM"), "invalid-path");
    const root = await tempDir();
    throwsCode(() => sourceDir(root, ".."), "invalid-path");
  });
});

describe("source marker", () => {
  it("writes and reads the identity on the card", async () => {
    const dir = await tempDir();
    const marker = await writeSourceMarker(dir, markerFor(CARD_A, "  Camera card  "));

    expect(marker).toEqual({ version: 1, sourceId: CARD_A, label: "Camera card", createdAt: NOW });
    expect(await readSourceMarker(dir)).toEqual(marker);
    expect(await readdir(dir)).toEqual([SOURCE_MARKER_FILE]);

    const text = await readFile(join(dir, SOURCE_MARKER_FILE), "utf-8");
    expect(text.endsWith("\n")).toBe(true);
    expect(JSON.parse(text)).toMatchObject({ version: 1, sourceId: CARD_A });
  });

  it("reports a missing marker as missing, not as an error", async () => {
    const dir = await tempDir();
    await expect(inspectSourceMarker(dir)).resolves.toEqual({ state: "missing" });
    await expect(readSourceMarker(dir)).resolves.toBeNull();
  });

  it("reports a broken marker as invalid so it is never mistaken for a new card", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, SOURCE_MARKER_FILE), "{ not json", "utf-8");
    const broken = await inspectSourceMarker(dir);
    expect(broken.state).toBe("invalid");

    await writeFile(join(dir, SOURCE_MARKER_FILE), JSON.stringify({ version: 99, sourceId: CARD_A }), "utf-8");
    await expect(inspectSourceMarker(dir)).resolves.toMatchObject({ state: "invalid" });

    await writeFile(join(dir, SOURCE_MARKER_FILE), JSON.stringify({ version: 1, sourceId: "nope" }), "utf-8");
    await expect(inspectSourceMarker(dir)).resolves.toMatchObject({ state: "invalid" });
  });

  it("refuses to write an invalid identity", async () => {
    const dir = await tempDir();
    await expect(writeSourceMarker(dir, { ...markerFor(CARD_A), sourceId: "x" })).rejects.toMatchObject({
      code: "invalid-marker",
    });
    await expect(writeSourceMarker(dir, { ...markerFor(CARD_A), label: "   " })).rejects.toMatchObject({
      code: "invalid-label",
    });
    expect(await readdir(dir)).toEqual([]);
  });

  it("refuses a marker that is a symlink rather than a regular file", async (context) => {
    const dir = await tempDir();
    const other = await tempDir();
    const target = join(other, "marker.json");
    await writeFile(target, JSON.stringify(markerFor(CARD_A)), "utf-8");
    try {
      await symlink(target, join(dir, SOURCE_MARKER_FILE), "file");
    } catch {
      // Sealing a file symlink needs a privilege Windows does not always grant.
      context.skip();
      return;
    }
    await expect(inspectSourceMarker(dir)).resolves.toMatchObject({ state: "invalid" });
  });
});

describe("registry file", () => {
  it("lives under data/local, beside no OneDrive path", () => {
    expect(defaultRegistryPath()).toBe(join(archiveHome(), "data", "local", "sources.json"));
  });

  it("reads as empty when it has never been written", async () => {
    const file = join(await tempDir(), "sources.json");
    await expect(readRegistry(file)).resolves.toEqual({ version: REGISTRY_VERSION, sources: [] });
  });

  it("refuses to read a corrupt registry instead of answering 'no sources'", async () => {
    const file = join(await tempDir(), "sources.json");
    await writeFile(file, "{ not json", "utf-8");
    await rejectsCode(readRegistry(file), "registry-corrupt");

    await writeFile(file, JSON.stringify({ version: 99, sources: [] }), "utf-8");
    await rejectsCode(readRegistry(file), "unsupported-registry-version");

    await writeFile(
      file,
      JSON.stringify({
        version: 1,
        sources: [
          {
            sourceId: CARD_A,
            label: "a",
            relativeDir: "DCIM",
            ignore: [],
            registeredAt: NOW,
            lastMountPath: null,
            lastFullScanAt: null,
          },
          {
            sourceId: CARD_A,
            label: "again",
            relativeDir: "OTHER",
            ignore: [],
            registeredAt: NOW,
            lastMountPath: null,
            lastFullScanAt: null,
          },
        ],
      }),
      "utf-8",
    );
    await rejectsCode(readRegistry(file), "registry-corrupt");
  });

  it("refuses an entry whose stored path escapes its volume root", async () => {
    const file = join(await tempDir(), "sources.json");
    await writeFile(
      file,
      JSON.stringify({
        version: 1,
        sources: [
          {
            sourceId: CARD_A,
            label: "a",
            relativeDir: "../outside",
            ignore: [],
            registeredAt: NOW,
            lastMountPath: null,
            lastFullScanAt: null,
          },
        ],
      }),
      "utf-8",
    );
    await rejectsCode(readRegistry(file), "registry-corrupt");
  });

  it("writes atomically, with a trailing newline and no temporary left behind", async () => {
    const dir = await tempDir();
    const file = join(dir, "sources.json");
    const entry: LocalSourceRegistration = {
      sourceId: CARD_A,
      label: "Card",
      relativeDir: "DCIM",
      ignore: [],
      registeredAt: NOW,
      lastMountPath: null,
      lastFullScanAt: null,
      mirror: true,
      mirrorLastWriteAt: null,
      mirrorBackfilledAt: null,
      mirrorLastError: null,
    };
    await writeRegistry({ version: REGISTRY_VERSION, sources: [entry] }, file);

    expect((await readdir(dir)).sort()).toEqual(["sources.json"]);
    const text = await readFile(file, "utf-8");
    expect(text.endsWith("\n")).toBe(true);
    await expect(readRegistry(file)).resolves.toEqual({ version: REGISTRY_VERSION, sources: [entry] });
  });

  it("reads v1 without writing, then upgrades it on an explicit source write", async () => {
    const file = join(await tempDir(), "sources.json");
    const entry: LocalSourceRegistration = {
      sourceId: CARD_A,
      label: "Card",
      relativeDir: "DCIM",
      ignore: [],
      registeredAt: NOW,
      lastMountPath: null,
      lastFullScanAt: null,
      mirror: true,
      mirrorLastWriteAt: null,
      mirrorBackfilledAt: null,
      mirrorLastError: null,
    };
    await writeFile(file, JSON.stringify({ version: LEGACY_REGISTRY_VERSION, sources: [entry] }), "utf-8");

    await expect(readRegistry(file)).resolves.toEqual({ version: LEGACY_REGISTRY_VERSION, sources: [entry] });
    expect(JSON.parse(await readFile(file, "utf-8")).version).toBe(LEGACY_REGISTRY_VERSION);

    await ensureRegistryVersionForSource(CARD_A, file);
    await expect(readRegistry(file)).resolves.toEqual({ version: REGISTRY_VERSION, sources: [entry] });
  });
});

describe("registerSource", () => {
  it("writes the marker and a registry entry, and copies no photos", async () => {
    const registryDir = await tempDir("registry-");
    const registry = join(registryDir, "sources.json");
    const root = await tempDir("volume-");
    await mkdir(join(root, "DCIM", "photos"), { recursive: true });

    const entry = await registerSource(
      { volumeRoot: root, relativeDir: "DCIM\\photos", label: "  Camera card  ", now: NOW },
      registry,
    );

    expect(entry).toMatchObject({
      label: "Camera card",
      relativeDir: "DCIM/photos",
      ignore: [],
      registeredAt: NOW,
      lastFullScanAt: null,
    });
    expect(isSourceId(entry.sourceId)).toBe(true);
    expect(entry.lastMountPath).toBe(await realpath(root));

    const marker = await readSourceMarker(join(root, "DCIM", "photos"));
    expect(marker).toMatchObject({ version: 1, sourceId: entry.sourceId, label: "Camera card", createdAt: NOW });
    // The card holds the marker and nothing else: registration is not a scan.
    expect(await readdir(join(root, "DCIM", "photos"))).toEqual([SOURCE_MARKER_FILE]);
    // The registry is one file under data/local, never a shard or an index.
    expect(await readdir(registryDir)).toEqual(["sources.json"]);
    await expect(readRegistry(registry)).resolves.toMatchObject({ sources: [entry] });
  });

  it("reuses an existing identity when the same card is registered again", async () => {
    const registry = join(await tempDir("registry-"), "sources.json");
    const root = await tempDir("volume-");
    await mkdir(join(root, "DCIM"), { recursive: true });

    const first = await registerSource({ volumeRoot: root, relativeDir: "DCIM", label: "Old name", now: NOW }, registry);
    const createdAt = (await readSourceMarker(join(root, "DCIM")))?.createdAt;
    const second = await registerSource(
      { volumeRoot: root, relativeDir: "DCIM", label: "New name", ignore: ["**/*.tmp"], now: "2026-12-15T00:00:00.000Z" },
      registry,
    );

    expect(second.sourceId).toBe(first.sourceId);
    expect(second.registeredAt).toBe(first.registeredAt);
    expect(second.label).toBe("New name");
    expect(second.ignore).toEqual(["**/*.tmp"]);
    expect((await readSourceMarker(join(root, "DCIM")))?.createdAt).toBe(createdAt);
    expect((await readRegistry(registry)).sources).toHaveLength(1);
  });

  it("never overwrites a marker that belongs to another source", async () => {
    const registry = join(await tempDir("registry-"), "sources.json");
    const root = await tempDir("volume-");
    const dir = join(root, "DCIM");
    await mkdir(dir, { recursive: true });
    await writeSourceMarker(dir, markerFor(CARD_B, "Other card"));
    const before = await readFile(join(dir, SOURCE_MARKER_FILE), "utf-8");

    await rejectsCode(
      registerSource({ volumeRoot: root, relativeDir: "DCIM", label: "Mine", sourceId: CARD_A, now: NOW }, registry),
      "marker-conflict",
    );

    expect(await readFile(join(dir, SOURCE_MARKER_FILE), "utf-8")).toBe(before);
    await expect(readRegistry(registry)).resolves.toEqual({ version: REGISTRY_VERSION, sources: [] });
  });

  it("refuses a broken marker rather than replacing it", async () => {
    const registry = join(await tempDir("registry-"), "sources.json");
    const root = await tempDir("volume-");
    const dir = join(root, "DCIM");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, SOURCE_MARKER_FILE), "not json", "utf-8");

    await rejectsCode(registerSource({ volumeRoot: root, relativeDir: "DCIM", label: "Mine", now: NOW }, registry), "invalid-marker");
    expect(await readFile(join(dir, SOURCE_MARKER_FILE), "utf-8")).toBe("not json");
    await expect(readRegistry(registry)).resolves.toEqual({ version: REGISTRY_VERSION, sources: [] });
  });

  it("refuses a path that leaves the volume root, before writing anything", async () => {
    const registry = join(await tempDir("registry-"), "sources.json");
    const root = await tempDir("volume-");

    await rejectsCode(registerSource({ volumeRoot: root, relativeDir: "../outside", label: "Bad", now: NOW }, registry), "invalid-path");
    await expect(readRegistry(registry)).resolves.toEqual({ version: REGISTRY_VERSION, sources: [] });
    expect(await readdir(root)).toEqual([]);
  });

  it("refuses ignore patterns that leave the source", async () => {
    const registry = join(await tempDir("registry-"), "sources.json");
    const root = await tempDir("volume-");
    await mkdir(join(root, "DCIM"), { recursive: true });

    await rejectsCode(
      registerSource({ volumeRoot: root, relativeDir: "DCIM", label: "Card", ignore: ["../*.jpg"], now: NOW }, registry),
      "invalid-path",
    );
    expect(await readdir(join(root, "DCIM"))).toEqual([]);
  });

  it("refuses a missing directory or volume root", async () => {
    const registry = join(await tempDir("registry-"), "sources.json");
    const root = await tempDir("volume-");
    await rejectsCode(registerSource({ volumeRoot: root, relativeDir: "MISSING", label: "Card", now: NOW }, registry), "directory-missing");
    await rejectsCode(
      registerSource({ volumeRoot: join(root, "nope"), relativeDir: "DCIM", label: "Card", now: NOW }, registry),
      "volume-root-missing",
    );
    // An empty root is not a root: it must not quietly become the cwd.
    await rejectsCode(registerSource({ volumeRoot: "", relativeDir: "DCIM", label: "Card", now: NOW }, registry), "invalid-path");
    await rejectsCode(registerSource({ volumeRoot: "relative/root", relativeDir: "DCIM", label: "Card", now: NOW }, registry), "invalid-path");
  });

  it("refuses to touch a corrupt registry", async () => {
    const dir = await tempDir("registry-");
    const registry = join(dir, "sources.json");
    await writeFile(registry, "{ not json", "utf-8");
    const root = await tempDir("volume-");
    await mkdir(join(root, "DCIM"), { recursive: true });

    await rejectsCode(registerSource({ volumeRoot: root, relativeDir: "DCIM", label: "Card", now: NOW }, registry), "registry-corrupt");
    // Refusing before writing the marker leaves the card untouched.
    expect(await readdir(join(root, "DCIM"))).toEqual([]);
  });
});

describe("resolveSource", () => {
  it("finds the card through an explicit volume root", async () => {
    const { root, dir, entry } = await registerCard();
    const resolved = await resolveSource(entry, { volumeRoots: [root] });

    expect(resolved).toMatchObject({
      status: "online",
      sourceId: entry.sourceId,
      relativeDir: "DCIM/photos",
      absoluteDir: await realpath(dir),
      matchedBy: "volume-root",
    });
  });

  it("finds the same source after its drive letter changes", async () => {
    const { entry } = await registerCard();
    const otherRoot = await tempDir("volume-");
    const moved = join(otherRoot, "DCIM", "photos");
    await mkdir(moved, { recursive: true });
    await writeSourceMarker(moved, markerFor(entry.sourceId, "Moved card"));

    const resolved = await resolveSource(entry, { volumeRoots: [otherRoot], useLastMountPath: false });
    expect(resolved).toMatchObject({
      status: "online",
      sourceId: entry.sourceId,
      relativeDir: "DCIM/photos",
      volumeRoot: otherRoot,
    });
  });

  it("can register a source at the volume root itself", async () => {
    const registry = join(await tempDir("registry-"), "sources.json");
    const root = await tempDir("volume-");
    const entry = await registerSource({ volumeRoot: root, relativeDir: "", label: "Root card", now: NOW }, registry);

    expect(entry.relativeDir).toBe("");
    await expect(resolveSource(entry, { volumeRoots: [root], useLastMountPath: false })).resolves.toMatchObject({
      status: "online",
      relativeDir: "",
      absoluteDir: await realpath(root),
    });
  });

  it("answers offline when no candidate carries the card", async () => {
    const { entry } = await registerCard();
    const empty = await tempDir("other-volume-");
    const resolved = await resolveSource(entry, { volumeRoots: [empty], useLastMountPath: false });

    expect(resolved).toMatchObject({ status: "offline", reason: "not-found" });
  });

  it("answers offline when the marker has been removed from the card", async () => {
    const { root, dir, entry } = await registerCard();
    await unlink(join(dir, SOURCE_MARKER_FILE));

    await expect(resolveSource(entry, { volumeRoots: [root] })).resolves.toMatchObject({
      status: "offline",
      reason: "not-found",
    });
  });

  it("says so when the registered path exists but is not a directory", async () => {
    const { root, dir, entry } = await registerCard();
    await rm(dir, { recursive: true, force: true });
    await writeFile(dir, "not a folder", "utf-8");

    await expect(resolveSource(entry, { volumeRoots: [root] })).resolves.toMatchObject({
      status: "offline",
      reason: "not-a-directory",
    });
  });

  it("calls two mounted copies ambiguous and chooses neither", async () => {
    const { root, entry } = await registerCard();
    const second = await tempDir("volume-");
    const secondDir = join(second, "DCIM", "photos");
    await mkdir(secondDir, { recursive: true });
    await writeSourceMarker(secondDir, markerFor(entry.sourceId, "Second copy"));

    const resolved = await resolveSource(entry, { volumeRoots: [root, second] });
    expect(resolved.status).toBe("ambiguous");
    if (resolved.status === "ambiguous") {
      expect(resolved.candidates.map((item) => item.volumeRoot).sort()).toEqual([root, second].sort());
    }
  });

  it("does not accept another source's marker", async () => {
    const { entry } = await registerCard();
    const second = await tempDir("volume-");
    const secondDir = join(second, "DCIM", "photos");
    await mkdir(secondDir, { recursive: true });
    await writeSourceMarker(secondDir, markerFor(CARD_B, "Another card"));

    const resolved = await resolveSource(entry, { volumeRoots: [second], useLastMountPath: false });
    expect(resolved.status).toBe("offline");
    if (resolved.status === "offline") {
      expect(resolved.reason).toBe("marker-mismatch");
      expect(resolved.detail).toContain(CARD_B);
    }
  });

  it("answers offline when the marker exists but cannot be trusted", async () => {
    const { root, dir, entry } = await registerCard();
    await writeFile(join(dir, SOURCE_MARKER_FILE), "{ not json", "utf-8");
    await expect(resolveSource(entry, { volumeRoots: [root] })).resolves.toMatchObject({
      status: "offline",
      reason: "marker-invalid",
    });
  });

  it("tries the last mount path as a fast path, still verifying the marker", async () => {
    const { root, entry } = await registerCard();

    await expect(resolveSource(entry, { volumeRoots: [] })).resolves.toMatchObject({
      status: "online",
      matchedBy: "last-mount-path",
    });
    // The hint alone is not evidence: with it switched off and no roots, offline.
    await expect(resolveSource(entry, { volumeRoots: [], useLastMountPath: false })).resolves.toMatchObject({
      status: "offline",
      reason: "not-found",
    });
  });

  it("does not count the same physical directory twice", async () => {
    const { root, entry } = await registerCard();
    const resolved = await resolveSource(entry, { volumeRoots: [root, await realpath(root)] });
    expect(resolved.status).toBe("online");
  });

  it("refuses a stored path that leaves the root, even if a marker sits outside", async () => {
    const { entry } = await registerCard();
    const outside = await tempDir("outside-");
    await writeSourceMarker(outside, markerFor(entry.sourceId, "Outside"));
    const hostile: LocalSourceRegistration = { ...entry, relativeDir: ".." };

    const resolved = await resolveSource(hostile, { volumeRoots: [entry.lastMountPath!] });
    expect(resolved).toMatchObject({ status: "offline", reason: "invalid-registration" });
  });

  it("refuses an absolute stored path", async () => {
    const { entry } = await registerCard();
    const hostile: LocalSourceRegistration = { ...entry, relativeDir: "/tmp/photos" };
    await expect(resolveSource(hostile, { volumeRoots: [entry.lastMountPath!] })).resolves.toMatchObject({
      status: "offline",
      reason: "invalid-registration",
    });
  });

  it("refuses a junction that resolves outside the volume root", async (context) => {
    const { root, entry } = await registerCard();
    const outside = await tempDir("outside-");
    await writeSourceMarker(outside, markerFor(entry.sourceId, "Outside"));
    try {
      await symlink(outside, join(root, "linked"), process.platform === "win32" ? "junction" : "dir");
    } catch {
      // Junction creation can be refused by policy; the check still exists.
      context.skip();
      return;
    }

    const linked: LocalSourceRegistration = { ...entry, relativeDir: "linked" };
    await expect(resolveSource(linked, { volumeRoots: [root] })).resolves.toMatchObject({
      status: "offline",
      reason: "symlink-escape",
    });
    // Registration refuses the same path, so it can never be stored either.
    const registry = join(await tempDir("registry-"), "sources.json");
    await rejectsCode(registerSource({ volumeRoot: root, relativeDir: "linked", label: "Link", now: NOW }, registry), "path-escape");
  });

  it("resolves a link that stays inside the volume root", async (context) => {
    const { root, entry } = await registerCard();
    const realDir = join(root, "real");
    await mkdir(realDir, { recursive: true });
    await writeSourceMarker(realDir, markerFor(entry.sourceId, "Real"));
    try {
      await symlink(realDir, join(root, "alias"), process.platform === "win32" ? "junction" : "dir");
    } catch {
      context.skip();
      return;
    }

    const viaAlias: LocalSourceRegistration = { ...entry, relativeDir: "alias" };
    await expect(resolveSource(viaAlias, { volumeRoots: [root] })).resolves.toMatchObject({
      status: "online",
      absoluteDir: await realpath(realDir),
    });
  });

  it("never writes the registry or the card while resolving", async () => {
    const { root, dir, entry, registry } = await registerCard();
    const registryBefore = await readFile(registry, "utf-8");
    const cardBefore = (await readdir(dir)).sort();

    await resolveSource(entry, { volumeRoots: [root] });
    await resolveSource(entry, { volumeRoots: [await tempDir("other-volume-")] });

    expect(await readFile(registry, "utf-8")).toBe(registryBefore);
    expect((await readdir(dir)).sort()).toEqual(cardBefore);
  });

  it("resolves a whole registry in order, keeping each answer", async () => {
    const registry = join(await tempDir("registry-"), "sources.json");
    const { root, entry } = await registerCard("DCIM/a", registry);
    const secondRoot = await tempDir("volume-");
    await mkdir(join(secondRoot, "DCIM", "b"), { recursive: true });
    const second = await registerSource(
      { volumeRoot: secondRoot, relativeDir: "DCIM/b", label: "Second", now: NOW },
      registry,
    );

    const answers = await resolveSources(await readRegistry(registry), {
      volumeRoots: [root],
      useLastMountPath: false,
    });
    expect(answers.map((answer) => [answer.sourceId, answer.status])).toEqual([
      [entry.sourceId, "online"],
      [second.sourceId, "offline"],
    ]);
  });
});

describe("scan and mount state", () => {
  it("records a mount hint without changing identity", async () => {
    const { entry, registry } = await registerCard();
    const otherRoot = await tempDir("volume-");
    const updated = await recordMount(entry.sourceId, otherRoot, registry);

    expect(updated.sourceId).toBe(entry.sourceId);
    expect(updated.relativeDir).toBe(entry.relativeDir);
    expect(updated.lastMountPath).toBe(resolve(otherRoot));
  });

  it("writes lastFullScanAt only for the source it names", async () => {
    const { entry, registry } = await registerCard();
    const secondRoot = await tempDir("volume-");
    await mkdir(join(secondRoot, "OTHER"), { recursive: true });
    const other = await registerSource(
      { volumeRoot: secondRoot, relativeDir: "OTHER", label: "Second", now: NOW },
      registry,
    );

    const marked = await markFullScan(entry.sourceId, "2026-12-14T08:00:00+08:00", registry);
    expect(marked.lastFullScanAt).toBe("2026-12-14T00:00:00.000Z");

    const sources = (await readRegistry(registry)).sources;
    expect(sources.find((item) => item.sourceId === entry.sourceId)?.lastFullScanAt).toBe("2026-12-14T00:00:00.000Z");
    expect(sources.find((item) => item.sourceId === other.sourceId)?.lastFullScanAt).toBeNull();
  });

  it("refuses to mark a source it does not know", async () => {
    const { registry } = await registerCard();
    await rejectsCode(markFullScan(CARD_B, NOW, registry), "unknown-source");
    await rejectsCode(recordMount(CARD_B, await tempDir(), registry), "unknown-source");
  });

  it("forgets a registration without touching the card or its data", async () => {
    const { entry, dir, registry } = await registerCard();
    // A stand-in for the local index/cache that must survive removal.
    await writeFile(join(dir, "local-index.json"), "{}", "utf-8");

    const removed = await removeSource(entry.sourceId, registry);
    expect(removed.sourceId).toBe(entry.sourceId);
    await expect(readRegistry(registry)).resolves.toEqual({ version: REGISTRY_VERSION, sources: [] });

    expect((await readdir(dir)).sort()).toEqual(["local-index.json", SOURCE_MARKER_FILE].sort());
    expect(await readSourceMarker(dir)).not.toBeNull();
    await rejectsCode(removeSource(entry.sourceId, registry), "unknown-source");
  });
});
