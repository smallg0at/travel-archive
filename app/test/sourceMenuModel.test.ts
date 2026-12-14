import { describe, expect, it } from "vitest";
import { allSourcesCount, indexPhotoCount, localSourcePathHint, selectedSourcePresence } from "../src/sourceMenuModel";
import { YEAR_VIEW_THRESHOLD, usesYearView } from "../src/yearView";

describe("source menu model", () => {
  it("formats a mount hint without changing its identity", () => {
    expect(localSourcePathHint({ lastMountPath: "F:\\", relativeDir: "Photos/2025" })).toBe("F:\\Photos\\2025");
    expect(localSourcePathHint({ lastMountPath: "C:\\Archive", relativeDir: "" })).toBe("C:\\Archive");
    expect(localSourcePathHint({ lastMountPath: "/Volumes/Card", relativeDir: "Photos/2025" })).toBe("/Volumes/Card/Photos/2025");
    expect(localSourcePathHint({ lastMountPath: null, relativeDir: "Photos/2025" })).toBe("Photos\\2025");
  });

  it("adds all counts only when every source count is known", () => {
    const counts = new Map<string, number | null>([
      ["onedrive", 120],
      ["local:a", 30],
      ["local:b", 50],
    ]);
    expect(allSourcesCount(counts, ["local:a", "local:b"])).toBe(200);
    expect(allSourcesCount(counts, ["local:a", "local:missing"])).toBeNull();
    counts.set("onedrive", null);
    expect(allSourcesCount(counts, ["local:a", "local:b"])).toBeNull();
  });

  it("reports offline and ambiguous presence for the selected source or the All view", () => {
    const sources = [
      { sourceId: "local-a", label: "Card A" },
      { sourceId: "local-b", label: "Card B" },
    ];
    const statuses = new Map<string, "checking" | "online" | "offline" | "ambiguous">([
      ["local-a", "online"],
      ["local-b", "offline"],
    ]);
    expect(selectedSourcePresence("onedrive", sources, statuses)).toBeNull();
    expect(selectedSourcePresence("local:local-a", sources, statuses)).toBeNull();
    expect(selectedSourcePresence("local:local-b", sources, statuses)).toEqual({
      status: "offline",
      local: true,
      sourceIds: ["local-b"],
    });
    // All stays quiet while OneDrive answers or any local source is online.
    expect(selectedSourcePresence("all", sources, statuses, true)).toBeNull();
    expect(selectedSourcePresence("all", sources, statuses, false)).toBeNull();
    statuses.set("local-a", "ambiguous");
    expect(selectedSourcePresence("local:local-a", sources, statuses)).toEqual({
      status: "ambiguous",
      local: true,
      sourceIds: ["local-a"],
    });
    // All warns only when OneDrive and every local source are down together.
    expect(selectedSourcePresence("all", sources, statuses, false)).toEqual({
      status: "offline",
      local: false,
      sourceIds: ["local-a", "local-b"],
    });
    statuses.set("local-a", "offline");
    expect(selectedSourcePresence("all", sources, statuses, false)).toEqual({
      status: "offline",
      local: false,
      sourceIds: ["local-a", "local-b"],
    });
    expect(selectedSourcePresence("all", sources, statuses, true)).toBeNull();
    statuses.set("local-b", "online");
    expect(selectedSourcePresence("all", sources, statuses, false)).toBeNull();
    statuses.set("local-a", "checking");
    expect(selectedSourcePresence("all", sources, statuses, false)).toBeNull();
  });

  it("reads photo totals from month summaries and tolerates a missing index", () => {
    expect(indexPhotoCount({ months: [{ photoCount: 2 }, { photoCount: 3 }, {}] })).toBe(5);
    expect(indexPhotoCount(null)).toBeNull();
    expect(indexPhotoCount({})).toBeNull();
  });
});

describe("year view threshold", () => {
  it("opens the year timeline only for years below the threshold", () => {
    expect(YEAR_VIEW_THRESHOLD).toBe(100);
    expect(usesYearView(0)).toBe(true);
    expect(usesYearView(99)).toBe(true);
    expect(usesYearView(100)).toBe(false);
    expect(usesYearView(101)).toBe(false);
    expect(usesYearView(Number.NaN)).toBe(false);
  });
});
