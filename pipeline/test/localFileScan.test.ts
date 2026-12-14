import { afterEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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
});
