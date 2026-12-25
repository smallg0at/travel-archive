import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, readFile, rm, writeFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { PhotoRecord, PrivacyRemoteStatus } from "@travel-archive/shared";
import { textKey } from "@travel-archive/shared";
import { makeAccess } from "../src/access.js";
import type { Route, Handler } from "../src/server/http.js";
import type { RouteContext } from "../src/server/routes/context.js";
import { privacyRoutes } from "../src/server/routes/privacy.js";
import { renderRoutes } from "../src/server/routes/render.js";
import { archiveRoutes } from "../src/server/routes/archive.js";
import { syncRoutes } from "../src/server/routes/sync.js";
import { mayBeAnalyzed } from "../src/screenshots.js";
import { detectSensitive } from "../src/sensitive.js";
import { photoForRemoteReader, privacyPolicySnapshot, saveRemotePrivacy } from "../src/privacyPolicy.js";
import { redactShardForGuest } from "../src/server/shardView.js";
import { resetRemoteArchiveCache } from "../src/remoteArchiveView.js";
import { refreshScreenshotPolicy, ScreenshotPolicyError } from "../src/screenshotPolicy.js";

/**
 * Privacy stores, local-only routes, live allowlist gating, and remote reader
 * enforcement. Each test owns a throwaway ARCHIVE_HOME so no real config,
 * terms, mirror shards or policy is touched.
 */

const previousHome = process.env.ARCHIVE_HOME;
let home = "";

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "privacy-settings-"));
  process.env.ARCHIVE_HOME = home;
  resetRemoteArchiveCache();
});

afterEach(async () => {
  if (previousHome === undefined) delete process.env.ARCHIVE_HOME;
  else process.env.ARCHIVE_HOME = previousHome;
  resetRemoteArchiveCache();
  await rm(home, { recursive: true, force: true });
});

const access = makeAccess({ password: "hunter2", exposed: true });
const ctx = {
  access,
  exposed: true,
  thumbLimiter: { take: () => true },
  restartHost: { restart: () => undefined },
  archiveAlreadyExists: async () => true,
  checkBatchesAfter: () => undefined,
} as unknown as RouteContext;

const LOCAL = "127.0.0.1";
const REMOTE = "192.168.1.40";

function req(address: string, url: string, method: string, body?: unknown): IncomingMessage {
  const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
  return {
    socket: { remoteAddress: address },
    url,
    method,
    headers: payload ? { "content-type": "application/json", "content-length": String(payload.length) } : {},
    async *[Symbol.asyncIterator]() {
      if (payload) yield payload;
    },
  } as unknown as IncomingMessage;
}

interface Result {
  status: number;
  body: string;
  json: () => any;
  headers: Record<string, string>;
}

function response(): { response: ServerResponse; result: () => Result } {
  let code = 0;
  let payload = "";
  const headers: Record<string, string> = {};
  const res = {
    headersSent: false,
    setHeader: (name: string, value: unknown) => {
      headers[name.toLowerCase()] = String(value);
    },
    writeHead: (status: number, extra?: Record<string, unknown>) => {
      code = status;
      if (extra) for (const [k, v] of Object.entries(extra)) headers[k.toLowerCase()] = String(v);
    },
    end: (chunk?: unknown) => {
      res.headersSent = true;
      payload = typeof chunk === "string" ? chunk : chunk instanceof Buffer ? chunk.toString("utf8") : String(chunk ?? "");
    },
  } as unknown as ServerResponse;
  return {
    response: res,
    result: () => ({ status: code, body: payload, json: () => JSON.parse(payload), headers }),
  };
}

async function invoke(
  routes: Route[],
  method: string,
  path: string,
  who: string,
  body?: unknown,
  context: RouteContext = ctx,
): Promise<Result> {
  const found = routes.find(([pattern, verb]) => verb === method && pattern.test(path));
  if (!found) throw new Error(`no route ${method} ${path}`);
  const [pattern, , handler] = found;
  const target = req(who, path, method, body);
  const r = response();
  const groups = pattern.exec(path)?.slice(1) ?? [];
  await (handler as Handler)(target, r.response, groups, context);
  return r.result();
}

function shard(photos: Record<string, PhotoRecord>): string {
  return JSON.stringify({ month: "2026-11", photos });
}

