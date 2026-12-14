import { afterEach, describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AiProvider } from "../src/providers/types.js";
import { loadLocalIndex, loadLocalSearchIndex, loadLocalShard, saveLocalIndex, saveLocalShard } from "../src/localArchiveStore.js";
import { localPhotoRecord } from "../src/localRecord.js";
import { planLocalTrip, runLocalTrip } from "../src/jobs/localTrip.js";

let home = "";
const previousHome = process.env.ARCHIVE_HOME;
const SOURCE_ID = "source-a";

async function useHome(): Promise<void> {
  home = await mkdtemp(join(tmpdir(), "local-trip-"));
  process.env.ARCHIVE_HOME = home;
}

afterEach(async () => {
  if (previousHome === undefined) delete process.env.ARCHIVE_HOME;
  else process.env.ARCHIVE_HOME = previousHome;
  if (home) await rm(home, { recursive: true, force: true });
  home = "";
});

async function seedPhoto(): Promise<void> {
  const photo = {
    ...localPhotoRecord(
      {
        sourceId: SOURCE_ID,
        relativePath: "2025-04/photo.jpg",
        fingerprint: "sha256:fixture",
        fileName: "IMG_20250412_143022.jpg",
        month: "2025-04",
        takenAt: "2025-04-12T14:30:22.000Z",
        dateSource: "filename",
        timeSuspect: false,
        width: 1200,
        height: 800,
        bytes: 42,
        gps: null,
        video: null,
      },
      [],
    ),
    analyzedAt: "2025-04-13T00:00:00.000Z",
    contentType: "scene" as const,
    caption: "A local caption",
    tags: ["city"],
  };
  await saveLocalIndex(SOURCE_ID, {
    schemaVersion: 14,
    generatedAt: new Date().toISOString(),
    months: [
      {
        month: "2025-04",
        label: "April 2025",
        photoCount: 1,
        representativeCount: 1,
        analyzedCount: 1,
        coverPhotoId: photo.id,
      },
    ],
    sections: [],
  });
  await saveLocalShard(SOURCE_ID, { month: "2025-04", generatedAt: "", photos: { [photo.id]: photo } });
}

describe("local trip narrative", () => {
  it("plans and writes day summaries and trip narrative only to the local partition", async () => {
    await useHome();
    await seedPhoto();
    const options = {
      sourceId: SOURCE_ID,
      startDate: "2025-04-12",
      endDate: "2025-04-12",
      name: null,
      notes: null,
      documents: [],
    };
    await expect(planLocalTrip({ ...options, startDate: "2025-02-31" })).rejects.toThrow("YYYY-MM-DD order");
    await expect(planLocalTrip(options)).resolves.toMatchObject({
      days: 1,
      missingSummaries: 1,
      daySummaryCalls: 1,
      willWriteNarrative: true,
      modelCalls: 2,
    });

    let dayCalls = 0;
    let tripCalls = 0;
    const provider: Pick<AiProvider, "summarizeDay" | "summarizeTrip"> = {
      async summarizeDay(input) {
        dayCalls++;
        return {
          summary: "A local day.",
          segments: input.stops.map((stop) => ({
            id: stop.id,
            title: "Local stop",
            summary: null,
            highlights: [],
          })),
        };
      },
      async summarizeTrip(input) {
        tripCalls++;
        expect(input.days).toHaveLength(1);
        return { name: "Local visit", narrative: "A local trip narrative.", places: ["City"] };
      },
    };

    const result = await runLocalTrip(options, () => {}, undefined, {
      provider,
      assertGazetteerReady: async () => {},
    });
    const index = await loadLocalIndex(SOURCE_ID);
    const trip = index.sections.find((section) => section.kind === "trip");
    const search = await loadLocalSearchIndex(SOURCE_ID);

    expect(result).toMatchObject({ days: 1, narrativeChars: "A local trip narrative.".length, places: 1 });
    expect(dayCalls).toBe(1);
    expect(tripCalls).toBe(1);
    expect(trip?.id).toBe("local-trip-trip-2025-04-12");
    expect(trip?.name).toBe("Local visit");
    expect(trip?.days[0].summary).toBe("A local day.");
    expect(search?.trips).toEqual([["local-trip-trip-2025-04-12", "Local visit", "2025-04-12", "2025-04-12"]]);
    expect(existsSync(join(home, "data", "local", "sources", SOURCE_ID, "trips.json"))).toBe(true);
    expect(existsSync(join(home, "data", "index.json"))).toBe(false);
    expect(existsSync(join(home, "data", "trips.json"))).toBe(false);
    expect(existsSync(join(home, "data", "search.json"))).toBe(false);
  });

  it("keeps a failed trip narrative out of the trip list while retaining its local day summary", async () => {
    await useHome();
    await seedPhoto();
    let tripCalls = 0;
    const provider: Pick<AiProvider, "summarizeDay" | "summarizeTrip"> = {
      async summarizeDay() {
        return { summary: "A local day.", segments: [] };
      },
      async summarizeTrip() {
        tripCalls++;
        throw new Error("provider unavailable");
      },
    };

    await expect(
      runLocalTrip(
        {
          sourceId: SOURCE_ID,
          startDate: "2025-04-12",
          endDate: "2025-04-12",
          name: null,
          notes: null,
          documents: [],
        },
        () => {},
        undefined,
        { provider, assertGazetteerReady: async () => {} },
      ),
    ).rejects.toThrow("provider unavailable");

    const index = await loadLocalIndex(SOURCE_ID);
    expect(index.sections).toHaveLength(1);
    expect(index.sections[0]).toMatchObject({ kind: "month", days: [{ summary: "A local day." }] });
    expect(tripCalls).toBe(1);
    expect(existsSync(join(home, "data", "local", "trips.json"))).toBe(false);
    expect(existsSync(join(home, "data", "trips.json"))).toBe(false);
  });

  it("cancels before calling the trip provider and does not persist a trip definition", async () => {
    await useHome();
    await seedPhoto();
    const controller = new AbortController();
    controller.abort();
    let calls = 0;
    const result = await runLocalTrip(
      {
        sourceId: SOURCE_ID,
        startDate: "2025-04-12",
        endDate: "2025-04-12",
        name: null,
        notes: null,
        documents: [],
      },
      () => {},
      controller.signal,
      {
        provider: {
          async summarizeDay() {
            calls++;
            return { summary: "Should not run", segments: [] };
          },
          async summarizeTrip() {
            calls++;
            return { name: "Should not run", narrative: "Should not run", places: [] };
          },
        },
        assertGazetteerReady: async () => {},
      },
    );

    expect(result.narrativeChars).toBe(0);
    expect(calls).toBe(0);
    expect(existsSync(join(home, "data", "local", "trips.json"))).toBe(false);
  });
});
