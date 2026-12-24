import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isWritableKey, readSavedEnv, saveConfig } from "../src/configStore.js";
import { reloadEnv } from "../src/env.js";
import { resolveStartupAccess, setRemoteAccess } from "../src/remoteAccess.js";
import { settingsRoutes } from "../src/server/routes/settings.js";
import type { RouteContext } from "../src/server/routes/context.js";

const ORIGINAL_HOME = process.env.ARCHIVE_HOME;
const ORIGINAL_ENV = {
  ARCHIVE_HOST: process.env.ARCHIVE_HOST,
  ARCHIVE_PASSWORD: process.env.ARCHIVE_PASSWORD,
  ARCHIVE_ALLOW_OPEN: process.env.ARCHIVE_ALLOW_OPEN,
};

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

let home = "";

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "remote-access-test-"));
  process.env.ARCHIVE_HOME = home;
  delete process.env.ARCHIVE_HOST;
  delete process.env.ARCHIVE_PASSWORD;
  delete process.env.ARCHIVE_ALLOW_OPEN;
});

afterEach(async () => {
  restoreEnv("ARCHIVE_HOST", ORIGINAL_ENV.ARCHIVE_HOST);
  restoreEnv("ARCHIVE_PASSWORD", ORIGINAL_ENV.ARCHIVE_PASSWORD);
  restoreEnv("ARCHIVE_ALLOW_OPEN", ORIGINAL_ENV.ARCHIVE_ALLOW_OPEN);
  restoreEnv("ARCHIVE_HOME", ORIGINAL_HOME);
  // Undo anything `saveConfig` wrote into the shared env snapshot.
  reloadEnv();
  if (home) await rm(home, { recursive: true, force: true });
  home = "";
});

/** Re-imports the module with chosen startup variables, then restores them. */
async function loadRunning(overrides: {
  host?: string;
  password?: string;
  allowOpen?: string;
}): Promise<typeof import("../src/remoteAccess.js")> {
  vi.resetModules();
  const keys = ["ARCHIVE_HOST", "ARCHIVE_PASSWORD", "ARCHIVE_ALLOW_OPEN"] as const;
  const prior = keys.map((key) => [key, process.env[key]] as const);
  for (const key of keys) delete process.env[key];
  if (overrides.host !== undefined) process.env.ARCHIVE_HOST = overrides.host;
  if (overrides.password !== undefined) process.env.ARCHIVE_PASSWORD = overrides.password;
  if (overrides.allowOpen !== undefined) process.env.ARCHIVE_ALLOW_OPEN = overrides.allowOpen;
  try {
    return await import("../src/remoteAccess.js");
  } finally {
    for (const [key, value] of prior) restoreEnv(key, value);
  }
}

describe("remote access startup rule", () => {
  it("refuses a non-loopback bind with no password and falls back to loopback", () => {
    for (const host of ["0.0.0.0", "192.168.1.20", "::"]) {
      const resolved = resolveStartupAccess({ host, password: null, allowOpen: false });
      expect(resolved.host, host).toBe("127.0.0.1");
      expect(resolved.requestedHost, host).toBe(host);
      expect(resolved.refusedOpen, host).toBe(true);
      expect(resolved.password, host).toBeNull();
    }
  });

  it("allows a non-loopback bind when a password is set", () => {
    const resolved = resolveStartupAccess({ host: "0.0.0.0", password: "hunter2", allowOpen: false });
    expect(resolved).toMatchObject({ host: "0.0.0.0", refusedOpen: false, password: "hunter2" });
  });

  it("allows an open bind only with the explicit ARCHIVE_ALLOW_OPEN opt-out", () => {
    const resolved = resolveStartupAccess({ host: "0.0.0.0", password: null, allowOpen: true });
    expect(resolved).toMatchObject({ host: "0.0.0.0", refusedOpen: false, password: null });
  });

  it("never exposes ARCHIVE_ALLOW_OPEN as a Settings key", () => {
    expect(isWritableKey("ARCHIVE_ALLOW_OPEN")).toBe(false);
  });

  it("leaves every loopback host alone, with or without a password", () => {
    for (const host of ["127.0.0.1", "localhost", "::1"]) {
      expect(resolveStartupAccess({ host, password: null, allowOpen: false })).toMatchObject({
        host,
        refusedOpen: false,
        password: null,
      });
    }
  });

  it("wires the rule into the running module", async () => {
    const refused = await loadRunning({ host: "0.0.0.0" });
    expect(refused.runningHost).toBe("127.0.0.1");
    expect(refused.runningExposed).toBe(false);
    expect(refused.runningRefusedOpen).toBe(true);
    expect(refused.runningRequestedHost).toBe("0.0.0.0");
    expect(refused.runningPassword).toBeNull();

    const open = await loadRunning({ host: "0.0.0.0", allowOpen: "1" });
    expect(open.runningHost).toBe("0.0.0.0");
    expect(open.runningExposed).toBe(true);
    expect(open.runningRefusedOpen).toBe(false);
    expect(open.runningPassword).toBeNull();

    const notOne = await loadRunning({ host: "0.0.0.0", allowOpen: "true" });
    expect(notOne.runningHost).toBe("127.0.0.1");
    expect(notOne.runningRefusedOpen).toBe(true);

    const gated = await loadRunning({ host: "0.0.0.0", password: "hunter2" });
    expect(gated.runningHost).toBe("0.0.0.0");
    expect(gated.runningExposed).toBe(true);
    expect(gated.runningRefusedOpen).toBe(false);
    expect(gated.runningPassword).toBe("hunter2");

    const local = await loadRunning({});
    expect(local.runningHost).toBe("127.0.0.1");
    expect(local.runningExposed).toBe(false);
    expect(local.runningRefusedOpen).toBe(false);
  });
});

