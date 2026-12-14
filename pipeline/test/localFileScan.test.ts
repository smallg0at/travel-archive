import { afterEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scanLocalFiles } from "../src/localFileScan.js";

const dirs: string[] = [];

async function sourceDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "local-file-scan-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("scanLocalFiles", () => {
  it("indexes a nested photo under a stable relative path", async () => {
    const root = await sourceDir();
    const photoDir = join(root, "2025-04");
    await mkdir(photoDir);
    await writeFile(join(photoDir, "IMG_20250412_143022.jpg"), "not a decoded image, but a stable fixture");

    const result = await scanLocalFiles({ sourceId: "source-1", rootPath: root, allowlist: [] });

    expect(result.complete).toBe(true);
    expect(result.canPrune).toBe(true);
    expect(result.photos).toHaveLength(1);
    expect(result.photos[0].id).toBe("local:source-1:2025-04/IMG_20250412_143022.jpg");
    expect(result.photos[0].month).toBe("2025-04");
    expect(result.photos[0].dateSource).toBe("filename");
    expect(result.photos[0].source?.kind).toBe("local");
  });

  it("does not allow an empty source scan to prune existing records", async () => {
    const root = await sourceDir();
    const result = await scanLocalFiles({ sourceId: "source-1", rootPath: root, allowlist: [] });

    expect(result.complete).toBe(true);
    expect(result.scanned).toBe(0);
    expect(result.canPrune).toBe(false);
  });

  it("reports a missing source as incomplete and never prune-safe", async () => {
    const parent = await sourceDir();
    const result = await scanLocalFiles({
      sourceId: "source-1",
      rootPath: join(parent, "missing"),
      allowlist: [],
    });

    expect(result.complete).toBe(false);
    expect(result.canPrune).toBe(false);
    expect(result.failed).toBe(1);
  });

  it("uses a full content fingerprint when a file is replaced at the same path", async () => {
    const root = await sourceDir();
    const path = join(root, "IMG_20250412_143022.jpg");
    await writeFile(path, "first");
    const first = await scanLocalFiles({ sourceId: "source-1", rootPath: root, allowlist: [] });
    await writeFile(path, "other");
    const second = await scanLocalFiles({ sourceId: "source-1", rootPath: root, allowlist: [] });

    expect(first.photos[0].source?.kind).toBe("local");
    expect(second.photos[0].source?.kind).toBe("local");
    if (first.photos[0].source?.kind !== "local" || second.photos[0].source?.kind !== "local") {
      throw new Error("expected local photo source");
    }
    expect(second.photos[0].source.fingerprint).not.toBe(first.photos[0].source.fingerprint);
  });

  it("reuses an unchanged fingerprint in incremental mode and re-reads it in full mode", async () => {
    const root = await sourceDir();
    const path = join(root, "IMG_20250412_143022.jpg");
    await writeFile(path, "first");
    const first = await scanLocalFiles({ sourceId: "source-1", rootPath: root, allowlist: [], scanMode: "full" });
    const original = first.photos[0];
    if (original.source?.kind !== "local") throw new Error("expected local source");
    expect(original.source.fileMtimeMs).toBeTypeOf("number");

    // Simulate the cached stat fields matching while bytes actually differ:
    // incremental trusts the stat cache; full mode must notice the change.
    await writeFile(path, "other");
    const current = await stat(path);
    const cachedPrior = new Map([
      [
        original.id,
        {
          ...original,
          bytes: current.size,
          source: { ...original.source, fileMtimeMs: current.mtimeMs },
        },
      ],
    ]);
    const incremental = await scanLocalFiles({
      sourceId: "source-1",
      rootPath: root,
      allowlist: [],
      scanMode: "incremental",
      priorById: cachedPrior,
    });
    const full = await scanLocalFiles({
      sourceId: "source-1",
      rootPath: root,
      allowlist: [],
      scanMode: "full",
      priorById: cachedPrior,
    });
    const incSource = incremental.photos[0].source;
    const fullSource = full.photos[0].source;
    if (incSource?.kind !== "local" || fullSource?.kind !== "local") throw new Error("expected local sources");
    expect(incSource.fingerprint).toBe(original.source.fingerprint);
    expect(fullSource.fingerprint).not.toBe(original.source.fingerprint);
  });

  it("re-reads an incremental candidate when size or mtime changed, or Analyze marked it pending", async () => {
    const root = await sourceDir();
    const path = join(root, "IMG_20250412_143022.jpg");
    await writeFile(path, "first");
    const first = await scanLocalFiles({ sourceId: "source-1", rootPath: root, allowlist: [], scanMode: "full" });
    const original = first.photos[0];
    if (original.source?.kind !== "local") throw new Error("expected local source");

    // mtime differs (size unchanged): incremental must fingerprint again.
    await writeFile(path, "other");
    const changed = await scanLocalFiles({
      sourceId: "source-1",
      rootPath: root,
      allowlist: [],
      scanMode: "incremental",
      priorById: new Map([[original.id, original]]),
    });
    const changedSource = changed.photos[0].source;
    if (changedSource?.kind !== "local") throw new Error("expected local source");
    expect(changedSource.fingerprint).not.toBe(original.source.fingerprint);

    // Same stat fields but a pendingFingerprint forces a read.
    const newer = await stat(path);
    const pending = new Map([
      [
        original.id,
        {
          ...changed.photos[0],
          bytes: newer.size,
          source: { ...changedSource, fingerprint: original.source.fingerprint, fileMtimeMs: newer.mtimeMs, pendingFingerprint: "sha256:pending" },
        },
      ],
    ]);
    const reread = await scanLocalFiles({
      sourceId: "source-1",
      rootPath: root,
      allowlist: [],
      scanMode: "incremental",
      priorById: pending,
    });
    const rereadSource = reread.photos[0].source;
    if (rereadSource?.kind !== "local") throw new Error("expected local source");
    expect(rereadSource.fingerprint).toBe(changedSource.fingerprint);
  });

  it("seeds a pre-cache record once from size without re-reading, then keys on mtime", async () => {
    const root = await sourceDir();
    const path = join(root, "IMG_20250412_143022.jpg");
    await writeFile(path, "first");
    const first = await scanLocalFiles({ sourceId: "source-1", rootPath: root, allowlist: [], scanMode: "full" });
    const original = first.photos[0];
    if (original.source?.kind !== "local") throw new Error("expected local source");
    // A record from an older build has no fileMtimeMs.
    const legacySource = { ...original.source };
    delete legacySource.fileMtimeMs;
    const legacy = new Map([[original.id, { ...original, source: legacySource }]]);
    const seeded = await scanLocalFiles({
      sourceId: "source-1",
      rootPath: root,
      allowlist: [],
      scanMode: "incremental",
      priorById: legacy,
    });
    const seededSource = seeded.photos[0].source;
    if (seededSource?.kind !== "local") throw new Error("expected local source");
    expect(seededSource.fingerprint).toBe(original.source.fingerprint);
    expect(seededSource.fileMtimeMs).toBeTypeOf("number");
  });

  it("uses sampled video fingerprints and keeps a matching legacy full hash", async () => {
    const root = await sourceDir();
    const path = join(root, "clip.avi");
    const bytes = Buffer.alloc(2 * 1024 * 1024 + 5, 3);
    await writeFile(path, bytes);
    const first = await scanLocalFiles({ sourceId: "source-1", rootPath: root, allowlist: [], scanMode: "full" });
    const source = first.photos[0].source;
    if (source?.kind !== "local") throw new Error("expected local source");
    expect(source.fingerprint).toMatch(/^video-sha256:/);

    // An old record carrying a full-content fingerprint is accepted without
    // losing its derived data when that full hash still matches.
    const legacy = await import("../src/localFingerprint.js");
    const fullHash = await legacy.fingerprintFile(path);
    const prior = new Map([
      [first.photos[0].id, { ...first.photos[0], source: { ...source, fingerprint: fullHash, fileMtimeMs: undefined } }],
    ]);
    const migrated = await scanLocalFiles({
      sourceId: "source-1",
      rootPath: root,
      allowlist: [],
      scanMode: "incremental",
      priorById: prior,
    });
    const migratedSource = migrated.photos[0].source;
    if (migratedSource?.kind !== "local") throw new Error("expected local source");
    expect(migratedSource.fingerprint).toBe(fullHash);
    expect(migratedSource.fileMtimeMs).toBeTypeOf("number");
  });
});
