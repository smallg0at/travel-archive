import { describe, expect, it } from "vitest";
import { shouldShowTripSuggestions, type TripSuggestionPhase } from "../src/tripSuggestionVisibility";

const ready: TripSuggestionPhase = { status: "ready", count: 10 };

describe("trip suggestion visibility", () => {
  it("shows the suggestions on the Trip tab while loading or when rows exist", () => {
    expect(shouldShowTripSuggestions("trip", false, { status: "loading" })).toBe(true);
    expect(shouldShowTripSuggestions("trip", false, ready)).toBe(true);
    expect(shouldShowTripSuggestions("trip", false, { status: "ready", count: 1 })).toBe(true);
  });

  it("hides them on every other Generate sub-tab, not only Analyze", () => {
    for (const tab of ["analyze", "organize", "translate", "screens", undefined]) {
      expect(shouldShowTripSuggestions(tab, false, ready), String(tab)).toBe(false);
      expect(shouldShowTripSuggestions(tab, false, { status: "loading" }), String(tab)).toBe(false);
    }
  });

  it("stays hidden when there are no results, loading failed, or the source is local", () => {
    expect(shouldShowTripSuggestions("trip", false, { status: "empty" })).toBe(false);
    expect(shouldShowTripSuggestions("trip", false, { status: "failed" })).toBe(false);
    expect(shouldShowTripSuggestions("trip", true, ready)).toBe(false);
    expect(shouldShowTripSuggestions("trip", true, { status: "loading" })).toBe(false);
    expect(shouldShowTripSuggestions("analyze", true, ready)).toBe(false);
  });
});
