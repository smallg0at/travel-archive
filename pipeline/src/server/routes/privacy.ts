/**
 * Privacy settings: local-only reads and writes for server-enforced policies.
 * Every route answers 403 to a non-loopback caller, reads included; the app
 * hides the group remotely, but this is the actual boundary.
 */
import { json, readJsonBody, type Route } from "../http.js";
import type { RouteContext } from "./context.js";
import { privacyRemoteStatus, saveRemotePrivacy, PrivacyPolicyError } from "../../privacyPolicy.js";
import {
  addRedactionTerm,
  redactionTermsStatus,
  RedactionTermsError,
  removeRedactionTerm,
  replaceRedactionTerms,
  setRedactionPreset,
} from "../../redactionTerms.js";
import {
  resetScreenshotApps,
  screenshotAppsStatus,
  setScreenshotApp,
  ScreenshotPolicyError,
} from "../../screenshotPolicy.js";

function localOnly(ctx: RouteContext, req: Parameters<RouteContext["access"]["isLocal"]>[0], res: Parameters<typeof json>[0]): boolean {
  if (ctx.access.isLocal(req)) return true;
  json(res, 403, { error: "Local only" });
  return false;
}

function statusForError(err: unknown): { status: number; error: string } {
  if (
    err instanceof ScreenshotPolicyError ||
    err instanceof RedactionTermsError ||
    err instanceof PrivacyPolicyError
  ) {
    return { status: err.status, error: err.message };
  }
  return { status: 500, error: err instanceof Error ? err.message : String(err) };
}

/** The routes, in the order they were written; the dispatcher keeps looking after a method mismatch. */
export const privacyRoutes = (ctx: RouteContext): Route[] => [
  [
    /^\/settings\/privacy$/,
    "GET",
    async (req, res) => {
      if (!localOnly(ctx, req, res)) return;
      json(res, 200, {
        remote: await privacyRemoteStatus({ exposed: ctx.exposed, gated: ctx.access.gated }),
        terms: await redactionTermsStatus(),
      });
    },
  ],
  [
    /^\/settings\/privacy\/remote$/,
    "PUT",
    async (req, res) => {
      if (!localOnly(ctx, req, res)) return;
      const body = await readJsonBody<Record<string, unknown>>(req);
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return json(res, 400, { error: "Provide showWithheldScreenshots or stripDerivedText." });
      }
      try {
        await saveRemotePrivacy(body);
        json(res, 200, await privacyRemoteStatus({ exposed: ctx.exposed, gated: ctx.access.gated }));
      } catch (err) {
        const result = statusForError(err);
        json(res, result.status, { error: result.error });
      }
    },
  ],
  [
    /^\/settings\/privacy\/apps$/,
    "GET",
    async (req, res) => {
      if (!localOnly(ctx, req, res)) return;
      json(res, 200, await screenshotAppsStatus());
    },
  ],
  [
    /^\/settings\/privacy\/apps$/,
    "POST",
    async (req, res) => {
      if (!localOnly(ctx, req, res)) return;
      const body = await readJsonBody<{ package?: unknown; allowed?: unknown }>(req);
      if (!body || typeof body.package !== "string" || typeof body.allowed !== "boolean") {
        return json(res, 400, { error: "package must be a string and allowed must be true or false" });
      }
      try {
        json(res, 200, await setScreenshotApp(body.package, body.allowed));
      } catch (err) {
        const result = statusForError(err);
        json(res, result.status, { error: result.error });
      }
    },
  ],
  [
    /^\/settings\/privacy\/apps\/reset$/,
    "POST",
    async (req, res) => {
      if (!localOnly(ctx, req, res)) return;
      try {
        json(res, 200, await resetScreenshotApps());
      } catch (err) {
        const result = statusForError(err);
        json(res, result.status, { error: result.error });
      }
    },
  ],
  [
    /^\/settings\/privacy\/terms$/,
    "POST",
    async (req, res) => {
      if (!localOnly(ctx, req, res)) return;
      const body = await readJsonBody<{
        add?: unknown;
        kind?: unknown;
        remove?: unknown;
        preset?: unknown;
        enabled?: unknown;
      }>(req);
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return json(res, 400, { error: "Provide exactly one of add, remove or preset." });
      }
      const hasAdd = Object.prototype.hasOwnProperty.call(body, "add");
      const hasRemove = Object.prototype.hasOwnProperty.call(body, "remove");
      const hasPreset = Object.prototype.hasOwnProperty.call(body, "preset");
      const count = [hasAdd, hasRemove, hasPreset].filter(Boolean).length;
      if (count !== 1) {
        return json(res, 400, { error: "Provide exactly one of add, remove or preset." });
      }
      try {
        let next;
        if (hasPreset) {
          next = await setRedactionPreset(body.preset, body.enabled);
        } else if (hasAdd) {
          const kind = body.kind === undefined ? "literal" : body.kind;
          if (kind !== "literal" && kind !== "regex") {
            return json(res, 400, { error: "kind must be literal or regex." });
          }
          next = await addRedactionTerm(body.add, kind);
        } else {
          next = await removeRedactionTerm(body.remove);
        }
        json(res, 200, next);
      } catch (err) {
        const result = statusForError(err);
        json(res, result.status, { error: result.error });
      }
    },
  ],
  [
    /^\/settings\/privacy\/terms\/replace$/,
    "PUT",
    async (req, res) => {
      if (!localOnly(ctx, req, res)) return;
      const body = await readJsonBody<{
        terms?: unknown;
        patterns?: unknown;
        disabledPresets?: unknown;
      }>(req);
      if (!body || !Array.isArray(body.terms)) return json(res, 400, { error: "terms must be an array of strings." });
      try {
        json(
          res,
          200,
          await replaceRedactionTerms(body.terms, body.patterns ?? [], body.disabledPresets ?? []),
        );
      } catch (err) {
        const result = statusForError(err);
        json(res, result.status, { error: result.error });
      }
    },
  ],
];