function photo(id: string, over: Partial<PhotoRecord> = {}): PhotoRecord {
  return {
    id,
    fileName: `IMG_${id}.jpg`,
    oneDrivePath: `/Photos/2026/${id}.jpg`,
    month: "2026-11",
    takenAt: "2026-11-01T10:00:00.000Z",
    dateSource: "exif",
    timeSuspect: false,
    width: 100,
    height: 100,
    bytes: 100,
    gps: null,
    place: null,
    gpsSuspect: false,
    duplicateGroupId: null,
    duplicateKind: null,
    isDuplicateRepresentative: false,
    analyzedAt: null,
    contentType: null,
    caption: null,
    tags: [],
    extractedText: null,
    notable: false,
    quality: null,
    visibility: null,
    screenshot: null,
    sensitive: null,
    inheritedFrom: null,
    ...over,
  } as PhotoRecord;
}

const screenshot = (sourceApp: string | null, analyzable = false): PhotoRecord["screenshot"] => ({
  sourceApp,
  analyzable,
});

async function writeMirrorShard(month: string, photos: Record<string, PhotoRecord>): Promise<void> {
  const dir = join(home, "data", "photos");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `${month}.json`), JSON.stringify({ month, photos }));
}

describe("screenshot allowlist overlay and live gate", () => {
  it("combines baseline, include and exclude, then live-gates mayBeAnalyzed without a scan", async () => {
    await writeMirrorShard("2026-11", {
      "A!1": photo("A!1", { screenshot: screenshot("com.google.android.apps.maps", true) }),
      "A!2": photo("A!2", { screenshot: screenshot("com.tencent.mm", false) }),
    });
    const maps = photo("A!1", { screenshot: screenshot("com.google.android.apps.maps", true) });
    const tencent = photo("A!2", { screenshot: screenshot("com.tencent.mm", false) });
    expect(mayBeAnalyzed(maps)).toBe(true);
    expect(mayBeAnalyzed(tencent)).toBe(false);

    const routes = privacyRoutes(ctx);
    const status = await invoke(routes, "GET", "/settings/privacy/apps", LOCAL);
    expect(status.status).toBe(200);
    const body = status.json();
    expect(body.overlay).toBe("none");
    expect(body.apps).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ package: "com.google.android.apps.maps", allowed: true, baseline: "shipped" }),
        expect.objectContaining({ package: "com.tencent.mm", allowed: false, baseline: "not-shipped", overlay: "none" }),
      ]),
    );

    const turnedOn = await invoke(routes, "POST", "/settings/privacy/apps", LOCAL, {
      package: "com.tencent.mm",
      allowed: true,
    });
    expect(turnedOn.status).toBe(200);
    expect(turnedOn.json().apps.find((a: any) => a.package === "com.tencent.mm")).toMatchObject({
      allowed: true,
      overlay: "included",
    });
    expect(mayBeAnalyzed(tencent)).toBe(true);

    const turnedOff = await invoke(routes, "POST", "/settings/privacy/apps", LOCAL, {
      package: "com.google.android.apps.maps",
      allowed: false,
    });
    expect(turnedOff.status).toBe(200);
    expect(mayBeAnalyzed(maps)).toBe(false);
    const overlay = JSON.parse(await readFile(join(home, "data", "screenshot-apps.json"), "utf-8"));
    expect(overlay.include).toContain("com.tencent.mm");
    expect(overlay.exclude).toContain("com.google.android.apps.maps");
    expect(overlay.version).toBe(1);

    const unknown = await invoke(routes, "POST", "/settings/privacy/apps", LOCAL, {
      package: "com.example.unobserved",
      allowed: true,
    });
    expect(unknown.status).toBe(404);
  });

  it("fails back to the baseline on a malformed overlay and only resets after the explicit route", async () => {
    await writeMirrorShard("2026-11", {
      "A!1": photo("A!1", { screenshot: screenshot("com.google.android.apps.maps", true) }),
    });
    await mkdir(join(home, "data"), { recursive: true });
    await writeFile(join(home, "data", "screenshot-apps.json"), "{not json");
    const routes = privacyRoutes(ctx);
    const read = await invoke(routes, "GET", "/settings/privacy/apps", LOCAL);
    expect(read.status).toBe(200);
    expect(read.json()).toMatchObject({ overlay: "malformed" });
    expect(read.json().warning).toContain("Could not read your app rules");
    expect(read.json().apps[0]).toMatchObject({ package: "com.google.android.apps.maps", allowed: true });

    const refused = await invoke(routes, "POST", "/settings/privacy/apps", LOCAL, {
      package: "com.google.android.apps.maps",
      allowed: false,
    });
    expect(refused.status).toBe(400);
    expect(await readFile(join(home, "data", "screenshot-apps.json"), "utf-8")).toBe("{not json");

    const reset = await invoke(routes, "POST", "/settings/privacy/apps/reset", LOCAL, {});
    expect(reset.status).toBe(200);
    expect(reset.json().overlay).toBe("ok");
    expect(JSON.parse(await readFile(join(home, "data", "screenshot-apps.json"), "utf-8"))).toEqual({
      version: 1,
      include: [],
      exclude: [],
    });
  });

  it("preserves unknown overlay fields and no app means never analyzable", async () => {
    await writeMirrorShard("2026-11", {
      "A!1": photo("A!1", { screenshot: screenshot("com.tencent.mm", false) }),
    });
    await mkdir(join(home, "data"), { recursive: true });
    await writeFile(
      join(home, "data", "screenshot-apps.json"),
      JSON.stringify({ version: 1, include: [], exclude: [], note: "hand note" }),
    );
    refreshScreenshotPolicy();
    const routes = privacyRoutes(ctx);
    const result = await invoke(routes, "POST", "/settings/privacy/apps", LOCAL, {
      package: "com.tencent.mm",
      allowed: true,
    });
    expect(result.status).toBe(200);
    const saved = JSON.parse(await readFile(join(home, "data", "screenshot-apps.json"), "utf-8"));
    expect(saved.note).toBe("hand note");
    expect(saved.include).toContain("com.tencent.mm");
    expect(await invoke(routes, "POST", "/settings/privacy/apps", LOCAL, { package: "bad name", allowed: true })).toMatchObject({ status: 400 });
    expect(() => mayBeAnalyzed(photo("x", { screenshot: screenshot(null, true) }))).not.toThrow();
    expect(mayBeAnalyzed(photo("x", { screenshot: screenshot(null, true) }))).toBe(false);
  });
});

