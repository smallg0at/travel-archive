import { afterEach, describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadLocalIndex, loadLocalSearchIndex, loadLocalTranslations, saveLocalIndex } from "../src/localArchiveStore.js";

let home = "";
const previousHome = process.env.ARCHIVE_HOME;
const SOURCE_ID = "source-a";

async function useHome(): Promise<void> {
  home = await mkdtemp(join(tmpdir(), "local-day-edit-"));
  process.env.ARCHIVE_HOME = home;
}

afterEach(async () => {
  if (previousHome === undefined) delete process.env.ARCHIVE_HOME;
  else process.env.ARCHIVE_HOME = previousHome;
  if (home) await rm(home, { recursive: true, force: true });
  home = "";
});

describe("local day edit", () => {
  it("writes the local day record and rebuilds only the local search index", async () => {
    await useHome();
    const { editLocalDay } = await import("../src/jobs/dayEdit.js");
    await saveLocalIndex(SOURCE_ID, {
      schemaVersion: 14,
      generatedAt: "",
      months: [],
      sections: [{
        id: "month-2025-04",
        kind: "month",
        name: "April 2025",
        startDate: "2025-04-12",
        endDate: "2025-04-12",
        days: [{
          date: "2025-04-12",
          place: null,
          summary: "Generated summary",
          photoIds: [],
          note: null,
          summarizedNote: null,
          edits: null,
          segments: [],
          summarizedPhotoIds: [],
        }],
        narrative: null,
        places: [],
        narrativeGeneratedAt: null,
      }],
    });

    await expect(editLocalDay(SOURCE_ID, "2025-04-12", { summary: { text: "invalid" } as never })).rejects.toThrow("summary must be a string or null");
    const result = await editLocalDay(SOURCE_ID, "2025-04-12", { summary: "Owner summary", note: "Keep this local" });
    const index = await loadLocalIndex(SOURCE_ID);

    expect(result).toMatchObject({ date: "2025-04-12", note: "Keep this local", stale: true });
    expect(index.sections[0].days[0]).toMatchObject({
      summary: "Owner summary",
      note: "Keep this local",
      edits: { summary: "Owner summary" },
    });
    expect((await loadLocalSearchIndex(SOURCE_ID))?.days).toEqual([["2025-04-12", "owner summary keep this local"]]);
    expect(existsSync(join(home, "data", "local", "sources", SOURCE_ID, "search.json"))).toBe(true);
    expect(existsSync(join(home, "data", "index.json"))).toBe(false);
    expect(existsSync(join(home, "data", "search.json"))).toBe(false);

    await expect(editLocalDay(SOURCE_ID, "2025-04-13", { summary: "No day" })).rejects.toThrow("No local day");
    await expect(editLocalDay(SOURCE_ID, "2025-04-12", { summary: "Translation", lang: "xx" })).rejects.toThrow("No content language");
    await editLocalDay(SOURCE_ID, "2025-04-12", { summary: "本地翻译编辑", lang: "zh-Hans" });
    expect((await loadLocalTranslations(SOURCE_ID, "zh-Hans", "index")).owner?.["2025-04-12"]?.summary).toBe("本地翻译编辑");
  });
});
