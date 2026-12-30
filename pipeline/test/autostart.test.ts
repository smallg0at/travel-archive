import { afterEach, describe, expect, it } from "vitest";
import { realpathSync } from "node:fs";
import {
  autostartStatus,
  backgroundCommand,
  backgroundCommandFor,
  legacyRegisteredValue,
  registeredValue,
  runtimePath,
} from "../src/autostart.js";

const previousCommand = process.env.PHOTO_ARCHIVE_BACKGROUND_COMMAND;

afterEach(() => {
  if (previousCommand === undefined) delete process.env.PHOTO_ARCHIVE_BACKGROUND_COMMAND;
  else process.env.PHOTO_ARCHIVE_BACKGROUND_COMMAND = previousCommand;
});

describe("background command", () => {
  it("registers the installed app directly in its --background mode", () => {
    expect(backgroundCommandFor("C:\\Users\\O'Brien\\Photo Archive\\Photo Archive.exe")).toBe(
      '"C:\\Users\\O\'Brien\\Photo Archive\\Photo Archive.exe" --background',
    );
  });

  it("includes the app directory only for a development Electron launch", () => {
    expect(backgroundCommandFor("C:\\electron\\electron.exe", "C:\\Code\\proj\\desktop")).toBe(
      '"C:\\electron\\electron.exe" "C:\\Code\\proj\\desktop" --background',
    );
  });

  it("uses the exact command supplied by the desktop shell", () => {
    const command = '"C:\\Users\\small\\AppData\\Local\\Programs\\Photo Archive\\Photo Archive.exe" --background';
    process.env.PHOTO_ARCHIVE_BACKGROUND_COMMAND = command;
    expect(backgroundCommand()).toBe(command);
    expect(registeredValue()).toBe(command);
  });

  it("never registers wscript or a generated VBS/PowerShell pair", () => {
    process.env.PHOTO_ARCHIVE_BACKGROUND_COMMAND = backgroundCommandFor("C:\\Apps\\Photo Archive.exe");
    expect(registeredValue()).not.toMatch(/wscript|\.vbs|powershell|\.ps1/i);
    expect(legacyRegisteredValue()).toMatch(/^wscript\.exe ".*serve-at-login\.vbs"$/);
  });

  it("resolves a surviving runtime path rather than a transient shim", () => {
    expect(realpathSync(runtimePath())).toBe(runtimePath());
    expect(runtimePath()).not.toContain("fnm_multishells");
  });
});

describe("autostartStatus", () => {
  it("reports support per platform and an enabled entry only with a real command", async () => {
    const status = await autostartStatus();
    expect(status.supported).toBe(process.platform === "win32");
    if (!status.enabled) return;
    expect(status.command).not.toBe("");
    expect(status.command).toMatch(/Photo Archive\.exe|electron\.exe|--background/i);
  });
});