describe("redaction terms store and API", () => {
  it("masks terms, never returns raw values, preserves comments and removes by stable opaque id", async () => {
    const original = { _comment: ["keep me", "example"], terms: ["Yuchen Liu", "", "ab"] };
    await writeFile(join(home, "redaction-terms.json"), JSON.stringify(original, null, 2));
    const routes = privacyRoutes(ctx);
    const first = await invoke(routes, "GET", "/settings/privacy", LOCAL);
    expect(first.status).toBe(200);
    expect(first.body).not.toContain("Yuchen Liu");
    const terms = first.json().terms;
    expect(terms.status).toBe("ok");
    expect(terms.count).toBe(6);
    expect(terms.terms).toHaveLength(6);
    expect(terms.terms.slice(1).map((row: any) => row.kind)).toEqual(["preset", "preset", "preset", "preset", "preset"]);
    expect(terms.presets).toHaveLength(5);
    expect(terms.presets.every((preset: any) => preset.active)).toBe(true);
    expect(terms.terms[0].hint).not.toBe("Yuchen Liu");
    expect(terms.terms[0].hint.startsWith("Yu")).toBe(true);
    expect(terms.terms[0].length).toBe(10);
    const id = terms.terms[0].id;
    expect(id).toBeTruthy();

    const second = await invoke(routes, "GET", "/settings/privacy", LOCAL);
    expect(second.json().terms.terms[0].id).toBe(id);

    const added = await invoke(routes, "POST", "/settings/privacy/terms", LOCAL, { add: "  Another Name  " });
    expect(added.status).toBe(200);
    expect(added.body).not.toContain("Another Name");
    expect(added.json().count).toBe(7);
    const duplicate = await invoke(routes, "POST", "/settings/privacy/terms", LOCAL, { add: "another name" });
    expect(duplicate.status).toBe(400);
    const tooShort = await invoke(routes, "POST", "/settings/privacy/terms", LOCAL, { add: " ab " });
    expect(tooShort.status).toBe(400);
    expect(tooShort.json().error).toContain("3 characters");

    const saved = JSON.parse(await readFile(join(home, "redaction-terms.json"), "utf-8"));
    expect(saved._comment).toEqual(["keep me", "example"]);
    expect(saved.terms).toContain("Another Name");

    const removed = await invoke(routes, "POST", "/settings/privacy/terms", LOCAL, { remove: id });
    expect(removed.status).toBe(200);
    expect(removed.json().count).toBe(6);
    expect(removed.body).not.toContain("Yuchen Liu");
    const badRemove = await invoke(routes, "POST", "/settings/privacy/terms", LOCAL, { remove: id });
    expect(badRemove.status).toBe(400);
  });

  it("keeps a malformed terms file intact until an explicit valid replace", async () => {
    await writeFile(join(home, "redaction-terms.json"), "{oops");
    const routes = privacyRoutes(ctx);
    const read = await invoke(routes, "GET", "/settings/privacy", LOCAL);
    expect(read.status).toBe(200);
    expect(read.json().terms.status).toBe("malformed");
    expect(read.json().terms.warning).toContain("could not be read");
    expect(await readFile(join(home, "redaction-terms.json"), "utf-8")).toBe("{oops");
    expect((await invoke(routes, "POST", "/settings/privacy/terms", LOCAL, { add: "Valid Name" })).status).toBe(400);
    expect((await invoke(routes, "PUT", "/settings/privacy/terms/replace", LOCAL, { terms: ["A"] })).status).toBe(400);
    expect(await readFile(join(home, "redaction-terms.json"), "utf-8")).toBe("{oops");
    const replaced = await invoke(routes, "PUT", "/settings/privacy/terms/replace", LOCAL, { terms: ["Valid Name"] });
    expect(replaced.status).toBe(200);
    expect(replaced.json()).toMatchObject({ status: "ok", count: 6 });
    expect(replaced.body).not.toContain("Valid Name");

  });

  it("starts with shipped presets active without creating session files on read", async () => {
    const routes = privacyRoutes(ctx);
    const read = await invoke(routes, "GET", "/settings/privacy", LOCAL);
    expect(read.status).toBe(200);
    const terms = read.json().terms;
    expect(terms).toMatchObject({ status: "missing", count: 5 });
    expect(terms.terms.map((row: any) => row.kind)).toEqual(["preset", "preset", "preset", "preset", "preset"]);
    expect(terms.terms.map((row: any) => row.preset)).toEqual(["passport", "bank_card", "national_id", "iban", "booking_reference"]);
    expect(terms.terms.map((row: any) => row.id)).toEqual([
      "preset:passport",
      "preset:bank_card",
      "preset:national_id",
      "preset:iban",
      "preset:booking_reference",
    ]);
    const names = await readdir(home, { recursive: true });
    expect(names.filter((name) => /redaction-terms|privacy-terms-id/.test(String(name)))).toEqual([]);
  });

  it("turns presets off and back on, both by id and by removing their masked row", async () => {
    const routes = privacyRoutes(ctx);
    const off = await invoke(routes, "POST", "/settings/privacy/terms", LOCAL, { preset: "passport", enabled: false });
    expect(off.status).toBe(200);
    expect(off.json().count).toBe(4);
    expect(off.json().presets.find((preset: any) => preset.id === "passport")).toMatchObject({ active: false });
    const saved = JSON.parse(await readFile(join(home, "redaction-terms.json"), "utf-8"));
    expect(saved).toMatchObject({ terms: [], patterns: [], disabledPresets: ["passport"] });
    expect((await invoke(routes, "POST", "/settings/privacy/terms", LOCAL, { remove: "preset:passport" })).status).toBe(400);
    const back = await invoke(routes, "POST", "/settings/privacy/terms", LOCAL, { preset: "passport", enabled: true });
    expect(back.status).toBe(200);
    expect(back.json().count).toBe(5);
    expect(back.json().presets.every((preset: any) => preset.active)).toBe(true);
    const row = back.json().terms.find((term: any) => term.preset === "passport");
    expect(row).toMatchObject({ id: "preset:passport", kind: "preset" });
    const removed = await invoke(routes, "POST", "/settings/privacy/terms", LOCAL, { remove: row.id });
    expect(removed.status).toBe(200);
    expect(removed.json().count).toBe(4);
    expect((await invoke(routes, "POST", "/settings/privacy/terms", LOCAL, { preset: "passport", enabled: "no" })).status).toBe(400);
    expect((await invoke(routes, "POST", "/settings/privacy/terms", LOCAL, { preset: "unknown", enabled: false })).status).toBe(400);
  });

  it("stores regex rules with masked output, validates syntax, and replaces all rule kinds atomically", async () => {
    const routes = privacyRoutes(ctx);
    const expression = "(?:alice|bob)\\s+example";
    const added = await invoke(routes, "POST", "/settings/privacy/terms", LOCAL, { add: expression, kind: "regex" });
    expect(added.status).toBe(200);
    expect(added.body).not.toContain(expression);
    expect(added.body).not.toContain("alice");
    const regexRow = added.json().terms.find((row: any) => row.kind === "regex");
    expect(regexRow).toMatchObject({ kind: "regex", length: expression.length });
    expect(regexRow.hint.startsWith("\u2022")).toBe(true);
    expect(regexRow.hint.replace(/\u2022/g, "")).toBe("");
    expect(regexRow.id).toBeTruthy();
    expect(added.json().count).toBe(6);
    const stored = JSON.parse(await readFile(join(home, "redaction-terms.json"), "utf-8"));
    expect(stored.patterns).toEqual([expression]);

    const duplicate = await invoke(routes, "POST", "/settings/privacy/terms", LOCAL, { add: expression, kind: "regex" });
    expect(duplicate.status).toBe(400);
    const invalid = await invoke(routes, "POST", "/settings/privacy/terms", LOCAL, { add: "[unclosed", kind: "regex" });
    expect(invalid.status).toBe(400);
    expect(invalid.json().error).toContain("not valid");
    expect((await invoke(routes, "POST", "/settings/privacy/terms", LOCAL, { add: "", kind: "regex" })).status).toBe(400);
    expect((await invoke(routes, "POST", "/settings/privacy/terms", LOCAL, { add: "a".repeat(257), kind: "regex" })).status).toBe(400);
    expect((await invoke(routes, "POST", "/settings/privacy/terms", LOCAL, { add: "Valid Name", kind: "other" })).status).toBe(400);
    expect(JSON.parse(await readFile(join(home, "redaction-terms.json"), "utf-8")).patterns).toEqual([expression]);

    const mixed = await invoke(routes, "PUT", "/settings/privacy/terms/replace", LOCAL, {
      terms: ["Alice Example"],
      patterns: ["alice\\s+example"],
      disabledPresets: ["passport"],
    });
    expect(mixed.status).toBe(200);
    expect(mixed.body).not.toContain("Alice Example");
    expect(mixed.body).not.toContain("alice\\s+example");
    expect(mixed.json().count).toBe(6);
    expect(mixed.json().terms.map((row: any) => row.kind)).toEqual(["literal", "regex", "preset", "preset", "preset", "preset"]);
    expect(mixed.json().presets.map((preset: any) => preset.active)).toEqual([false, true, true, true, true]);
    const storedMixed = JSON.parse(await readFile(join(home, "redaction-terms.json"), "utf-8"));
    expect(storedMixed).toEqual({
      terms: ["Alice Example"],
      patterns: ["alice\\s+example"],
      disabledPresets: ["passport"],
    });

    expect((await invoke(routes, "PUT", "/settings/privacy/terms/replace", LOCAL, { terms: [], patterns: ["("] })).status).toBe(400);
    expect((await invoke(routes, "PUT", "/settings/privacy/terms/replace", LOCAL, { terms: [], disabledPresets: ["nope"] })).status).toBe(400);
    expect((await invoke(routes, "PUT", "/settings/privacy/terms/replace", LOCAL, { terms: [], patterns: "x" })).status).toBe(400);
    expect(JSON.parse(await readFile(join(home, "redaction-terms.json"), "utf-8"))).toEqual(storedMixed);

    const removedOld = await invoke(routes, "POST", "/settings/privacy/terms", LOCAL, { remove: regexRow.id });
    expect(removedOld.status).toBe(400);
    const currentRegex = mixed.json().terms.find((row: any) => row.kind === "regex");
    const removed = await invoke(routes, "POST", "/settings/privacy/terms", LOCAL, { remove: currentRegex.id });
    expect(removed.status).toBe(200);
    expect(removed.json().terms.some((row: any) => row.kind === "regex")).toBe(false);
  });

  it("matches case-insensitive regex and literal rules, and respects disabled presets", async () => {
    const passportText = "Passport AB1234567";
    expect(detectSensitive(passportText, [])?.kinds).toContain("passport_or_id");
    const rules = { terms: ["Alice Example"], patterns: ["alice\\s+example"], disabledPresets: ["passport" as const] };
    expect(detectSensitive(passportText, rules)?.kinds ?? []).not.toContain("passport_or_id");
    const matched = detectSensitive("Met ALICE EXAMPLE and alice   example.", rules);
    expect(matched?.kinds).toContain("personal_term");
    expect(matched?.samples.length).toBeGreaterThanOrEqual(1);
    expect(matched?.samples.join(" ")).not.toContain("ALICE EXAMPLE");
    expect(detectSensitive("Just a quiet street.", rules)).toBeNull();
  });
});

