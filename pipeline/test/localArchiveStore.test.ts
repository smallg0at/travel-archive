import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ArchiveIndexFile, PhotoRecord, PhotoShard, SearchIndexFile } from "@travel-archive/shared";
import { SCHEMA_VERSION } from "@travel-archive/shared";
import {
  emptyLocalIndex,
  emptyLocalShard,
  loadLocalIndex,
  loadLocalSearchIndex,
  loadLocalShard,
  loadLocalTranslations,
  localTranslationParts,
  saveLocalIndex,
  saveLocalSearchIndex,
  saveLocalShard,
  validateLocalMonth,
} from "../src/localArchiveStore.js";
import { LEGACY_REGISTRY_VERSION, REGISTRY_VERSION } from "../src/localSources.js";

/**
 * The local store must stay local. These tests use a throwaway `ARCHIVE_HOME`
 * per case and never touch a real USB volume, OneDrive, `pipeline/data` or any
 * user data.
 */

let home: string;
const previousHome = process.env.ARCHIVE_HOME;
const SOURCE_ID = "source-a";

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "local-archive-"));
  process.env.ARCHIVE_HOME = home;
});

afterEach(async () => {
  if (previousHome === undefined) delete process.env.ARCHIVE_HOME;
  else process.env.ARCHIVE_HOME = previousHome;
  await rm(home, { recursive: true, force: true });
});

const localDir = () => join(home, "data", "local");
const sourceDir = () => join(localDir(), "sources", SOURCE_ID);
const localFile = (...segments: string[]) => join(sourceDir(), ...segments);
const dataDir = () => join(home, "data");

function indexFile(): ArchiveIndexFile {
  return {
    schemaVersion: SCHEMA_VERSION,
    generatedAt: "2024-01-01T00:00:00.000Z",
    months: [
      {
        month: "2024-11",
        label: "November 2024",
        photoCount: 2,
        representativeCount: 2,
        analyzedCount: 0,
        coverPhotoId: `local:${SOURCE_ID}:2024/11/a.jpg`,
      },
    ],
    sections: [],
  };
}

function shardFile(month = "2024-11"): PhotoShard {
  const photo = {
    id: `local:${SOURCE_ID}:2024/11/${month}.jpg`,
    fileName: `${month}.jpg`,
    oneDrivePath: "",
    month,
    source: { kind: "local", sourceId: SOURCE_ID, relativePath: `2024/11/${month}.jpg`, fingerprint: "abc123" },
  } as PhotoRecord;
  return { month, generatedAt: "2024-01-01T00:00:00.000Z", photos: { [photo.id]: photo } };
}

function searchFile(): SearchIndexFile {
  return {
    schemaVersion: 2,
    builtAt: "2024-01-01T00:00:00.000Z",
    idPrefix: "",
    photos: [[`local:${SOURCE_ID}:2024/11/a.jpg`, "2024-11-02", "a harbour at dusk", "harbour dusk"]],
    days: [],
    trips: [],
  };
}

describe("missing local files", () => {
  it("reads an empty index and shard, not an error", async () => {
    await expect(loadLocalIndex(SOURCE_ID)).resolves.toEqual(expect.objectContaining({ months: [], sections: [] }));
    await expect(loadLocalShard(SOURCE_ID, "2024-11")).resolves.toEqual({ month: "2024-11", photos: {}, generatedAt: expect.any(String) });
    await expect(loadLocalSearchIndex(SOURCE_ID)).resolves.toBeNull();
    // Reads must not create anything.
    expect(existsSync(localDir())).toBe(false);
  });

  it("never invents a shared archive file", async () => {
    await loadLocalIndex(SOURCE_ID);
    await loadLocalShard(SOURCE_ID, "2024-11");
    expect(existsSync(join(dataDir(), "index.json"))).toBe(false);
    expect(existsSync(join(dataDir(), "photos"))).toBe(false);
    expect(existsSync(join(dataDir(), "search.json"))).toBe(false);
  });

  it("refuses legacy flat index and shard files instead of hiding them as an empty source", async () => {
    await mkdir(localDir(), { recursive: true });
    const legacyIndex = join(localDir(), "index.json");
    const legacyShard = join(localDir(), "photos", "2024-11.json");
    await mkdir(join(localDir(), "photos"), { recursive: true });
    await writeFile(legacyIndex, JSON.stringify(indexFile()), "utf-8");
    await writeFile(legacyShard, JSON.stringify(shardFile()), "utf-8");

    await expect(loadLocalIndex(SOURCE_ID)).rejects.toThrow(/requires an explicit migration/);
    await expect(loadLocalShard(SOURCE_ID, "2024-11")).rejects.toThrow(/requires an explicit migration/);
    expect(await readFile(legacyIndex, "utf-8")).toBe(JSON.stringify(indexFile()));
    expect(await readFile(legacyShard, "utf-8")).toBe(JSON.stringify(shardFile()));
  });

  it("refuses legacy flat translation sidecars without changing them", async () => {
    const indexPath = join(localDir(), "i18n", "zh-Hans", "index.json");
    const photosPath = join(localDir(), "i18n", "zh-Hans", "photos");
    const legacy = JSON.stringify({
      lang: "zh-Hans",
      sourceLang: "en",
      generatedAt: "2024-01-01T00:00:00.000Z",
      entries: {},
      parts: [],
      owner: {},
      tripOwner: {},
    });
    await mkdir(photosPath, { recursive: true });
    await writeFile(indexPath, legacy, "utf-8");
    await writeFile(join(photosPath, "2024-11.json"), legacy, "utf-8");

    await expect(loadLocalTranslations(SOURCE_ID, "zh-Hans", "index")).rejects.toThrow(/requires an explicit migration/);
    await expect(loadLocalTranslations(SOURCE_ID, "zh-Hans", "2024-11")).rejects.toThrow(/requires an explicit migration/);
    await expect(localTranslationParts(SOURCE_ID, "zh-Hans")).rejects.toThrow(/requires an explicit migration/);
    expect(await readFile(indexPath, "utf-8")).toBe(legacy);
    expect(await readFile(join(photosPath, "2024-11.json"), "utf-8")).toBe(legacy);
  });
});

