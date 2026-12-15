import { describe, expect, it } from "vitest";
import { accentForeground } from "../src/accent";

describe("accent foreground contrast", () => {
  it("keeps white text on Fluent blue in both themes", () => {
    expect(accentForeground("#0078d4")).toBe("#ffffff");
    expect(accentForeground("#2899f5")).toBe("#ffffff");
    expect(accentForeground("#005a9e")).toBe("#ffffff");
  });

  it("switches to black text on bright accents", () => {
    expect(accentForeground("#FFD700")).toBe("#000000"); // yellow
    expect(accentForeground("#67e8f9")).toBe("#000000"); // light cyan
    expect(accentForeground("#00b7c3")).toBe("#000000"); // teal
    expect(accentForeground("#ffffff")).toBe("#000000");
    expect(accentForeground("#ffb900")).toBe("#000000"); // Windows gold
  });

  it("accepts short hex and rgb() spellings, and falls back to white otherwise", () => {
    expect(accentForeground("#fd0")).toBe("#000000");
    expect(accentForeground("rgb(0, 120, 212)")).toBe("#ffffff");
    expect(accentForeground("rgba(255, 215, 0, 1)")).toBe("#000000");
    expect(accentForeground("#000000")).toBe("#ffffff");
    expect(accentForeground("")).toBe("#ffffff");
    expect(accentForeground("not-a-colour")).toBe("#ffffff");
    expect(accentForeground(null)).toBe("#ffffff");
  });
});
