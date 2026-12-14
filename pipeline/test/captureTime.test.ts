import { describe, expect, it } from "vitest";
import { resolveCaptureTime } from "../src/util.js";

describe("resolveCaptureTime", () => {
  it("prefers EXIF and flags a conflicting camera clock", () => {
    expect(
      resolveCaptureTime("IMG_20250412_143022.jpg", "2025-04-12T16:00:00.000Z", null),
    ).toEqual({
      takenAt: "2025-04-12T16:00:00.000Z",
      dateSource: "exif",
      timeSuspect: true,
    });
  });

  it("uses filename dates and marks a missing clock as suspect", () => {
    expect(resolveCaptureTime("Screenshot_2025-04-12.png", null, null)).toEqual({
      takenAt: "2025-04-12T00:00:00.000Z",
      dateSource: "filename-date",
      timeSuspect: true,
    });
  });

  it("falls back to filesystem creation time, then to no date", () => {
    expect(resolveCaptureTime("photo.jpg", null, "2024-01-02T03:04:05.000Z")).toEqual({
      takenAt: "2024-01-02T03:04:05.000Z",
      dateSource: "filesystem",
      timeSuspect: true,
    });
    expect(resolveCaptureTime("photo.jpg", null, null)).toEqual({
      takenAt: null,
      dateSource: "none",
      timeSuspect: false,
    });
  });
});
