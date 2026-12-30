import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { AutostartStatus } from "@travel-archive/shared";
import { homeFile } from "./paths.js";

const exec = promisify(execFile);

/**
 * Starting the archive server at sign-in, with no window and no script host.
 *
 * The installed Electron app has a `--background` mode: it starts the same
 * bundled pipeline server as the windowed app, never creates a BrowserWindow,
 * and stays as its single-instance owner. A normal launch wakes that process
 * and opens the window on the server it already runs. The Run key therefore
 * points straight at `Photo Archive.exe --background`; no wscript.exe, VBScript
 * or PowerShell is involved.
 *
 * The desktop shell supplies the exact command through
 * `PHOTO_ARCHIVE_BACKGROUND_COMMAND` (development needs the app directory
 * argument too). A packaged pipeline server started by the legacy launcher
 * has no parent shell to supply it, so it detects its own installed app beside
 * `resources/app.asar` and can migrate that old registration too.
 *
 * **Not a Windows service.** A service runs in session 0 with no user profile,
 * which is where the device-code sign-in, `ARCHIVE_HOME` under AppData and
 * OneDrive's own sync do not fit. Sign-in at logon is the right moment: the
 * user is there once a day if the token ever needs them.
 */

/** The Run key's value name. Namespaced to this app, not to the machine's. */
const VALUE = "PhotoArchiveServer";
const RUN_KEY = String.raw`HKCU\Software\Microsoft\Windows\CurrentVersion\Run`;
const ENV_COMMAND = "PHOTO_ARCHIVE_BACKGROUND_COMMAND";

/** Legacy wrapper files from before the desktop app owned sign-in startup. */
const LEGACY_LAUNCHER = "serve-at-login.ps1";
const LEGACY_WRAPPER = "serve-at-login.vbs";
const LEGACY_TRACE = "serve-at-login.trace";

const supported = process.platform === "win32";

/** Command-line quoting for one argument (MSVCRT rules, which `reg.exe` reads). */
function quoteForCmd(arg: string): string {
  return `"${arg.replace(/(\\*)"/g, "$1$1\\\"").replace(/(\\+)$/, "$1$1")}"`;
}

/** The real runtime path, preferring the surviving target of a symlink. */
export function runtimePath(): string {
  try {
    return realpathSync(process.execPath);
  } catch {
    return process.execPath;
  }
}

/** Windows Run-key line for `<exe> [app-path] --background`. */
export function backgroundCommandFor(execPath: string, appPath?: string | null): string {
  const parts = [quoteForCmd(execPath)];
  if (appPath) parts.push(quoteForCmd(appPath));
  parts.push("--background");
  return parts.join(" ");
}

function defaultBackgroundCommand(): string {
  return backgroundCommandFor(runtimePath());
}

/**
 * The exact command registered under the Run key, or null when this process
 * is not running under the desktop app (standalone CLI/test).
 */
export function backgroundCommand(): string | null {
  const explicit = process.env[ENV_COMMAND]?.trim();
  if (explicit) return explicit;
  const exe = runtimePath();
  // An installed app has its own asar beside the executable. Electron's
  // development binary has only default_app.asar, and a bare node.exe has
  // neither: those need the explicit command from the desktop shell.
  if (existsSync(join(dirname(exe), "resources", "app.asar"))) return defaultBackgroundCommand();
  return null;
}

/** The line a legacy VBS registration used for this archive home. */
export function legacyRegisteredValue(): string {
  return `wscript.exe ${quoteForCmd(homeFile(LEGACY_WRAPPER))}`;
}

/** The line registered now, or an empty string when unavailable. */
export function registeredValue(): string {
  return backgroundCommand() ?? "";
}

/** `reg.exe`, hidden. */
const reg = (args: string[]) => exec("reg", args, { windowsHide: true });

let registration: string | null = null;
let migration: Promise<void> | null = null;

/**
 * What the Run key actually stores, read once at start-up and maintained here
 * afterwards. A missing value means nothing starts at sign-in.
 */
async function registeredLine(): Promise<string> {
  if (!supported) return "";
  if (registration !== null) return registration;
  try {
    const { stdout } = await reg(["query", RUN_KEY, "/v", VALUE]);
    const line = stdout.split(/\r?\n/).find((l) => l.includes("REG_SZ"));
    registration = line ? line.slice(line.indexOf("REG_SZ") + "REG_SZ".length).trim() : "";
  } catch {
    registration = "";
  }
  return registration;
}

function sameCommand(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

function isLegacyForThisHome(command: string): boolean {
  const wrapper = homeFile(LEGACY_WRAPPER).replace(/\//g, "\\").toLowerCase();
  return command.replace(/\//g, "\\").toLowerCase().includes(wrapper);
}

async function removeLegacyFiles(): Promise<void> {
  await Promise.all(
    [LEGACY_LAUNCHER, LEGACY_WRAPPER, LEGACY_TRACE].map((name) =>
      rm(homeFile(name), { force: true }).catch(() => {}),
    ),
  );
}

/**
 * Upgrades an old `wscript.exe ...serve-at-login.vbs` Run value in place. The
 * old scripts are removed only after the new direct app command is written.
 */
async function migrateLegacy(line: string): Promise<void> {
  const command = backgroundCommand();
  if (!command || !isLegacyForThisHome(line) || sameCommand(line, command)) return;
  if (!migration) {
    migration = (async () => {
      try {
        await reg(["add", RUN_KEY, "/v", VALUE, "/t", "REG_SZ", "/d", command, "/f"]);
        registration = command;
        await removeLegacyFiles();
      } catch {
        // Keep the old registration and scripts if the migration could not be
        // written; it still starts the server until the next attempt.
      }
    })();
  }
  await migration;
}

/** Asks once at start-up and upgrades a legacy VBS registration if present. */
export function warmAutostartCache(): void {
  void registeredLine().then((line) => {
    if (line && isLegacyForThisHome(line)) return migrateLegacy(line);
    return undefined;
  });
}

export async function autostartStatus(): Promise<AutostartStatus> {
  if (!supported) {
    return { supported: false, enabled: false, script: "", command: "" };
  }
  let command = await registeredLine();
  if (command && isLegacyForThisHome(command)) {
    await migrateLegacy(command);
    command = await registeredLine();
  }
  const wanted = backgroundCommand();
  const enabled =
    command !== "" &&
    ((wanted !== null && sameCommand(command, wanted)) || isLegacyForThisHome(command));
  return {
    supported: true,
    enabled,
    script: wanted ?? "",
    command,
  };
}

/**
 * Turns sign-in start-up on or off.
 *
 * Enabling writes the app's own `--background` command to the Run key and
 * cleans up the old VBS/PowerShell launchers. Disabling removes the value and
 * any legacy files. The cache keeps Settings reads from spawning reg.exe on
 * every open.
 */
export async function setAutostart(enabled: boolean): Promise<AutostartStatus> {
  if (!supported) throw new Error("Sign-in start-up is only supported on Windows.");
  if (migration) await migration.catch(() => {});

  if (enabled) {
    const command = backgroundCommand();
    if (!command) {
      throw new Error(
        "Sign-in start-up is managed by the installed Photo Archive desktop app. Open the app normally and try again.",
      );
    }
    await reg(["add", RUN_KEY, "/v", VALUE, "/t", "REG_SZ", "/d", command, "/f"]);
    registration = command;
    await removeLegacyFiles();
    return autostartStatus();
  }

  if ((await registeredLine()) !== "") {
    await reg(["delete", RUN_KEY, "/v", VALUE, "/f"]).catch(() => {});
  }
  registration = "";
  await removeLegacyFiles();
  return autostartStatus();
}
