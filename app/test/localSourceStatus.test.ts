import { describe, expect, it, vi } from "vitest";
import type { PhotoRecord } from "@travel-archive/shared";
import {
  clearLocalSourceStatus,
  reportOfflineLocalSource,
  type LocalSourceStatusHost,
} from "../src/localSourceStatus";

function photo(overrides: Partial<PhotoRecord> = {}): PhotoRecord {
  return {
    id: "local:source-a:2025/04/local-photo.jpg",
    fileName: "local-photo.jpg",
    oneDrivePath: "",
    month: "2025-04",
    source: {
      kind: "local",
      sourceId: "source-a",
      relativePath: "2025/04/local-photo.jpg",
      fingerprint: "synthetic",
    },
    ...overrides,
  } as PhotoRecord;
}

function host(): LocalSourceStatusHost {
  return { textContent: "", hidden: true };
}

describe("local source offline lightbox status", () => {
  it("shows the source label inline when a local photo source is offline", async () => {
    const status = host();
    const resolve = vi.fn().mockResolvedValue({ status: "offline" });

    const reported = await reportOfflineLocalSource(photo(), status, {
      resolve,
      label: (id) => (id === "source-a" ? "Local Demo" : null),
      formatMessage: (label) => `${label} is offline.`,
      isCurrent: () => true,
    });

    expect(reported).toBe(true);
    expect(resolve).toHaveBeenCalledWith("source-a");
    expect(status).toEqual({ textContent: "Local Demo is offline.", hidden: false });
  });

  it("also reports an ambiguous mount as unavailable", async () => {
    const status = host();
    const reported = await reportOfflineLocalSource(photo(), status, {
      resolve: async () => ({ status: "ambiguous" }),
      label: () => null,
      formatMessage: (label) => `${label} is offline.`,
      isCurrent: () => true,
    });

    expect(reported).toBe(true);
    expect(status).toEqual({ textContent: "source-a is offline.", hidden: false });
  });

  it("shows the same inline status for a local video", async () => {
    const status = host();
    const video = photo({
      id: "local:source-a:2025/04/local-clip.mp4",
      fileName: "local-clip.mp4",
      video: { durationMs: 3000, width: 1280, height: 720, fourCC: "avc1" },
    });

    const reported = await reportOfflineLocalSource(video, status, {
      resolve: async () => ({ status: "offline" }),
      label: () => "Local Demo",
      formatMessage: (label) => `${label} is offline.`,
      isCurrent: () => true,
    });

    expect(reported).toBe(true);
    expect(status).toEqual({ textContent: "Local Demo is offline.", hidden: false });
  });

  it("does not touch the status for OneDrive, online sources, resolve errors or a stale selection", async () => {
    const online = host();
    const resolve = vi.fn().mockResolvedValue({ status: "online" });
    const deps = {
      resolve,
      label: () => "Local Demo",
      formatMessage: (label: string) => `${label} is offline.`,
      isCurrent: () => true,
    };

    expect(await reportOfflineLocalSource({ ...photo(), source: undefined }, online, deps)).toBe(false);
    expect(resolve).not.toHaveBeenCalled();
    expect(await reportOfflineLocalSource(photo(), online, deps)).toBe(false);
    expect(online).toEqual({ textContent: "", hidden: true });

    expect(
      await reportOfflineLocalSource(photo(), online, {
        ...deps,
        resolve: async () => ({ status: "offline" }),
        isCurrent: () => false,
      }),
    ).toBe(false);
    expect(
      await reportOfflineLocalSource(photo(), online, {
        ...deps,
        resolve: async () => {
          throw new Error("server unavailable");
        },
      }),
    ).toBe(false);
    expect(online).toEqual({ textContent: "", hidden: true });
  });

  it("clears the inline status when the viewer moves on", () => {
    const status = { textContent: "Local Demo is offline.", hidden: false };
    clearLocalSourceStatus(status);
    expect(status).toEqual({ textContent: "", hidden: true });
  });
});
