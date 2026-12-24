import { describe, expect, it } from "vitest";
import { canReadGraphDirect } from "../src/metadataAccess.js";

describe("metadata reads", () => {
  it("lets the desktop page read through Graph or its server", () => {
    expect(canReadGraphDirect(true, true)).toBe(true);
  });

  it("lets the installed phone app read directly from Graph", () => {
    expect(canReadGraphDirect(false, false)).toBe(true);
  });

  it("keeps a LAN browser on the server-unavailable path", () => {
    expect(canReadGraphDirect(false, true)).toBe(false);
  });
});
