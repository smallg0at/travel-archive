import { describe, expect, it } from "vitest";
import { parseWindowsVolumeRoots } from "../src/localVolumes.js";

describe("parseWindowsVolumeRoots", () => {
  it("keeps unique absolute drive roots and rejects non-root output", () => {
    expect(parseWindowsVolumeRoots("C:\\\r\nE:\\\nC:\\\nnot a drive\nE:\\photos\n\\\\server\\share")).toEqual([
      "C:\\",
      "E:\\",
    ]);
  });
});
