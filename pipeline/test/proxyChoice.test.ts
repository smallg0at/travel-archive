import { describe, expect, it } from "vitest";
import type { ProxySettings } from "@travel-archive/shared";
import { chooseProxy } from "../src/proxy.js";

const base: ProxySettings = {
  systemEnabled: false,
  systemDetected: "http://127.0.0.1:10808",
  aiMode: "system",
  aiUrl: null,
  graphMode: "direct",
  graphUrl: null,
};

const ai = "https://generativelanguage.googleapis.com";
const graph = "https://graph.microsoft.com";

describe("which proxy an origin uses", () => {
  it("uses the detected proxy for AI when the mode is system", () => {
    // The switch that had to also be on is gone; this is the 2026-12-05 bug.
    expect(chooseProxy(ai, base)).toBe("http://127.0.0.1:10808");
  });

  it("does not need the retired system switch to be true", () => {
    expect(chooseProxy(ai, { ...base, systemEnabled: true })).toBe("http://127.0.0.1:10808");
  });

  it("goes direct when AI is set to direct", () => {
    expect(chooseProxy(ai, { ...base, aiMode: "direct" })).toBeNull();
  });

  it("uses a custom AI URL even when nothing is detected", () => {
    const s = { ...base, aiMode: "custom" as const, aiUrl: "http://127.0.0.1:9999", systemDetected: null };
    expect(chooseProxy(ai, s)).toBe("http://127.0.0.1:9999");
  });

  it("keeps Graph direct by default", () => {
    expect(chooseProxy(graph, base)).toBeNull();
  });

  it("follows the system proxy for Graph when asked", () => {
    expect(chooseProxy(graph, { ...base, graphMode: "system" })).toBe("http://127.0.0.1:10808");
  });

  it("never proxies loopback", () => {
    expect(chooseProxy("http://127.0.0.1:1234", base)).toBeNull();
    expect(chooseProxy("http://localhost:11434", base)).toBeNull();
  });

  it("falls back to direct when nothing is detected", () => {
    expect(chooseProxy(ai, { ...base, systemDetected: null })).toBeNull();
  });
});
