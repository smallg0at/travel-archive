import type { PhotoRecord } from "@travel-archive/shared";
import { describe, expect, it } from "vitest";
import { localPhotoRecord, type LocalPhotoSnapshot } from "../src/localRecord.js";

function snapshot(overrides: Partial<LocalPhotoSnapshot> = {}): LocalPhotoSnapshot {
  return {
    sourceId: "source-1",
    relativePath: "2025/photo.jpg",
    fingerprint: "sha256:first",
    fileName: "photo.jpg",
    month: "2025-04",
    takenAt: "2025-04-03T10:00:00.000Z",
    dateSource: "exif",
    timeSuspect: false,
    width: 1200,
    height: 800,
    bytes: 42,
    gps: null,
    video: null,
    ...overrides,
  };
}

function analyzedRecord(fingerprint = "sha256:first"): PhotoRecord {
  return {
    ...localPhotoRecord(snapshot({ fingerprint }), []),
    place: "Example",
    analyzedAt: "2025-04-04T00:00:00.000Z",
    contentType: "scene",
    caption: "An old caption",
    tags: ["old"],
    extractedText: "old text",
    notable: true,
    quality: "good",
    visibility: "normal",
  };
}

describe("localPhotoRecord", () => {
  it("uses a local ID and carries the local source fingerprint", () => {
    const record = localPhotoRecord(snapshot(), []);

    expect(record.id).toBe("local:source-1:2025/photo.jpg");
    expect(record.oneDrivePath).toBe("");
    expect(record.source).toEqual({
      kind: "local",
      sourceId: "source-1",
      relativePath: "2025/photo.jpg",
      fingerprint: "sha256:first",
    });
  });

  it("preserves derived work only for identical content", () => {
    const record = localPhotoRecord(snapshot(), [], analyzedRecord());
    expect(record.caption).toBe("An old caption");
    expect(record.place).toBe("Example");
    expect(record.analyzedAt).not.toBeNull();
  });

  it("clears derived work when content changes at the same path", () => {
    const record = localPhotoRecord(
      snapshot({ fingerprint: "sha256:replacement" }),
      [],
      analyzedRecord(),
    );
    expect(record.caption).toBeNull();
    expect(record.tags).toEqual([]);
    expect(record.extractedText).toBeNull();
    expect(record.place).toBeNull();
    expect(record.analyzedAt).toBeNull();
  });
});
