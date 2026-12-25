/**
 * Local rendering settings (Archive -> Local rendering). Loopback only, and
 * separate from the privacy group: this edits a machine capability, not a
 * privacy rule.
 */
import { configStatus, readSavedEnv, saveConfig } from "../../configStore.js";
import { renderCapability, resetRenderCapability } from "../../localThumb.js";
import { homeFile } from "../../paths.js";
import type { RenderSettingsStatus } from "@travel-archive/shared";
import { json, readJsonBody, type Route } from "../http.js";
import type { RouteContext } from "./context.js";

export async function renderSettingsStatus(): Promise<RenderSettingsStatus> {
  const saved = await readSavedEnv();
  const configuredPath = typeof saved.FFMPEG_PATH === "string" && saved.FFMPEG_PATH.trim() ? saved.FFMPEG_PATH.trim() : null;
  const shadowed = configStatus().shadowed.includes("FFMPEG_PATH");
  return {
    file: homeFile(".env"),
    configuredPath,
    source: shadowed ? "environment" : configuredPath ? "env-file" : "path",
    shadowed,
    render: await renderCapability(),
  };
}

/** The routes, in the order they were written; the dispatcher keeps looking after a method mismatch. */
export const renderRoutes = (ctx: RouteContext): Route[] => [
  [
    /^\/settings\/render$/,
    "GET",
    async (req, res) => {
      if (!ctx.access.isLocal(req)) return json(res, 403, { error: "Local only" });
      json(res, 200, await renderSettingsStatus());
    },
  ],
  [
    /^\/settings\/render\/ffmpeg$/,
    "PUT",
    async (req, res) => {
      if (!ctx.access.isLocal(req)) return json(res, 403, { error: "Local only" });
      const body = await readJsonBody<{ path?: unknown }>(req);
      if (!body || typeof body !== "object") return json(res, 400, { error: "path is required" });
      if (body.path !== null && typeof body.path !== "string") {
        return json(res, 400, { error: "path must be a string or null" });
      }
      const path = body.path === null ? null : body.path.trim() || null;
      if (path !== null && /[\r\n\0]/.test(path)) {
        return json(res, 400, { error: "FFMPEG_PATH must not contain control characters" });
      }
      if (path !== null && path.length > 1024) {
        return json(res, 400, { error: "FFMPEG_PATH must be at most 1024 characters" });
      }
      try {
        await saveConfig({ FFMPEG_PATH: path });
        resetRenderCapability();
        const render = await renderCapability();
        const status = await renderSettingsStatus();
        json(res, 200, { ...status, render });
      } catch (err) {
        json(res, 400, { error: (err as Error).message });
      }
    },
  ],
];