describe("remote privacy policy and view enforcement", () => {

  it("defaults preserve current visibility, validates types, hides and strips per policy, fails closed on corrupt file", async () => {
    const routes = privacyRoutes(ctx);
    const initial = await invoke(routes, "GET", "/settings/privacy", LOCAL);
    expect(initial.json().remote).toMatchObject({
      policy: { showWithheldScreenshots: true, stripDerivedText: true },
      defaults: { showWithheldScreenshots: true, stripDerivedText: true },
      revision: 0,
    });
    expect((await invoke(routes, "PUT", "/settings/privacy/remote", LOCAL, {})).status).toBe(400);
    expect((await invoke(routes, "PUT", "/settings/privacy/remote", LOCAL, { showWithheldScreenshots: "false" })).status).toBe(400);

    const hidden = await invoke(routes, "PUT", "/settings/privacy/remote", LOCAL, { showWithheldScreenshots: false });
    expect(hidden.status).toBe(200);
    const remote = hidden.json() as PrivacyRemoteStatus;
    expect(remote.policy.showWithheldScreenshots).toBe(false);
    expect(remote.revision).toBe(1);

    const withheld = photo("A!1", {
      screenshot: screenshot("com.google.android.apps.maps", true),
      extractedText: "OCR line",
      sensitive: { kinds: ["card_number"], samples: ["4111 **** 1111"], flaggedAt: "2026-11-01T00:00:00Z", dismissed: false },
    });
    // maps is allowed, so make it withheld via sensitive flag instead
    const flagged = photo("A!2", {
      sensitive: { kinds: ["phone"], samples: ["+44 ****"], flaggedAt: "2026-11-01T00:00:00Z", dismissed: false },
    });
    const visible = photo("A!3");
    const removed = redactShardForGuest(shard({ "A!2": flagged, "A!3": visible }), remote.policy);
    expect(JSON.parse(removed).photos["A!2"]).toBeUndefined();
    expect(JSON.parse(removed).photos["A!3"]).toBeDefined();
    const local = redactShardForGuest(shard({ "A!2": flagged }), { showWithheldScreenshots: true, stripDerivedText: true });
    expect(JSON.parse(local).photos["A!2"].extractedText).toBeUndefined();
    expect(JSON.parse(local).photos["A!2"].sensitive.samples).toEqual([]);
    const showNoStrip = redactShardForGuest(shard({ "A!2": flagged }), { showWithheldScreenshots: true, stripDerivedText: false });
    expect(JSON.parse(showNoStrip).photos["A!2"]).toEqual(flagged);
    expect(photoForRemoteReader(flagged, { showWithheldScreenshots: false, stripDerivedText: true })).toBeNull();
    const camera = photo("A!3");
    expect(photoForRemoteReader(camera, { showWithheldScreenshots: true, stripDerivedText: true })).toBe(camera);

    await mkdir(join(home, "data"), { recursive: true });
    await writeFile(join(home, "data", "privacy.json"), "{broken");
    const corrupt = await invoke(routes, "GET", "/settings/privacy", LOCAL);
    expect(corrupt.json().remote.policy).toEqual({ showWithheldScreenshots: false, stripDerivedText: true });
    expect(corrupt.json().remote.warning).toContain("could not be read");
    expect(await readFile(join(home, "data", "privacy.json"), "utf-8")).toBe("{broken");
    const repaired = await invoke(routes, "PUT", "/settings/privacy/remote", LOCAL, { stripDerivedText: false });
    expect(repaired.status).toBe(200);
    const saved = JSON.parse(await readFile(join(home, "data", "privacy.json"), "utf-8"));
    expect(saved).toMatchObject({ version: 1, showWithheldScreenshots: false, stripDerivedText: false });
  });

  it("filters remote search and translation artifacts using the live withheld set, while owner reads stay raw", async () => {
    const hidden = photo("A!1", {
      screenshot: screenshot("com.google.android.apps.maps", true),
      caption: "Private caption",
      extractedText: "Private transcript",
      sensitive: { kinds: ["card_number"], samples: ["4111 ****"], flaggedAt: "2026-11-01T00:00:00Z", dismissed: false },
    });
    const visible = photo("A!2", { caption: "Public caption" });
    await writeMirrorShard("2026-11", { "A!1": hidden, "A!2": visible });
    await mkdir(join(home, "data"), { recursive: true });
    const search = {
      schemaVersion: 2,
      builtAt: "2026-11-01T00:00:00Z",
      idPrefix: "A!",
      photos: [["1", "2026-11-01", "private caption", ""], ["2", "2026-11-02", "public caption", ""]],
      days: [],
      trips: [],
    };
    const terms = { lang: "zh-Hans", sourceLang: "en", generatedAt: "2026-11-01T00:00:00Z", entries: { [textKey("Private caption")]: { t: "私密说明", via: "mt" }, [textKey("Public caption")]: { t: "公开说明", via: "mt" } } };
    await writeFile(join(home, "data", "search.json"), JSON.stringify(search));
    await mkdir(join(home, "data", "i18n", "zh-Hans", "photos"), { recursive: true });
    await writeFile(join(home, "data", "i18n", "zh-Hans", "photos", "2026-11.json"), JSON.stringify(terms));
    resetRemoteArchiveCache();
    const routes = archiveRoutes(ctx);
    const remoteSearch = await invoke(routes, "GET", "/archive/search", REMOTE);
    expect(remoteSearch.status).toBe(200);
    expect(remoteSearch.json().photos.map((row: unknown[]) => row[0])).toEqual(["2"]);
    const localSearch = await invoke(routes, "GET", "/archive/search", LOCAL);
    expect(localSearch.json().photos).toHaveLength(2);
    const remoteTerms = await invoke(routes, "GET", "/archive/i18n/zh-Hans/shard/2026-11", REMOTE);
    expect(remoteTerms.status).toBe(200);
    expect(Object.keys(remoteTerms.json().entries)).toEqual([textKey("Public caption")]);
    const localTerms = await invoke(routes, "GET", "/archive/i18n/zh-Hans/shard/2026-11", LOCAL);
    expect(Object.keys(localTerms.json().entries)).toHaveLength(2);
  });

  it("removes hidden photo ids and counts from remote index and home when hiding is on", async () => {
    const hidden = photo("A!1", {
      screenshot: screenshot("com.google.android.apps.maps", true),
      month: "2026-11",
      analyzedAt: "2026-11-01T00:00:00Z",
      sensitive: { kinds: ["card_number"], samples: ["4111 ****"], flaggedAt: "2026-11-01T00:00:00Z", dismissed: false },
    });
    const visible = photo("A!2", { month: "2026-11", analyzedAt: "2026-11-02T00:00:00Z" });
    await writeMirrorShard("2026-11", { "A!1": hidden, "A!2": visible });
    await mkdir(join(home, "data"), { recursive: true });
    const index = {
      schemaVersion: 14,
      generatedAt: "2026-11-01T00:00:00Z",
      months: [{ month: "2026-11", label: "November 2026", photoCount: 2, representativeCount: 2, analyzedCount: 2, coverPhotoId: "A!1" }],
      sections: [{ id: "s", kind: "month", name: "11", startDate: "2026-11-01", endDate: "2026-11-30", narrative: null, places: [], narrativeGeneratedAt: null, days: [{ date: "2026-11-01", place: null, summary: null, photoIds: ["A!1", "A!2"], segments: [], summarizedPhotoIds: ["A!1", "A!2"] }] }],
    };
    const homeIndex = { schemaVersion: 1, builtAt: "2026-11-01T00:00:00Z", places: [], totals: { placed: 2, photos: 2, days: 1, countries: 0 }, excursions: [] };
    await writeFile(join(home, "data", "index.json"), JSON.stringify(index));
    await writeFile(join(home, "data", "home.json"), JSON.stringify(homeIndex));
    await saveRemotePrivacy({ showWithheldScreenshots: false });
    resetRemoteArchiveCache();
    const routes = archiveRoutes(ctx);
    const remoteIndex = await invoke(routes, "GET", "/archive/index", REMOTE);
    expect(remoteIndex.status).toBe(200);
    expect(remoteIndex.json().months[0]).toMatchObject({ month: "2026-11", photoCount: 1, analyzedCount: 1, coverPhotoId: null });
    expect(remoteIndex.json().sections[0].days[0].photoIds).toEqual(["A!2"]);
    const localIndex = await invoke(routes, "GET", "/archive/index", LOCAL);
    expect(localIndex.json().months[0].photoCount).toBe(2);
    const remoteHome = await invoke(routes, "GET", "/archive/home", REMOTE);
    expect(remoteHome.json().totals.photos).toBe(1);
  });

  it("refuses hidden remote thumbnails before cache or fetch and gives remote responses no-store", async () => {
    const hidden = photo("A!1", {
      screenshot: screenshot("com.google.android.apps.maps", true),
      sensitive: { kinds: ["card_number"], samples: ["4111 ****"], flaggedAt: "2026-11-01T00:00:00Z", dismissed: false },
    });
    await writeMirrorShard("2026-11", { "A!1": hidden });
    await saveRemotePrivacy({ showWithheldScreenshots: false });
    resetRemoteArchiveCache();
    const routes = archiveRoutes(ctx);
    const thumb = await invoke(routes, "GET", "/thumb/large/A!1", REMOTE);
    expect(thumb.status).toBe(404);
    const state = await invoke(routes, "GET", "/thumb/state/large/A!1", REMOTE);
    expect(state.status).toBe(200);
    expect(state.json()).toEqual({ state: "unknown" });

    const sync = syncRoutes(ctx);
    const sizes = await invoke(sync, "POST", "/thumb/sizes", REMOTE, { size: "large", ids: ["A!1"] });
    expect(sizes.status).toBe(200);
    expect(sizes.json().sizes).toEqual({});
    const warm = await invoke(sync, "POST", "/thumb/warm", REMOTE, { size: "large", ids: ["A!1"] });
    expect(warm.status).toBe(202);
    expect(warm.json()).toMatchObject({ requested: 0, warming: 0 });
  });
});

