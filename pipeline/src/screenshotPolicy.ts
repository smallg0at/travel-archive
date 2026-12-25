import { readFileSync, readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { configFile, dataDir, dataFile } from "./paths.js";
import { writeFileAtomic } from "./atomicWrite.js";
import type { ObservedApp, ScreenshotAppsStatus } from "@travel-archive/shared";

/**
 * The user-editable overlay on the shipped screenshot allowlist, and the live
 * admission snapshot every AI pass consults. The shipped baseline is read-only:
 * a release may add an app, while an exact package in `exclude` keeps it off.
 */

export const OVERLAY_FILE = () => dataFile("screenshot-apps.json");
const BASELINE_FILE = configFile("screenshot-apps.json");
const MAX_ENTRIES = 500;
const MAX_ENTRY_CHARS = 200;
export const OVERLAY_MALFORMED_WARNING =
  "Could not read your app rules, so the shipped list is in use. Fix data/screenshot-apps.json by hand, or replace it with a fresh list here.";

export class ScreenshotPolicyError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
    this.name = "ScreenshotPolicyError";
  }
}

interface OverlayFile {
  version?: unknown;
  include?: unknown;
  exclude?: unknown;
  [key: string]: unknown;
}

interface OverlayRead {
  status: "none" | "ok" | "malformed";
  include: string[];
  exclude: string[];
  raw: Record<string, unknown> | null;
  warning: string | null;
}

interface Snapshot {
  home: string;
  baseline: string[];
  include: string[];
  exclude: string[];
  status: OverlayRead["status"];
  warning: string | null;
}

let baselineCache: string[] | null = null;
let snapshot: Snapshot | null = null;
let snapshotGeneration = 0;
let writeQueue: Promise<unknown> = Promise.resolve();

function readBaseline(): string[] {
  if (baselineCache) return baselineCache;
  try {
    const parsed = JSON.parse(readFileSync(BASELINE_FILE, "utf-8")) as { include?: unknown };
    const entries = Array.isArray(parsed.include) ? parsed.include : [];
    baselineCache = entries
      .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
      .map((entry) => entry.trim().toLowerCase())
      .slice(0, MAX_ENTRIES);
  } catch (error) {
    console.error(`Screenshot baseline could not be read (${BASELINE_FILE}): ${(error as Error).message}`);
    baselineCache = [];
  }
  return baselineCache;
}

function stringArray(value: unknown): string[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_ENTRIES) return null;
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") return null;
    const trimmed = entry.trim();
    if (!trimmed || trimmed.length > MAX_ENTRY_CHARS) return null;
    out.push(trimmed);
  }
  return out;
}

function readOverlay(): OverlayRead {
  let text: string;
  try {
    text = readFileSync(OVERLAY_FILE(), "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { status: "none", include: [], exclude: [], raw: null, warning: null };
    }
    return { status: "malformed", include: [], exclude: [], raw: null, warning: OVERLAY_MALFORMED_WARNING };
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { status: "malformed", include: [], exclude: [], raw: null, warning: OVERLAY_MALFORMED_WARNING };
    }
    const object = parsed as OverlayFile;
    if (object.version !== 1) {
      return { status: "malformed", include: [], exclude: [], raw: null, warning: OVERLAY_MALFORMED_WARNING };
    }
    const include = stringArray(object.include);
    const exclude = stringArray(object.exclude);
    if (!include || !exclude) {
      return { status: "malformed", include: [], exclude: [], raw: null, warning: OVERLAY_MALFORMED_WARNING };
    }
    return { status: "ok", include, exclude, raw: object as Record<string, unknown>, warning: null };
  } catch {
    return { status: "malformed", include: [], exclude: [], raw: null, warning: OVERLAY_MALFORMED_WARNING };
  }
}

export function screenshotPolicyGeneration(): number {
  return snapshotGeneration;
}

function resetSnapshot(): Snapshot {
  snapshotGeneration++;
  const overlay = readOverlay();
  const next: Snapshot = {
    home: dataDir(),
    baseline: readBaseline(),
    include: overlay.include.map((entry) => entry.toLowerCase()),
    exclude: overlay.exclude.map((entry) => entry.toLowerCase()),
    status: overlay.status,
    warning: overlay.warning,
  };
  snapshot = next;
  return next;
}

