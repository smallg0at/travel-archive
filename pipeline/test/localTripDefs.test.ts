import { afterEach, describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ArchiveIndexFile } from "@travel-archive/shared";
import { loadLocalTripDefinitions, localTripId, writeLocalTripDefinitions } from "../src/localTripDefs.js";

let home = "";
const previousHome = process.env.ARCHIVE_HOME;
const SOURCE_ID = "source-a";

async function useHome(): Promise<void> {
  home = await mkdtemp(join(tmpdir(), "local-trip-defs-"));
  process.env.ARCHIVE_HOME = home;
}

afterEach(async () => {
  if (previousHome === undefined) delete process.env.ARCHIVE_HOME;
  else process.env.ARCHIVE_HOME = previousHome;
  if (home) await rm(home, { recursive: true, force: true });
  home = "";
});

function indexWithTrip(): ArchiveIndexFile {
  return {
    schemaVersion: 14,
    generatedAt: new Date().toISOString(),
    months: [],
    sections: [
      {
        id: "local-trip-city-2025-04-12",
        kind: "trip",
        name: "City visit",
        startDate: "2025-04-12",
        endDate: "2025-04-12",
        days: [],
        narrative: null,
        places: [],
        narrativeGeneratedAt: null,
      },
    ],
  };
}

describe("local trip definitions", () => {
  it("uses a separate source-namespaced id", () => {
    expect(localTripId("City visit", "2025-04-12")).toBe("local-trip-city-visit-2025-04-12");
    expect(localTripId(null, "2025-04-12")).toBe("local-trip-trip-2025-04-12");
  });

  it("stores definitions only under data/local and round-trips", async () => {
    await useHome();
    const trip = {
      id: localTripId("City visit", "2025-04-12"),
      name: "City visit",
      startDate: "2025-04-12",
      endDate: "2025-04-12",
    };
    await writeLocalTripDefinitions(SOURCE_ID, [trip]);

    await expect(loadLocalTripDefinitions(SOURCE_ID)).resolves.toEqual([trip]);
    expect(existsSync(join(home, "data", "local", "sources", SOURCE_ID, "trips.json"))).toBe(true);
    expect(existsSync(join(home, "data", "trips.json"))).toBe(false);
  });

  it("recovers missing definitions from the local index only", async () => {
    await useHome();
    const recovered = await loadLocalTripDefinitions(SOURCE_ID, indexWithTrip());

    expect(recovered).toEqual([
      {
        id: "local-trip-city-2025-04-12",
        name: "City visit",
        startDate: "2025-04-12",
        endDate: "2025-04-12",
      },
    ]);
    expect(existsSync(join(home, "data", "trips.json"))).toBe(false);
  });

  it("does not hide legacy flat trip definitions when a source partition is missing", async () => {
    await useHome();
    const legacyPath = join(home, "data", "local", "trips.json");
    const definitions = [{
      id: "local-trip-city-2025-04-12",
      name: "City visit",
      startDate: "2025-04-12",
      endDate: "2025-04-12",
    }];
    await mkdir(join(home, "data", "local"), { recursive: true });
    const text = JSON.stringify(definitions);
    await writeFile(legacyPath, text, "utf-8");

    await expect(loadLocalTripDefinitions(SOURCE_ID)).rejects.toThrow(/requires an explicit migration/);
    expect(await readFile(legacyPath, "utf-8")).toBe(text);
  });

  it("refuses corrupt stored definitions rather than treating them as empty", async () => {
    await useHome();
    const dir = join(home, "data", "local", "sources", SOURCE_ID);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "trips.json"), "{bad json");

    await expect(loadLocalTripDefinitions(SOURCE_ID)).rejects.toThrow(`Could not read data/local/sources/${SOURCE_ID}/trips.json`);
  });

  it("refuses parseable definitions with the wrong shape", async () => {
    await useHome();
    const dir = join(home, "data", "local", "sources", SOURCE_ID);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "trips.json"), JSON.stringify({ id: "trip-cloud" }));

    await expect(loadLocalTripDefinitions(SOURCE_ID)).rejects.toThrow("must be an array");
  });
});