describe("round trips", () => {
  it("writes and reads the local index under data/local only", async () => {
    const index = indexFile();
    const originalGeneratedAt = index.generatedAt;
    await saveLocalIndex(SOURCE_ID, index);

    expect(existsSync(localFile("index.json"))).toBe(true);
    expect(existsSync(join(dataDir(), "index.json"))).toBe(false);

    const loaded = await loadLocalIndex(SOURCE_ID);
    expect(loaded.months).toEqual(index.months);
    expect(loaded.sections).toEqual([]);
    expect(loaded.schemaVersion).toBe(SCHEMA_VERSION);
    expect(loaded.generatedAt).not.toBe(originalGeneratedAt);
    // Pretty-printed for a person reading the file, like the shared mirror.
    expect(await readFile(localFile("index.json"), "utf-8")).toContain("\n  ");
  });

  it("upgrades a registered v1 source registry before writing its first partition index", async () => {
    await mkdir(localDir(), { recursive: true });
    const registryPath = join(localDir(), "sources.json");
    await writeFile(
      registryPath,
      JSON.stringify({
        version: LEGACY_REGISTRY_VERSION,
        sources: [{
          sourceId: SOURCE_ID,
          label: "Fixture source",
          relativeDir: "Photos",
          ignore: [],
          registeredAt: "2024-01-01T00:00:00.000Z",
          lastMountPath: null,
          lastFullScanAt: null,
        }],
      }),
      "utf-8",
    );

    await saveLocalIndex(SOURCE_ID, indexFile());

    expect(JSON.parse(await readFile(registryPath, "utf-8")).version).toBe(REGISTRY_VERSION);
    expect(existsSync(localFile("index.json"))).toBe(true);
  });

  it("writes one shard per month, keyed by month", async () => {
    await saveLocalShard(SOURCE_ID, shardFile("2024-11"));
    await saveLocalShard(SOURCE_ID, shardFile("2024-12"));

    expect((await readdir(localFile("photos"))).sort()).toEqual(["2024-11.json", "2024-12.json"]);
    expect(existsSync(join(dataDir(), "photos"))).toBe(false);

    const loaded = await loadLocalShard(SOURCE_ID, "2024-11");
    expect(Object.keys(loaded.photos)).toEqual([`local:${SOURCE_ID}:2024/11/2024-11.jpg`]);
    expect(loaded.photos[`local:${SOURCE_ID}:2024/11/2024-11.jpg`].source).toEqual({
      kind: "local",
      sourceId: SOURCE_ID,
      relativePath: "2024/11/2024-11.jpg",
      fingerprint: "abc123",
    });
  });

  it("writes the search index compactly", async () => {
    const file = searchFile();
    const bytes = await saveLocalSearchIndex(SOURCE_ID, file);

    expect(bytes).toBeGreaterThan(0);
    expect(existsSync(localFile("search.json"))).toBe(true);
    expect(existsSync(join(dataDir(), "search.json"))).toBe(false);
    expect(await readFile(localFile("search.json"), "utf-8")).not.toContain("\n");
    await expect(loadLocalSearchIndex(SOURCE_ID)).resolves.toEqual(file);
  });

  it("leaves no temporary file behind", async () => {
    await saveLocalIndex(SOURCE_ID, indexFile());
    await saveLocalShard(SOURCE_ID, shardFile());
    await saveLocalSearchIndex(SOURCE_ID, searchFile());

    const names = [...(await readdir(sourceDir())), ...(await readdir(localFile("photos")))];
    expect(names.some((name) => name.endsWith(".tmp"))).toBe(false);
    expect(names.some((name) => name.startsWith("."))).toBe(false);
  });
});

