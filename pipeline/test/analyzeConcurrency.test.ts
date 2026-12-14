import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configStatus, isWritableKey, saveConfig } from "../src/configStore.js";
import { env, reloadEnv } from "../src/env.js";

const originalHome = process.env.ARCHIVE_HOME;
const originalConcurrency = process.env.ANALYZE_CONCURRENCY;
let tempHome: string | null = null;

afterEach(async () => {
  if (originalConcurrency === undefined) delete process.env.ANALYZE_CONCURRENCY;
  else process.env.ANALYZE_CONCURRENCY = originalConcurrency;
  if (originalHome === undefined) delete process.env.ARCHIVE_HOME;
  else process.env.ARCHIVE_HOME = originalHome;
  reloadEnv();
  if (tempHome) await rm(tempHome, { recursive: true, force: true });
  tempHome = null;
});

describe("analysis concurrency setting", () => {
  it("saves a bounded whole number and applies it to the running environment", async () => {
    tempHome = await mkdtemp(join(tmpdir(), "analyze-concurrency-"));
    process.env.ARCHIVE_HOME = tempHome;
    delete process.env.ANALYZE_CONCURRENCY;
    reloadEnv();

    expect(isWritableKey("ANALYZE_CONCURRENCY")).toBe(true);
    const initial = configStatus().analyzeConcurrency;
    expect(Number.isInteger(initial)).toBe(true);
    expect(initial).toBeGreaterThanOrEqual(1);
    expect(initial).toBeLessThanOrEqual(16);

    const saved = await saveConfig({ ANALYZE_CONCURRENCY: "3" });
    expect(saved.analyzeConcurrency).toBe(3);
    expect(configStatus().analyzeConcurrency).toBe(3);
    expect(env.analyzeConcurrency).toBe(3);

    for (const bad of ["0", "17", "2.5", "abc", " "]) {
      await expect(saveConfig({ ANALYZE_CONCURRENCY: bad })).rejects.toThrow(/1 to 16/);
    }
    expect(configStatus().analyzeConcurrency).toBe(3);
  });
});