describe("local rendering settings and route boundary", () => {
  it("persists, clears and rejects bad FFmpeg paths without touching other .env lines", async () => {
    await writeFile(join(home, ".env"), '# keep this\nAI_PROVIDER="unsloth"\n');
    const routes = renderRoutes(ctx);
    const initial = await invoke(routes, "GET", "/settings/render", LOCAL);
    expect(initial.status).toBe(200);
    expect(initial.json()).toMatchObject({ configuredPath: null, source: "path" });
    expect(initial.json().render).toHaveProperty("images");

    const bad = "C:\\definitely\\missing\\ffmpeg.exe";
    const saved = await invoke(routes, "PUT", "/settings/render/ffmpeg", LOCAL, { path: bad });
    expect(saved.status).toBe(200);
    expect(saved.json()).toMatchObject({ configuredPath: bad, source: "env-file", shadowed: false });
    expect(saved.json().render.ffmpeg).toBeNull();
    const env = await readFile(join(home, ".env"), "utf-8");
    expect(env).toContain("# keep this");
    expect(env).toContain('AI_PROVIDER="unsloth"');
    expect(env).toContain(`FFMPEG_PATH="${bad.replace(/\\/g, "\\")}"`.replace(/\\\\/g, "\\\\"));

    const rejected = await invoke(routes, "PUT", "/settings/render/ffmpeg", LOCAL, { path: "bad\nOTHER=1" });
    expect(rejected.status).toBe(400);
    expect(await readFile(join(home, ".env"), "utf-8")).toBe(env);

    const cleared = await invoke(routes, "PUT", "/settings/render/ffmpeg", LOCAL, { path: null });
    expect(cleared.status).toBe(200);
    expect(cleared.json()).toMatchObject({ configuredPath: null, source: "path" });
    expect(await readFile(join(home, ".env"), "utf-8")).not.toContain("FFMPEG_PATH");
    expect(await readFile(join(home, ".env"), "utf-8")).toContain("# keep this");
  });

  it("refuses every privacy and render route to non-loopback callers", async () => {
    const routes = [...privacyRoutes(ctx), ...renderRoutes(ctx)];
    for (const [method, path, body] of [
      ["GET", "/settings/privacy", undefined],
      ["PUT", "/settings/privacy/remote", { showWithheldScreenshots: false }],
      ["GET", "/settings/privacy/apps", undefined],
      ["POST", "/settings/privacy/apps", { package: "com.tencent.mm", allowed: true }],
      ["POST", "/settings/privacy/apps/reset", {}],
      ["POST", "/settings/privacy/terms", { add: "Some Name" }],
      ["PUT", "/settings/privacy/terms/replace", { terms: ["Some Name"] }],
      ["GET", "/settings/render", undefined],
      ["PUT", "/settings/render/ffmpeg", { path: null }],
    ] as const) {
      const result = await invoke(routes, method, path, REMOTE, body);
      expect(result.status, `${method} ${path}`).toBe(403);
    }
    // Viewing the local privacy page and render page creates no user files.
    await invoke(routes, "GET", "/settings/privacy", LOCAL);
    await invoke(routes, "GET", "/settings/render", LOCAL);
    const names = await readdir(home, { recursive: true });
    expect(names.filter((name) => /privacy\.json|screenshot-apps\.json|redaction-terms\.json|privacy-terms-id\.key/.test(name))).toEqual([]);
  });
});
