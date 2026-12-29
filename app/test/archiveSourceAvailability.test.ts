import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const storage = new Map<string, string>();
const local = (id: string) => ({
  sourceId: id,
  label: id,
  relativeDir: `Photos/${id}`,
  ignore: [],
  registeredAt: "2026-12-29T00:00:00.000Z",
  lastMountPath: null,
  lastFullScanAt: null,
  mirror: true,
  mirrorLastWriteAt: null,
  mirrorLastError: null,
});

beforeEach(() => {
  storage.clear();
  vi.resetModules();
  vi.stubGlobal("location", { protocol: "http:", hostname: "127.0.0.1" });
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, String(value)),
    removeItem: (key: string) => storage.delete(key),
    clear: () => storage.clear(),
  });
});
afterEach(() => vi.unstubAllGlobals());

describe("archive source availability", () => {
  it("defaults a local-only library to its first local source instead of OneDrive", async () => {
    const source = await import("../src/archiveSource");
    source.setOneDriveAvailability(false);
    source.setLocalSourceOptions([local("local-a"), local("local-b")]);
    expect(source.currentArchiveSource()).toEqual({ kind: "local", sourceId: "local-a" });
    expect(storage.get("archive-source-selection")).toBe("local:local-a");
    expect(source.selectArchiveSource("onedrive")).toBe(false);
    expect(source.selectArchiveSource("all")).toBe(false);
  });

  it("keeps the local selection when OneDrive becomes available and allows switching afterwards", async () => {
    const source = await import("../src/archiveSource");
    source.setOneDriveAvailability(false);
    source.setLocalSourceOptions([local("local-a"), local("local-b")]);
    expect(source.setOneDriveAvailability(true)).toBe(false);
    expect(source.currentArchiveSource()).toEqual({ kind: "local", sourceId: "local-a" });
    expect(source.selectArchiveSource("all")).toBe(true);
    expect(source.currentArchiveSource()).toEqual({ kind: "all" });
    expect(source.selectArchiveSource("onedrive")).toBe(true);
    expect(source.currentArchiveSource()).toEqual({ kind: "onedrive" });
  });

  it("falls back from a stored OneDrive choice when only local sources exist", async () => {
    storage.set("archive-source-selection", "onedrive");
    const source = await import("../src/archiveSource");
    source.setOneDriveAvailability(false);
    source.setLocalSourceOptions([local("local-a")]);
    expect(source.currentArchiveSource()).toEqual({ kind: "local", sourceId: "local-a" });
    expect(storage.get("archive-source-selection")).toBe("local:local-a");
  });
});