function current(): Snapshot {
  const key = dataDir();
  if (!snapshot || snapshot.home !== key) return resetSnapshot();
  return snapshot;
}

/** Re-reads the overlay after a Settings call or before exposing its inventory. */
export function refreshScreenshotPolicy(): Snapshot {
  return resetSnapshot();
}

export function isScreenshotAppAllowed(sourceApp: string | null | undefined): boolean {
  if (!sourceApp) return false;
  const lower = sourceApp.toLowerCase();
  const snap = current();
  const baseline = snap.baseline.some((entry) => lower.includes(entry));
  const include = snap.include.some((entry) => lower.includes(entry));
  const exclude = snap.exclude.some((entry) => lower.includes(entry));
  return (baseline || include) && !exclude;
}

function enqueue<T>(work: () => Promise<T>): Promise<T> {
  const run = writeQueue.then(work, work);
  writeQueue = run.catch(() => undefined);
  return run;
}

async function writeOverlay(raw: Record<string, unknown>, include: string[], exclude: string[]): Promise<void> {
  const next = { ...raw, version: 1, include, exclude };
  await writeFileAtomic(OVERLAY_FILE(), `${JSON.stringify(next, null, 2)}\n`);
  resetSnapshot();
}

function baselineCount(): number {
  return readBaseline().length;
}

export function screenshotPolicySummary(): {
  source: "baseline" | "baseline-plus-overlay" | "overlay-malformed";
  baselineCount: number;
  includeCount: number;
  excludeCount: number;
} {
  const snap = refreshScreenshotPolicy();
  return {
    source: snap.status === "malformed" ? "overlay-malformed" : snap.status === "ok" ? "baseline-plus-overlay" : "baseline",
    baselineCount: baselineCount(),
    includeCount: snap.include.length,
    excludeCount: snap.exclude.length,
  };
}

export function screenshotOverlayFile(): string {
  return OVERLAY_FILE();
}

export interface ObservedScreenshot {
  package: string;
  count: number;
}

function collectShardText(text: string, apps: Map<string, { package: string; count: number }>, totals: { total: number; unlabelled: number }): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return;
  }
  const photos = (parsed as { photos?: Record<string, unknown> } | null)?.photos;
  if (!photos || typeof photos !== "object") return;
  for (const photo of Object.values(photos)) {
    const screenshot = (photo as { screenshot?: unknown } | null)?.screenshot;
    if (!screenshot || typeof screenshot !== "object") continue;
    totals.total++;
    const source = (screenshot as { sourceApp?: unknown }).sourceApp;
    if (typeof source !== "string" || !source.trim()) {
      totals.unlabelled++;
      continue;
    }
    const pkg = source.trim();
    const key = pkg.toLowerCase();
    const row = apps.get(key);
    if (row) row.count++;
    else apps.set(key, { package: pkg, count: 1 });
  }
}

/**
 * Aggregates screenshot records already in the mirror and every registered local
 * source. No filesystem media walk and no network call: an offline source's last
 * known shards still contribute.
 */
export async function observedScreenshotApps(): Promise<{
  apps: { package: string; count: number }[];
  totalScreenshots: number;
  unlabelledCount: number;
}> {
  const dirs: string[] = [join(dataDir(), "photos")];
  try {
    const registry = JSON.parse(readFileSync(dataFile("local", "sources.json"), "utf-8")) as {
      sources?: { sourceId?: unknown }[];
    };
    for (const source of registry.sources ?? []) {
      if (typeof source.sourceId === "string" && /^[a-z0-9-]+$/i.test(source.sourceId)) {
        dirs.push(join(dataDir(), "local", "sources", source.sourceId, "photos"));
      }
    }
  } catch {
    // No registry yet: only the OneDrive mirror contributes.
  }
  const apps = new Map<string, { package: string; count: number }>();
  const totals = { total: 0, unlabelled: 0 };
  const files: string[] = [];
  for (const dir of dirs) {
    try {
      for (const name of readdirSync(dir)) {
        if (name.endsWith(".json")) files.push(join(dir, name));
      }
    } catch {
      // A missing or offline local source contributes no records.
    }
  }
  const texts = await Promise.all(
    files.map(async (file) => {
      try {
        return await readFile(file, "utf-8");
      } catch {
        return null;
      }
    }),
  );
  for (const text of texts) if (text) collectShardText(text, apps, totals);
  return { apps: [...apps.values()], totalScreenshots: totals.total, unlabelledCount: totals.unlabelled };
}

