import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  PrivacyStatus,
  ScreenshotAppsStatus,
} from "../src/backend";

const fetchMock = vi.fn();
let backend: typeof import("../src/backend");

beforeAll(async () => {
  vi.stubGlobal("location", { protocol: "http:", hostname: "127.0.0.1", port: "17923" });
  vi.stubGlobal("fetch", fetchMock);
  backend = await import("../src/backend");
});

beforeEach(() => {
  fetchMock.mockReset();
});

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 403 ? "Forbidden" : "OK",
    json: async () => body,
  } as Response;
}

const prv: PrivacyStatus = {
  remote: {
    policy: { showWithheldScreenshots: true, stripDerivedText: true },
    defaults: { showWithheldScreenshots: true, stripDerivedText: true },
    revision: 3,
    exposed: true,
    gated: true,
    file: "data/privacy.json",
    warning: null,
  },
  terms: {
    file: "redaction-terms.json",
    status: "ok",
    warning: null,
    count: 6,
    terms: [
      { id: "id1", hint: "Yu•••", length: 6, kind: "literal" },
      { id: "id2", hint: "••••••", length: 12, kind: "regex" },
      { id: "preset:passport", hint: "Passport number", length: 0, kind: "preset", preset: "passport" },
    ],
    presets: [
      { id: "passport", active: true },
      { id: "bank_card", active: true },
      { id: "national_id", active: false },
      { id: "iban", active: true },
      { id: "booking_reference", active: true },
    ],
  },
};

const apps: ScreenshotAppsStatus = {
  baselineCount: 2,
  overlayFile: "data/screenshot-apps.json",
  overlay: "none",
  warning: null,
  apps: [
    {
      package: "com.example.maps",
      count: 4,
      allowed: true,
      baseline: "shipped",
      overlay: "none",
    },
  ],
  unlabelledCount: 2,
  totalScreenshots: 6,
};

function lastCall(): [string, RequestInit] {
  const call = fetchMock.mock.calls.at(-1)!;
  return [String(call[0]), call[1] as RequestInit];
}

describe("privacy read wrappers", () => {
  it("reads privacy status with credentials and returns the response", async () => {
    fetchMock.mockResolvedValue(jsonResponse(prv));
    await expect(backend.privacyStatus()).resolves.toEqual(prv);
    const [url, init] = lastCall();
    expect(url).toMatch(/\/settings\/privacy$/);
    expect(init.method).toBeUndefined();
    expect(init.credentials).toBe("include");
    expect(init.cache).toBe("no-store");
  });

  it("returns null for 403 and unreachable reads", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: "local only" }, 403));
    await expect(backend.privacyStatus()).resolves.toBeNull();
    fetchMock.mockRejectedValueOnce(new TypeError("offline"));
    await expect(backend.privacyStatus()).resolves.toBeNull();
    fetchMock.mockResolvedValueOnce(jsonResponse(apps));
    await expect(backend.screenshotAppsStatus()).resolves.toEqual(apps);
    fetchMock.mockResolvedValueOnce(jsonResponse(apps, 403));
    await expect(backend.screenshotAppsStatus()).resolves.toBeNull();
    fetchMock.mockRejectedValueOnce(new TypeError("offline"));
    await expect(backend.screenshotAppsStatus()).resolves.toBeNull();
  });

  it("reads local render settings", async () => {
    const render = {
      file: ".env",
      configuredPath: "C:/ffmpeg/ffmpeg.exe",
      source: "env-file" as const,
      shadowed: false,
      render: { images: true, heif: false, ffmpeg: "C:/ffmpeg/ffmpeg.exe" },
    };
    fetchMock.mockResolvedValueOnce(jsonResponse(render));
    await expect(backend.renderSettingsStatus()).resolves.toEqual(render);
    expect(lastCall()[0]).toMatch(/\/settings\/render$/);
    fetchMock.mockResolvedValueOnce(jsonResponse({}, 403));
    await expect(backend.renderSettingsStatus()).resolves.toBeNull();
  });
});

