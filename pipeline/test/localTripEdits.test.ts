import { afterEach, describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadLocalIndex, loadLocalTranslations, saveLocalIndex } from "../src/localArchiveStore.js";
import { localTripId, writeLocalTripDefinitions } from "../src/localTripDefs.js";

let home = "";
const previousHome = process.env.ARCHIVE_HOME;
const SOURCE_ID = "source-a";

async function useHome(): Promise<void> {
  home = await mkdtemp(join(tmpdir(), "local-trip-edits-"));
  process.env.ARCHIVE_HOME = home;
}

afterEach(async () => {
  if (previousHome === undefined) delete process.env.ARCHIVE_HOME;
  else process.env.ARCHIVE_HOME = previousHome;
  if (home) await rm(home, { recursive: true, force: true });
  home = "";
});

describe("local trip edits", () => {
  it("defines, edits, renames and deletes trips within the local partition", async () => {
    await useHome();
    const { defineLocalTrip, deleteLocalTrip, editLocalTrip, renameLocalTrip } = await import("../src/jobs/localTrip.js");
    await expect(defineLocalTrip(SOURCE_ID, "2025-04-12", "2025-04-12", "No photos")).rejects.toThrow("No local days");
    const id = localTripId("City visit", "2025-04-12");
    const day = {
      date: "2025-04-12",
      place: null,
      summary: "A local day",
      photoIds: [],
      segments: [],
      summarizedPhotoIds: [],
    };
    await saveLocalIndex(SOURCE_ID, {
      schemaVersion: 14,
      generatedAt: "",
      months: [],
      sections: [{
        id,
        kind: "trip",
        name: "City visit",
        startDate: day.date,
        endDate: day.date,
        days: [day],
        narrative: "Generated trip",
        places: [],
        narrativeGeneratedAt: new Date().toISOString(),
      }],
    });
    await writeLocalTripDefinitions(SOURCE_ID, [{ id, name: "City visit", startDate: day.date, endDate: day.date }]);

    await expect(editLocalTrip(SOURCE_ID, id, { name: { text: "invalid" } as never })).rejects.toThrow("name must be a string or null");
    await editLocalTrip(SOURCE_ID, id, { narrative: "Owner narrative" });
    await editLocalTrip(SOURCE_ID, id, { name: "本地名称", lang: "zh-Hans" });
    expect((await loadLocalTranslations(SOURCE_ID, "zh-Hans", "index")).tripOwner?.[id]?.name).toBe("本地名称");

    await renameLocalTrip(SOURCE_ID, id, "Renamed local trip");
    let index = await loadLocalIndex(SOURCE_ID);
    expect(index.sections[0]).toMatchObject({
      kind: "trip",
      name: "Renamed local trip",
      narrative: "Owner narrative",
      edits: { name: "Renamed local trip", narrative: "Owner narrative" },
    });

    await deleteLocalTrip(SOURCE_ID, id);
    index = await loadLocalIndex(SOURCE_ID);
    expect(index.sections[0]).toMatchObject({ kind: "month", days: [{ date: day.date, summary: "A local day" }] });
    expect((await loadLocalTranslations(SOURCE_ID, "zh-Hans", "index")).tripOwner?.[id]).toBeUndefined();

    const next = await defineLocalTrip(SOURCE_ID, day.date, day.date, "New local trip");
    expect(next.id).toBe(localTripId("New local trip", day.date));
    expect((await loadLocalIndex(SOURCE_ID)).sections[0].id).toBe(next.id);
    expect(existsSync(join(home, "data", "local", "sources", SOURCE_ID, "trips.json"))).toBe(true);
    expect(existsSync(join(home, "data", "trips.json"))).toBe(false);
    expect(existsSync(join(home, "data", "index.json"))).toBe(false);
  });
});