describe("month and path validation", () => {
  it("accepts only yyyy-mm", () => {
    for (const month of ["2024-01", "1999-12", "2025-10"]) {
      expect(validateLocalMonth(month)).toBe(month);
    }
  });

  it("refuses a month that is not exactly yyyy-mm", async () => {
    const bad = ["2024-1", "2024-13", "2024-00", "24-11", "2024-11-02", " 2024-11", "2024-11 ", "", "abcd-ef"];
    for (const month of bad) {
      expect(() => validateLocalMonth(month)).toThrow(/expected yyyy-mm/);
      expect(() => emptyLocalShard(month)).toThrow(/expected yyyy-mm/);
      await expect(loadLocalShard(SOURCE_ID, month)).rejects.toThrow(/expected yyyy-mm/);
    }
  });

  it("refuses a month that carries a path", async () => {
    const escapes = ["../2024-11", "2024-11/../../outside", "..\\..\\outside", "/2024-11", "C:\\outside", "2024-11.json"];

    for (const month of escapes) {
      await expect(loadLocalShard(SOURCE_ID, month)).rejects.toThrow();
      await expect(saveLocalShard(SOURCE_ID, { ...emptyLocalShard("2024-11"), month })).rejects.toThrow();
    }

    // Nothing escaped the local directory, and no shard was written.
    expect(existsSync(sourceDir())).toBe(false);
    expect(existsSync(join(home, "outside.json"))).toBe(false);
    expect(existsSync(join(home, "data", "outside.json"))).toBe(false);
  });

  it("refuses a shard whose own month is malformed", async () => {
    const shard = shardFile();
    shard.month = "../escape";
    await expect(saveLocalShard(SOURCE_ID, shard)).rejects.toThrow();
    expect(existsSync(localDir())).toBe(false);
  });
});

describe("corruption is not an empty archive", () => {
  it("throws on unparseable local JSON instead of returning an empty index", async () => {
    await mkdir(sourceDir(), { recursive: true });
    await writeFile(localFile("index.json"), "{ truncated");
    await expect(loadLocalIndex(SOURCE_ID)).rejects.toThrow(/not valid JSON/);
  });

  it("throws when the file in a month's slot names another month", async () => {
    await mkdir(localFile("photos"), { recursive: true });
    await writeFile(localFile("photos", "2024-11.json"), JSON.stringify(shardFile("2024-12")));
    await expect(loadLocalShard(SOURCE_ID, "2024-11")).rejects.toThrow(/holds month "2024-12"/);
  });

  it("refuses a local index from a newer schema", async () => {
    await mkdir(sourceDir(), { recursive: true });
    await writeFile(localFile("index.json"), JSON.stringify({ ...indexFile(), schemaVersion: SCHEMA_VERSION + 1 }));
    await expect(loadLocalIndex(SOURCE_ID)).rejects.toThrow(/newer than this build/);
  });
});

describe("shrink protection", () => {
  it("refuses a large local shard loss and leaves the previous bytes intact", async () => {
    const photos = Object.fromEntries(
      Array.from({ length: 60 }, (_, i) => [
        `local:${SOURCE_ID}:2024/11/${i}.jpg`,
        {
          id: `local:${SOURCE_ID}:2024/11/${i}.jpg`,
          source: { kind: "local", sourceId: SOURCE_ID, relativePath: `2024/11/${i}.jpg`, fingerprint: `sha256:${i}` },
        },
      ]),
    ) as PhotoShard["photos"];
    await saveLocalShard(SOURCE_ID, { month: "2024-11", generatedAt: "", photos });

    await expect(saveLocalShard(SOURCE_ID, shardFile("2024-11"))).rejects.toThrow(/Refusing to overwrite local\/sources\/source-a\/photos\/2024-11\.json/);
    expect(Object.keys((await loadLocalShard(SOURCE_ID, "2024-11")).photos)).toHaveLength(60);
  });
});

describe("OneDrive boundary", () => {
  it("imports no upload, dirty-flag or shared-store module", async () => {
    const source = await readFile(new URL("../src/localArchiveStore.ts", import.meta.url), "utf-8");
    const imports = source
      .split("\n")
      .filter((line) => /^\s*import\b/.test(line))
      .join("\n");
    expect(imports).not.toMatch(/graph|archiveStore|syncStore|markDirty|uploadMetadataJson|markSynced/);
  });

  it("writes only under data/local, never beside the shared archive", async () => {
    await saveLocalIndex(SOURCE_ID, indexFile());
    await saveLocalShard(SOURCE_ID, shardFile());
    await saveLocalSearchIndex(SOURCE_ID, searchFile());

    // `data/` holds exactly one entry: the local directory. No shared index,
    // shard folder or search file was created or touched.
    expect(await readdir(dataDir())).toEqual(["local"]);
  });
});

describe("empty factories", () => {
  it("produce a schema-current index and month-keyed shard", () => {
    expect(emptyLocalIndex()).toEqual({
      schemaVersion: SCHEMA_VERSION,
      generatedAt: expect.any(String),
      months: [],
      sections: [],
    });
    expect(emptyLocalShard("2025-04")).toEqual({ month: "2025-04", generatedAt: expect.any(String), photos: {} });
  });
});
