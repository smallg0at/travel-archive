import { describe, expect, it } from "vitest";
import { parseByteRange } from "../src/server/byteRange.js";

describe("parseByteRange", () => {
  it("accepts full, open-ended, bounded and suffix ranges", () => {
    expect(parseByteRange(undefined, 100)).toEqual({ kind: "none" });
    expect(parseByteRange("bytes=0-9", 100)).toEqual({ kind: "range", range: { start: 0, end: 9, length: 10 } });
    expect(parseByteRange("bytes=90-", 100)).toEqual({ kind: "range", range: { start: 90, end: 99, length: 10 } });
    expect(parseByteRange("bytes=-12", 100)).toEqual({ kind: "range", range: { start: 88, end: 99, length: 12 } });
    expect(parseByteRange("bytes=98-100", 100)).toEqual({ kind: "range", range: { start: 98, end: 99, length: 2 } });
  });

  it("refuses malformed, multiple, empty and out-of-bounds ranges", () => {
    for (const header of ["bytes=-0", "bytes=-", "bytes=100-", "bytes=8-2", "bytes=1-2,4-5", "items=0-2"]) {
      expect(parseByteRange(header, 100), header).toEqual({ kind: "invalid" });
    }
    expect(parseByteRange("bytes=0-0", 0)).toEqual({ kind: "invalid" });
  });
});