function rowFor(app: { package: string; count: number }, snap: Snapshot): ObservedApp {
  const lower = app.package.toLowerCase();
  const baselineMatch = snap.baseline.some((entry) => lower.includes(entry));
  const includeMatch = snap.include.some((entry) => lower.includes(entry));
  const excludeMatch = snap.exclude.find((entry) => lower.includes(entry));
  const allowed = (baselineMatch || includeMatch) && !excludeMatch;
  const row: ObservedApp = {
    package: app.package,
    count: app.count,
    allowed,
    baseline: baselineMatch ? "shipped" : "not-shipped",
    overlay: excludeMatch ? "excluded" : includeMatch ? "included" : "none",
  };
  if (excludeMatch && excludeMatch.toLowerCase() !== lower) row.blockedBy = excludeMatch;
  return row;
}

export async function screenshotAppsStatus(): Promise<ScreenshotAppsStatus> {
  const snap = refreshScreenshotPolicy();
  const observed = await observedScreenshotApps();
  const apps = observed.apps.map((app) => rowFor(app, snap));
  apps.sort((a, b) => {
    if (a.allowed !== b.allowed) return a.allowed ? -1 : 1;
    if (a.count !== b.count) return b.count - a.count;
    return a.package.localeCompare(b.package);
  });
  return {
    baselineCount: baselineCount(),
    overlayFile: screenshotOverlayFile(),
    overlay: snap.status,
    warning: snap.warning,
    apps,
    unlabelledCount: observed.unlabelledCount,
    totalScreenshots: observed.totalScreenshots,
  };
}

const PACKAGE_RE = /^[a-z][a-z0-9_]*(?:\.[a-z0-9_]+)+$/i;

export async function setScreenshotApp(pkgRaw: string, allowed: boolean): Promise<ScreenshotAppsStatus> {
  const pkg = typeof pkgRaw === "string" ? pkgRaw.trim() : "";
  if (!pkg || pkg.length > MAX_ENTRY_CHARS || !PACKAGE_RE.test(pkg)) {
    throw new ScreenshotPolicyError("That is not an Android app package name.");
  }
  return enqueue(async () => {
    const snap = refreshScreenshotPolicy();
    if (snap.status === "malformed") {
      throw new ScreenshotPolicyError("Your app rules file is unreadable. Replace it before changing switches.", 400);
    }
    const observed = await observedScreenshotApps();
    const match = observed.apps.find((app) => app.package.toLowerCase() === pkg.toLowerCase());
    if (!match) {
      throw new ScreenshotPolicyError("No screenshot with that app package was found in the archive.", 404);
    }
    const lower = match.package.toLowerCase();
    const overlay = readOverlay();
    const raw = overlay.raw ?? {};
    const include = (overlay.include as string[]).filter((entry) => entry.toLowerCase() !== lower);
    const exclude = (overlay.exclude as string[]).filter((entry) => entry.toLowerCase() !== lower);
    if (!allowed) {
      exclude.push(match.package);
    } else if (!snap.baseline.some((entry) => lower.includes(entry))) {
      include.push(match.package);
    }
    await writeOverlay(raw, include, exclude);
    return screenshotAppsStatus();
  });
}

export async function resetScreenshotApps(): Promise<ScreenshotAppsStatus> {
  return enqueue(async () => {
    await writeFileAtomic(OVERLAY_FILE(), `${JSON.stringify({ version: 1, include: [], exclude: [] }, null, 2)}\n`);
    resetSnapshot();
    return screenshotAppsStatus();
  });
}
