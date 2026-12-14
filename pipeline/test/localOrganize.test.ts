import { afterEach, describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AiProvider } from "../src/providers/types.js";
import { loadLocalIndex, loadLocalSearchIndex, loadLocalShard, saveLocalIndex, saveLocalShard } from "../src/localArchiveStore.js";
import { writeLocalTripDefinitions, localTripId } from "../src/localTripDefs.js";
import { localPhotoRecord, type LocalPhotoSnapshot } from "../src/localRecord.js";
import { planLocalOrganize, runLocalOrganize } from "../src/jobs/localOrganize.js";

let home = "";
const previousHome = process.env.ARCHIVE_HOME;
const SOURCE_ID = "source-a";

async function useHome(): Promise<void> {
  home = await mkdtemp(join(tmpdir(), "local-organize-"));
  process.env.ARCHIVE_HOME = home;
}

afterEach(async () => {
  if (previousHome === undefined) delete process.env.ARCHIVE_HOME;
  else process.env.ARCHIVE_HOME = previousHome;
  if (home) await rm(home, { recursive: true, force: true });
  home = "";
});

function snapshot(overrides: Partial<LocalPhotoSnapshot> = {}): LocalPhotoSnapshot {
  return {
    sourceId: "source-a",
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
    ...overrides,
  };
}

async function seedLocalDay(): Promise<void> {
  const photo = {
    ...localPhotoRecord(snapshot(), []),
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
  await writeLocalTripDefinitions(SOURCE_ID, [
    {
      id: localTripId("City visit", "2025-04-12"),
      name: "City visit",
      startDate: "2025-04-12",
      endDate: "2025-04-12",
    },
  ]);
}

describe("local organize", () => {
  it("plans without recovering trip definitions to disk", async () => {
    await useHome();
    await saveLocalIndex(SOURCE_ID, {
      schemaVersion: 14,
      generatedAt: "",
      months: [],
      sections: [{
        id: localTripId("City visit", "2025-04-12"),
        kind: "trip",
        name: "City visit",
        startDate: "2025-04-12",
        endDate: "2025-04-12",
        days: [],
        narrative: null,
        places: [],
        narrativeGeneratedAt: null,
      }],
    });

    await planLocalOrganize({ sourceId: SOURCE_ID, only: null, force: false });

    expect(existsSync(join(home, "data", "local", "sources", SOURCE_ID, "trips.json"))).toBe(false);
  });

  it("plans without calling a provider and summarizes into the local index only", async () => {
    await useHome();
    await seedLocalDay();
    const opts = { sourceId: SOURCE_ID, only: null, force: false };
    const plan = await planLocalOrganize(opts);
    expect(plan).toMatchObject({ rewrite: 1, reuse: 0 });

    let calls = 0;
    const provider: Pick<AiProvider, "summarizeDay"> = {
      async summarizeDay(input) {
        calls++;
        expect(input.date).toBe("2025-04-12");
        expect(input.stops.length).toBeGreaterThan(0);
        return {
          summary: "The local day.",
          segments: input.stops.map((stop) => ({
            id: stop.id,
            title: "City stop",
            summary: null,
            highlights: [],
          })),
        };
      },
    };

    const result = await runLocalOrganize(opts, () => {}, undefined, {
      provider,
      assertGazetteerReady: async () => {},
    });
    const index = await loadLocalIndex(SOURCE_ID);

    expect(result.summarized).toBe(1);
    expect(calls).toBe(1);
    expect(index.sections[0].kind).toBe("trip");
    expect(index.sections[0].days[0].summary).toBe("The local day.");
    expect(existsSync(join(home, "data", "local", "sources", SOURCE_ID, "search.json"))).toBe(true);
    expect(existsSync(join(home, "data", "index.json"))).toBe(false);
    expect(existsSync(join(home, "data", "i18n"))).toBe(false);
  });

  it("rebuilds search once after a checkpointed cancellation and reports only saved summaries", async () => {
    await useHome();
    const photos = Object.fromEntries(
      Array.from({ length: 6 }, (_, index) => {
        const day = String(index + 1).padStart(2, "0");
        const date = `2025-04-${day}`;
        const photo = {
          ...localPhotoRecord(
            snapshot({
              relativePath: `${date}/photo.jpg`,
              fileName: `IMG_202504${day}_120000.jpg`,
              takenAt: `${date}T12:00:00.000Z`,
            }),
            [],
          ),
          analyzedAt: "2025-04-13T00:00:00.000Z",
          contentType: "scene" as const,
          caption: `Caption ${day}`,
          tags: [],
        };
        return [photo.id, photo];
      }),
    );
    const photoIds = Object.keys(photos);
    await saveLocalIndex(SOURCE_ID, {
      schemaVersion: 14,
      generatedAt: "",
      months: [{
        month: "2025-04",
        label: "April 2025",
        photoCount: 6,
        representativeCount: 6,
        analyzedCount: 6,
        coverPhotoId: photoIds[0],
      }],
      sections: [],
    });
    await saveLocalShard(SOURCE_ID, { month: "2025-04", generatedAt: "", photos });
    await writeLocalTripDefinitions(SOURCE_ID, [{
      id: localTripId("Six days", "2025-04-01"),
      name: "Six days",
      startDate: "2025-04-01",
      endDate: "2025-04-06",
    }]);

    const controller = new AbortController();
    let calls = 0;
    const progress: string[] = [];
    const result = await runLocalOrganize(
      { sourceId: SOURCE_ID, only: null, force: false },
      (event) => {
        if (event.message) progress.push(event.message);
      },
      controller.signal,
      {
        provider: {
          async summarizeDay(input) {
            calls++;
            if (calls === 6) controller.abort();
            return { summary: `Summary ${input.date}`, segments: [] };
          },
        },
        assertGazetteerReady: async () => {},
      },
    );

    const index = await loadLocalIndex(SOURCE_ID);
    expect(result).toMatchObject({ summarized: 5, days: 5 });
    expect(index.sections.flatMap((section) => section.days)).toHaveLength(5);
    expect((await loadLocalSearchIndex(SOURCE_ID))?.days).toHaveLength(5);
    expect(progress.filter((message) => message.startsWith("Local search index:"))).toHaveLength(1);
  });
});
