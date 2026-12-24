import type { RemoteAccessStatus } from "@travel-archive/shared";
import { env } from "./env.js";
import { dataFile } from "./paths.js";
import { isExposedHost, LOOPBACK_HOST, readSavedEnv, saveConfig } from "./configStore.js";
import { lanIpv4Addresses } from "./lanAddresses.js";
import { servesThisApp } from "./staticApp.js";

/**
 * Who can reach the job server: read from `.env`, written through Settings.
 *
 * Two things make this different from every other setting in the form. It is
 * **decided at startup** — `server.listen` takes the host and `makeAccess` the
 * password, both once — so a save is a save and not a change, and the status
 * says which of the two has happened. And it is the one setting whose mistake
 * is invisible until it matters: a host that cannot be bound is a server that
 * never starts again, so the value is chosen from two options rather than
 * typed (see `HOST_VALUES` in configStore.ts).
 */

export const isExposed = isExposedHost;

/**
 * The access settings as the server actually starts with them.
 *
 * A non-loopback bind without a shared password is refused by default: the
 * server stays on loopback so the local app keeps working and nothing is
 * silently opened to the network. `ARCHIVE_ALLOW_OPEN=1` is the explicit
 * opt-out, and it is deliberately not a Settings key.
 */
export interface StartupAccess {
  host: string;
  password: string | null;
}

export interface ResolvedStartupAccess extends StartupAccess {
  /** The host that was asked for before the password rule was applied. */
  requestedHost: string;
  /** True when a network bind was refused because no password was set. */
  refusedOpen: boolean;
}

export function resolveStartupAccess(requested: {
  host: string;
  password: string | null;
  allowOpen: boolean;
}): ResolvedStartupAccess {
  const password = requested.password || null;
  if (isExposedHost(requested.host) && !password && !requested.allowOpen) {
    return {
      host: LOOPBACK_HOST,
      requestedHost: requested.host,
      password: null,
      refusedOpen: true,
    };
  }
  return {
    host: requested.host,
    requestedHost: requested.host,
    password,
    refusedOpen: false,
  };
}

/**
 * The server's own answer, taken from `.env` **at startup**.
 *
 * Captured at module load rather than read when asked, because `saveConfig`
 * rewrites `process.env` and reloads the live `env` object the moment a form
 * is submitted — and the running server has not changed at that point. Reading
 * `env.archiveHost` later would report the *saved* answer as the running one,
 * which is precisely the lie `restartNeeded` exists to prevent.
 */
const STARTUP = resolveStartupAccess({
  host: env.archiveHost,
  password: env.archivePassword ?? null,
  allowOpen: env.archiveAllowOpen,
});
const RUNNING = { host: STARTUP.host, password: STARTUP.password };

export const runningHost = RUNNING.host;
export const runningExposed = isExposed(RUNNING.host);
export const runningPassword = RUNNING.password;
/** True when ARCHIVE_HOST asked for the network but lacked a password. */
export const runningRefusedOpen = STARTUP.refusedOpen;
/** The requested bind, before a missing password sent the server to loopback. */
export const runningRequestedHost = STARTUP.requestedHost;

/**
 * The two ports a remote reader needs, taken at startup exactly as the
 * listeners take them.
 *
 * `DESKTOP_PORT` is `startAppServer`'s knob (serve.ts) and the desktop shell's;
 * `SERVE_PORT` is the API's, via `env`. Reading them here, beside the host,
 * keeps the address the settings page prints and the firewall rule that is
 * added from ever disagreeing about which ports are in play.
 */
const APP_PORT = Number(process.env.DESKTOP_PORT ?? 17923);
export const runningPorts = { page: APP_PORT, api: env.servePort };

/** Each port once: a test setup may run the page and the API on the same one. */
export const remotePorts = (): number[] => [...new Set([runningPorts.page, runningPorts.api])];

/**
 * Where this machine can be reached from another device.
 *
 * The addresses come from the machine's own interfaces, filtered to the
 * private IPv4 ranges. That filter is not cosmetic: the page's CSP lists
 * exactly these ranges (`staticApp.ts`), so an address outside them would
 * open a page whose API calls the browser then refuses — a URL that loads
 * and cannot work is worse than no URL.
 *
 * A bind to a specific address reports that one; `0.0.0.0` reports every
 * private address the machine holds, because that is what it is listening on.
 */
function reachableAddresses(host: string, exposed: boolean): string[] {
  if (!exposed) return [];
  // `0.0.0.0` is the wildcard, not an address anyone can type; the machine's
  // own interfaces are what it is actually listening on.
  if (host === "0.0.0.0" || host === "::") return lanIpv4Addresses();
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return [host];
  return lanIpv4Addresses();
}

export async function remoteAccessStatus(local = true): Promise<RemoteAccessStatus> {
  const saved = await readSavedEnv();
  // Absent means the default applies on the next start, not "cleared".
  const savedHost = saved.ARCHIVE_HOST ?? LOOPBACK_HOST;
  const savedPassword = saved.ARCHIVE_PASSWORD ?? null;
  // Asked now, not remembered at startup: the desktop window may have opened
  // (or closed) since, and the address shown has to name a page that answers.
  const pageServed = await servesThisApp(runningPorts.page);
  return {
    host: RUNNING.host,
    port: runningPorts.page,
    apiPort: runningPorts.api,
    pageServed,
    addresses: reachableAddresses(RUNNING.host, isExposed(RUNNING.host)),
    exposed: isExposed(RUNNING.host),
    hasPassword: Boolean(RUNNING.password),
    savedHost,
    savedHasPassword: Boolean(savedPassword),
    savedExposed: isExposed(savedHost),
    restartNeeded: savedHost !== RUNNING.host || Boolean(savedPassword) !== Boolean(RUNNING.password),
    // The log's path is where a failed restart says why — and a path under the
    // owner's home is this machine's to know. `local` is the *requester*, which
    // only the route can see, so the redaction lives here rather than at the
    // call site where a later caller could forget it.
    logFile: local ? dataFile("serve.log") : null,
  };
}

export interface RemoteAccessPatch {
  /** True listens on 0.0.0.0, false back to loopback; absent leaves it alone. */
  exposed?: boolean;
  /** A string sets the shared password, null clears it, absent leaves it alone. */
  password?: string | null;
}

/**
 * Saves the form. Nothing here takes effect until the server restarts, which
 * the returned status says in its own words rather than leaving the reader to
 * discover it by being refused.
 */
export async function setRemoteAccess(patch: RemoteAccessPatch): Promise<RemoteAccessStatus> {
  const out: Partial<Record<"ARCHIVE_HOST" | "ARCHIVE_PASSWORD", string | null>> = {};
  if (typeof patch.exposed === "boolean") out.ARCHIVE_HOST = patch.exposed ? "0.0.0.0" : LOOPBACK_HOST;
  if (patch.password !== undefined) out.ARCHIVE_PASSWORD = patch.password === "" ? null : patch.password;
  // `saveConfig` refuses to leave a network bind on record without a
  // password, including a bare password clear while the bind is exposed.
  await saveConfig(out);
  return remoteAccessStatus();
}