describe("remote access save guard", () => {
  it("refuses saving exposed=true without any password", async () => {
    await expect(setRemoteAccess({ exposed: true })).rejects.toThrow(
      "Set and save a shared password before allowing network reading.",
    );
    const saved = await readSavedEnv();
    expect(saved.ARCHIVE_HOST).toBeUndefined();
    expect(saved.ARCHIVE_PASSWORD).toBeUndefined();
  });

  it("accepts exposed=true when the password is set in the same request", async () => {
    const status = await setRemoteAccess({ exposed: true, password: "hunter2" });
    expect(status.savedHost).toBe("0.0.0.0");
    expect(status.savedExposed).toBe(true);
    expect(status.savedHasPassword).toBe(true);
    // The password travels one way only.
    expect(JSON.stringify(status)).not.toContain("hunter2");
  });

  it("accepts exposed=true after a password is already saved", async () => {
    await setRemoteAccess({ password: "hunter2" });
    const status = await setRemoteAccess({ exposed: true });
    expect(status.savedHost).toBe("0.0.0.0");
    expect(status.savedExposed).toBe(true);
    expect(status.savedHasPassword).toBe(true);
  });

  it("refuses clearing the password while network reading is still allowed", async () => {
    await setRemoteAccess({ exposed: true, password: "hunter2" });
    await expect(setRemoteAccess({ password: null })).rejects.toThrow(
      "Turn off network reading before clearing the shared password.",
    );
    let saved = await readSavedEnv();
    expect(saved.ARCHIVE_HOST).toBe("0.0.0.0");
    expect(saved.ARCHIVE_PASSWORD).toBe("hunter2");

    // Turning network reading off in the same request is allowed.
    await setRemoteAccess({ password: null, exposed: false });
    saved = await readSavedEnv();
    expect(saved.ARCHIVE_HOST).toBe("127.0.0.1");
    expect(saved.ARCHIVE_PASSWORD).toBeUndefined();
  });

  it("refuses the generic /config write path as well", async () => {
    await expect(saveConfig({ ARCHIVE_HOST: "0.0.0.0" })).rejects.toThrow(
      "Set and save a shared password before allowing network reading.",
    );
    expect((await readSavedEnv()).ARCHIVE_HOST).toBeUndefined();
  });

  it("leaves loopback saves unchanged", async () => {
    const status = await setRemoteAccess({ exposed: false });
    expect(status.savedHost).toBe("127.0.0.1");
    expect(status.savedExposed).toBe(false);
    expect(status.savedHasPassword).toBe(false);
    expect(status.host).toBe("127.0.0.1");
    expect(status.exposed).toBe(false);
  });

  it("answers POST /settings/remote with a 400 inline error", async () => {
    const routes = settingsRoutes({} as RouteContext);
    const found = routes.find(([pattern, method]) => method === "POST" && pattern.test("/settings/remote"));
    expect(found).toBeTruthy();
    const [pattern, , handler] = found!;
    const payload = Buffer.from(JSON.stringify({ exposed: true }));
    const req = {
      socket: { remoteAddress: "127.0.0.1" },
      url: "/settings/remote",
      method: "POST",
      headers: { "content-type": "application/json" },
      async *[Symbol.asyncIterator]() {
        yield payload;
      },
    } as unknown as IncomingMessage;
    let code = 0;
    let body = "";
    const res = {
      setHeader: () => undefined,
      writeHead: (status: number) => {
        code = status;
      },
      end: (chunk?: unknown) => {
        body = typeof chunk === "string" ? chunk : String(chunk ?? "");
      },
    } as unknown as ServerResponse;
    await handler(req, res, pattern.exec("/settings/remote")?.slice(1) ?? [], {} as RouteContext);
    expect(code).toBe(400);
    expect(JSON.parse(body)).toEqual({
      error: "Set and save a shared password before allowing network reading.",
    });
    expect((await readSavedEnv()).ARCHIVE_HOST).toBeUndefined();
  });
});
