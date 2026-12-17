import { isAbsolute, parse, relative, resolve, sep } from "node:path";
import {
  isSourceId,
  removeSource,
  readRegistry,
  registerSource,
  renameSource,
  resolveSource,
  setSourceMirror,
  type LocalSourceError,
  type RegistrationInput,
} from "../../localSources.js";
import { invalidateLocalMediaCache } from "../../localMedia.js";
import { enumerateVolumeRoots } from "../../localVolumes.js";
import { applyUsbMirror, inspectUsbMirror, UsbMirrorError } from "../../localUsbMirror.js";
import { json, readJsonBody, type Route } from "../http.js";
import type { RouteContext } from "./context.js";

/** Source registration and resolution are machine state, never LAN archive data. */
export const localSourceRoutes = (ctx: RouteContext): Route[] => {
  const localOnly = (req: Parameters<Route[2]>[0], res: Parameters<Route[2]>[1]): boolean => {
    if (ctx.access.isLocal(req)) return false;
    json(res, 404, { error: "No such route" });
    return true;
  };

  const rootsFromBody = (value: unknown): string[] | null => {
    if (
      !Array.isArray(value) ||
      value.length > 64 ||
      !value.every((root) => typeof root === "string" && isAbsolute(root))
    ) {
      return null;
    }
    return value;
  };

  return [
    [
      /^\/sources\/local$/,
      "GET",
      async (req, res) => {
        if (localOnly(req, res)) return;
        return json(res, 200, await readRegistry());
      },
    ],
    [
      /^\/sources\/local$/,
      "POST",
      async (req, res) => {
        if (localOnly(req, res)) return;
        const body = await readJsonBody<Partial<RegistrationInput> & { directoryPath?: unknown }>(req);
        if (
          typeof body.label !== "string" ||
          (body.ignore !== undefined && (!Array.isArray(body.ignore) || !body.ignore.every((item) => typeof item === "string")))
        ) return json(res, 400, { error: "label is required and ignore must be a string array" });
        let volumeRoot = body.volumeRoot;
        let relativeDir = body.relativeDir;
        if (typeof body.directoryPath === "string") {
          if (!isAbsolute(body.directoryPath)) return json(res, 400, { error: "directoryPath must be absolute" });
          const absolutePath = resolve(body.directoryPath);
          volumeRoot = parse(absolutePath).root;
          relativeDir = relative(volumeRoot, absolutePath).split(sep).join("/");
        }
        if (typeof volumeRoot !== "string" || !isAbsolute(volumeRoot) || typeof relativeDir !== "string") {
          return json(res, 400, { error: "directoryPath or volumeRoot and relativeDir are required" });
        }
        try {
          const source = await registerSource({
            volumeRoot,
            relativeDir,
            label: body.label,
            sourceId: body.sourceId,
            ignore: body.ignore,
          });
          invalidateLocalMediaCache();
          return json(res, 201, source);
        } catch (error) {
          const sourceError = error as LocalSourceError;
          if (sourceError.name !== "LocalSourceError") throw error;
          const status = sourceError.code === "marker-conflict" ? 409 : 400;
          return json(res, status, { error: sourceError.message, code: sourceError.code });
        }
      },
    ],
    [
      /^\/sources\/local\/remove$/,
      "POST",
      async (req, res) => {
        if (localOnly(req, res)) return;
        const body = await readJsonBody<{ sourceId?: unknown }>(req);
        if (typeof body.sourceId !== "string" || !isSourceId(body.sourceId)) {
          return json(res, 400, { error: "sourceId is required and must be valid" });
        }
        try {
          await removeSource(body.sourceId);
          invalidateLocalMediaCache();
          return json(res, 200, { ok: true, sourceId: body.sourceId });
        } catch (error) {
          const sourceError = error as LocalSourceError;
          if (sourceError.name !== "LocalSourceError") throw error;
          return json(res, sourceError.code === "unknown-source" ? 404 : 400, { error: sourceError.message, code: sourceError.code });
        }
      },
    ],
    [
      /^\/sources\/local\/rename$/,
      "POST",
      async (req, res) => {
        if (localOnly(req, res)) return;
        const body = await readJsonBody<{ sourceId?: unknown; label?: unknown; volumeRoots?: unknown }>(req);
        if (typeof body.sourceId !== "string" || !isSourceId(body.sourceId)) {
          return json(res, 400, { error: "sourceId is required and must be valid" });
        }
        if (typeof body.label !== "string") {
          return json(res, 400, { error: "label is required" });
        }
        const registry = await readRegistry();
        const source = registry.sources.find((entry) => entry.sourceId === body.sourceId);
        if (!source) return json(res, 404, { error: "Unknown local photo source" });
        const volumeRoots = body.volumeRoots === undefined ? [] : rootsFromBody(body.volumeRoots);
        if (!volumeRoots) return json(res, 400, { error: "volumeRoots must contain at most 64 absolute paths" });
        // Use the verified last-mount hint only. Renaming must stay quick and
        // must not walk unrelated volumes; an offline source keeps its old
        // marker label while the registry name changes now.
        const resolved = await resolveSource(source, { volumeRoots });
        const markerDir = resolved.status === "online" ? resolved.absoluteDir : null;
        try {
          const updated = await renameSource(body.sourceId, body.label, markerDir);
          invalidateLocalMediaCache();
          return json(res, 200, updated);
        } catch (error) {
          const sourceError = error as LocalSourceError;
          if (sourceError.name !== "LocalSourceError") throw error;
          return json(res, sourceError.code === "unknown-source" ? 404 : 400, { error: sourceError.message, code: sourceError.code });
        }
      },
    ],
    [
      /^\/sources\/local\/mirror$/,
      "POST",
      async (req, res) => {
        if (localOnly(req, res)) return;
        const body = await readJsonBody<{ sourceId?: unknown; mirror?: unknown }>(req);
        if (typeof body.sourceId !== "string" || !isSourceId(body.sourceId)) {
          return json(res, 400, { error: "sourceId is required and must be valid" });
        }
        if (typeof body.mirror !== "boolean") return json(res, 400, { error: "mirror must be a boolean" });
        try {
          const updated = await setSourceMirror(body.sourceId, body.mirror);
          return json(res, 200, updated);
        } catch (error) {
          const sourceError = error as LocalSourceError;
          if (sourceError.name !== "LocalSourceError") throw error;
          return json(res, sourceError.code === "unknown-source" ? 404 : 400, { error: sourceError.message, code: sourceError.code });
        }
      },
    ],
    [
      /^\/sources\/local\/inspect$/,
      "POST",
      async (req, res) => {
        if (localOnly(req, res)) return;
        const body = await readJsonBody<{ directoryPath?: unknown }>(req);
        if (typeof body.directoryPath !== "string" || !isAbsolute(body.directoryPath)) {
          return json(res, 400, { error: "directoryPath must be absolute", code: "invalid-path", detail: "" });
        }
        try {
          return json(res, 200, await inspectUsbMirror(body.directoryPath));
        } catch (error) {
          if (error instanceof UsbMirrorError) {
            return json(res, 400, {
              error: error.detail || error.code,
              code: error.code,
              detail: error.detail,
            });
          }
          throw error;
        }
      },
    ],
    [
      /^\/sources\/local\/import$/,
      "POST",
      async (req, res) => {
        if (localOnly(req, res)) return;
        const body = await readJsonBody<{ directoryPath?: unknown; resolution?: unknown }>(req);
        if (typeof body.directoryPath !== "string" || !isAbsolute(body.directoryPath)) {
          return json(res, 400, { error: "directoryPath must be absolute", code: "invalid-path", detail: "" });
        }
        if (body.resolution !== undefined && body.resolution !== "local" && body.resolution !== "mirror") {
          return json(res, 400, { error: "resolution must be local or mirror", code: "invalid-path", detail: "" });
        }
        try {
          const result = await applyUsbMirror(body.directoryPath, {
            resolution: body.resolution as "local" | "mirror" | undefined,
          });
          invalidateLocalMediaCache();
          return json(res, 200, result);
        } catch (error) {
          if (error instanceof UsbMirrorError) {
            const status = error.code === "sync-conflict" ? 409 : 400;
            return json(res, status, {
              error: error.detail || error.code,
              code: error.code,
              detail: error.detail,
              ...(error.conflicts ? { conflicts: error.conflicts } : {}),
              ...(error.canPreferLocal !== undefined ? { canPreferLocal: error.canPreferLocal } : {}),
            });
          }
          throw error;
        }
      },
    ],
    [
      /^\/sources\/local\/resolve$/,
      "POST",
      async (req, res) => {
        if (localOnly(req, res)) return;
        const body = await readJsonBody<{ sourceId?: unknown; volumeRoots?: unknown }>(req);
        if (typeof body.sourceId !== "string" || !isSourceId(body.sourceId)) {
          return json(res, 400, { error: "sourceId is required and must be valid" });
        }
        const volumeRoots =
          body.volumeRoots === undefined ? await enumerateVolumeRoots() : rootsFromBody(body.volumeRoots);
        if (!volumeRoots) return json(res, 400, { error: "volumeRoots must contain at most 64 absolute paths" });
        const registry = await readRegistry();
        const source = registry.sources.find((entry) => entry.sourceId === body.sourceId);
        if (!source) return json(res, 404, { error: "Unknown local photo source" });
        return json(res, 200, await resolveSource(source, { volumeRoots }));
      },
    ],
  ];
};
