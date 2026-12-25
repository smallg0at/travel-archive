import { describe, expect, it } from "vitest";
import { cacheButtonState } from "../src/mobile/cacheButton.js";

describe("offline month download button", () => {
  it("keeps the primary CTA while months are missing", () => {
    expect(cacheButtonState(0, 126, false)).toEqual({ complete: false, secondary: false, disabled: false });
    expect(cacheButtonState(125, 126, false)).toEqual({ complete: false, secondary: false, disabled: false });
  });

  it("demotes the CTA when every month is already kept", () => {
    expect(cacheButtonState(126, 126, false)).toEqual({ complete: true, secondary: true, disabled: true });
    expect(cacheButtonState(130, 126, false)).toEqual({ complete: true, secondary: true, disabled: true });
  });

  it("disables the button while a download is running", () => {
    expect(cacheButtonState(40, 126, true)).toEqual({ complete: false, secondary: false, disabled: true });
  });

  it("does not mark an empty archive as complete", () => {
    expect(cacheButtonState(0, 0, false)).toEqual({ complete: false, secondary: false, disabled: false });
  });
});
