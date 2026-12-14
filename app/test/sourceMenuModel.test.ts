import { describe, expect, it } from "vitest";
import { allSourcesCount, indexPhotoCount, localSourcePathHint } from "../src/sourceMenuModel";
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