describe("privacy write wrappers", () => {
  it("updates only the remote privacy fields through PUT", async () => {
    const updated = { ...prv.remote, policy: { showWithheldScreenshots: false, stripDerivedText: true } };
    fetchMock.mockResolvedValueOnce(jsonResponse(updated));
    await expect(backend.setRemotePrivacy({ showWithheldScreenshots: false })).resolves.toEqual(updated);
    const [url, init] = lastCall();
    expect(url).toMatch(/\/settings\/privacy\/remote$/);
    expect(init.method).toBe("PUT");
    expect(JSON.parse(String(init.body))).toEqual({ showWithheldScreenshots: false });
    expect((init.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
    expect(init.credentials).toBe("include");
  });

  it("toggles one app, resets malformed apps, and handles reset confirmation target", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(apps));
    await expect(backend.setScreenshotApp("com.example.maps", false)).resolves.toEqual(apps);
    expect(lastCall()[1].method).toBe("POST");
    expect(lastCall()[0]).toMatch(/\/settings\/privacy\/apps$/);
    expect(JSON.parse(String(lastCall()[1].body))).toEqual({ package: "com.example.maps", allowed: false });

    fetchMock.mockResolvedValueOnce(jsonResponse({ ...apps, overlay: "ok" }));
    await expect(backend.resetScreenshotApps()).resolves.toMatchObject({ overlay: "ok" });
    expect(lastCall()[0]).toMatch(/\/settings\/privacy\/apps\/reset$/);
    expect(lastCall()[1].method).toBe("POST");
    expect(JSON.parse(String(lastCall()[1].body))).toEqual({});
  });

  it("uses exactly one add, remove, preset or replace payload for redaction rules", async () => {
    const terms = prv.terms;
    fetchMock.mockResolvedValueOnce(jsonResponse(terms));
    await expect(backend.addRedactionTerm("Yuchen Liu")).resolves.toEqual(terms);
    expect(lastCall()[0]).toMatch(/\/settings\/privacy\/terms$/);
    expect(lastCall()[1].method).toBe("POST");
    expect(JSON.parse(String(lastCall()[1].body))).toEqual({ add: "Yuchen Liu", kind: "literal" });

    fetchMock.mockResolvedValueOnce(jsonResponse(terms));
    await expect(backend.addRedactionTerm("^ID\\d+$", "regex")).resolves.toEqual(terms);
    expect(lastCall()[1].method).toBe("POST");
    expect(JSON.parse(String(lastCall()[1].body))).toEqual({ add: "^ID\\d+$", kind: "regex" });

    fetchMock.mockResolvedValueOnce(jsonResponse(terms));
    await expect(backend.removeRedactionTerm("id1")).resolves.toEqual(terms);
    expect(lastCall()[1].method).toBe("POST");
    expect(JSON.parse(String(lastCall()[1].body))).toEqual({ remove: "id1" });

    fetchMock.mockResolvedValueOnce(jsonResponse(terms));
    await expect(backend.setRedactionPreset("national_id", true)).resolves.toEqual(terms);
    expect(lastCall()[0]).toMatch(/\/settings\/privacy\/terms$/);
    expect(lastCall()[1].method).toBe("POST");
    expect(JSON.parse(String(lastCall()[1].body))).toEqual({ preset: "national_id", enabled: true });

    fetchMock.mockResolvedValueOnce(jsonResponse({ ...terms, terms: [], count: 5 }));
    await expect(backend.replaceRedactionTerms([])).resolves.toMatchObject({ terms: [] });
    expect(lastCall()[0]).toMatch(/\/settings\/privacy\/terms\/replace$/);
    expect(lastCall()[1].method).toBe("PUT");
    expect(JSON.parse(String(lastCall()[1].body))).toEqual({
      terms: [],
      patterns: [],
      disabledPresets: [],
    });

    fetchMock.mockResolvedValueOnce(jsonResponse(terms));
    await expect(backend.replaceRedactionTerms(["Name"], ["^ID\\d+$"], ["passport"])).resolves.toEqual(terms);
    expect(JSON.parse(String(lastCall()[1].body))).toEqual({
      terms: ["Name"],
      patterns: ["^ID\\d+$"],
      disabledPresets: ["passport"],
    });
  });

  it("saves or clears the FFmpeg path through PUT", async () => {
    const render = {
      file: ".env",
      configuredPath: null,
      source: "path" as const,
      shadowed: false,
      render: { images: true, heif: true, ffmpeg: "ffmpeg" },
    };
    fetchMock.mockResolvedValueOnce(jsonResponse(render));
    await expect(backend.setFfmpegPath(null)).resolves.toEqual(render);
    expect(lastCall()[0]).toMatch(/\/settings\/render\/ffmpeg$/);
    expect(lastCall()[1].method).toBe("PUT");
    expect(JSON.parse(String(lastCall()[1].body))).toEqual({ path: null });

    fetchMock.mockResolvedValueOnce(jsonResponse({ ...render, configuredPath: "C:/Tools/ffmpeg.exe" }));
    await expect(backend.setFfmpegPath("C:/Tools/ffmpeg.exe")).resolves.toMatchObject({
      configuredPath: "C:/Tools/ffmpeg.exe",
    });
    expect(JSON.parse(String(lastCall()[1].body))).toEqual({ path: "C:/Tools/ffmpeg.exe" });
  });

  it("throws the server message for failed writes and keeps the error code", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: "That term is already listed.", code: "duplicate" }, 400));
    await expect(backend.addRedactionTerm("Yuchen Liu")).rejects.toMatchObject({
      message: "That term is already listed.",
      code: "duplicate",
    });
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: "Only local callers may change privacy settings." }, 403));
    await expect(backend.setRemotePrivacy({ stripDerivedText: false })).rejects.toThrow(
      "Only local callers may change privacy settings.",
    );
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: "Invalid path." }, 400));
    await expect(backend.setFfmpegPath("bad\npath")).rejects.toThrow("Invalid path.");
  });
});
