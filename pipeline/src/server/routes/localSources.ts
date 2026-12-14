import { isAbsolute } from "node:path";
import {
  isSourceId,
  readRegistry,
  registerSource,
  resolveSource,
  type LocalSourceError,
  type RegistrationInput,
} from "../../localSources.js";
import { invalidateLocalMediaCache } from "../../localMedia.js";
import { enumerateVolumeRoots } from "../../localVolumes.js";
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
        const body = await readJsonBody<Partial<RegistrationInput>>(req);
        if (
          typeof body.volumeRoot !== "string" ||
          !isAbsolute(body.volumeRoot) ||
          typeof body.relativeDir !== "string" ||
          typeof body.label !== "string" ||
          (body.ignore !== undefined && (!Array.isArray(body.ignore) || !body.ignore.every((item) => typeof item === "string")))
        ) {
          return json(res, 400, { error: "volumeRoot, relativeDir and label are required" });
        }
        try {
          const source = await registerSource({
            volumeRoot: body.volumeRoot,
            relativeDir: body.relativeDir,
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
