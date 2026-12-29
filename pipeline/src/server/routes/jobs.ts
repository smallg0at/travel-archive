/**
 * Starting, watching and cancelling pipeline work.
 */

import { isAbsolute } from "node:path";
import { planAnalyze, runAnalyze } from "../../jobs/analyze.js";
import { autoSubmitStatus, collectAnalyzeBatches, listAnalyzeBatches, stopAutoSubmit, submitAnalyzeBatch } from "../../jobs/analyzeBatch.js";
import { planLocalAnalyze, runLocalAnalyze } from "../../jobs/localAnalyze.js";
import { planLocalOrganize, runLocalOrganize } from "../../jobs/localOrganize.js";
import { runLocalScan } from "../../jobs/localScan.js";
import { planLocalTrip, runLocalTrip } from "../../jobs/localTrip.js";
import { planLocalTranslate, runLocalTranslate } from "../../jobs/localTranslate.js";
import { planOrganize, runOrganize } from "../../jobs/organize.js";
import { resolveRange, runScan, type ScanMode } from "../../jobs/scan.js";
import { runScreenCaptions } from "../../jobs/screenCaptions.js";
import { parseTranslateOptions, planTranslate, runTranslate } from "../../jobs/translate.js";
import { runTrip } from "../../jobs/trip.js";
import { isSourceId, markFullScan, readRegistry, recordMount, resolveSource } from "../../localSources.js";
import { invalidateLocalMediaCache } from "../../localMedia.js";
import { isMirrorPath } from "../../localMirror.js";
import { enumerateVolumeRoots } from "../../localVolumes.js";
import { json, readJsonBody, refuseIfBusy, type Route } from "../http.js";
import * as jobs from "../jobs.js";
import { streamJob } from "../jobStream.js";
import type { RouteContext } from "./context.js";

/** The routes, in the order they were written; the dispatcher keeps looking after a method mismatch. */
export const jobRoutes = (ctx: RouteContext): Route[] => {
  /**
   * Jobs are this machine's business: their log lines name absolute paths, and
   * the history is the owner's activity rather than the archive's contents. The
   * read gate only asks *may this client read the archive*; this asks *is this
   * the machine that runs it*, which is what every answer below describes.
   */
  const remote = (req: Parameters<Route[2]>[0], res: Parameters<Route[2]>[1]): boolean => {
    if (ctx.access.isLocal(req)) return false;
    json(res, 403, { error: "Local only" });
    return true;
  };
  const registeredSource = async (sourceId: unknown) => {
    if (typeof sourceId !== "string" || !isSourceId(sourceId)) return null;
    return (await readRegistry()).sources.find((source) => source.sourceId === sourceId) ?? null;
  };

  return [
  [/^\/jobs$/, "GET", (req, res) => (remote(req, res) ? undefined : json(res, 200, jobs.listJobs()))],
  /** Newest first, including jobs from before the last restart — the Activity page's history. */
  [/^\/jobs\/history$/, "GET", async (req, res) => (remote(req, res) ? undefined : json(res, 200, await jobs.jobHistory()))],

  [
    /^\/jobs\/analyze\/plan$/,
    "POST",
    async (req, res) => {
      const body = await readJsonBody<{ from?: string; to?: string; limit?: number }>(req);
      const opts = {
        from: body.from ?? null,
        to: body.to ?? null,
        limit: body.limit ?? Number.MAX_SAFE_INTEGER,
      };
      json(res, 200, await planAnalyze(opts));
    },
  ],
  /**
   * Indexing, which the app previously had no way to trigger — Generate offered
   * only the three passes that cost money or depend on one that does, so adding
   * photos to OneDrive meant dropping to a terminal. Free: Graph listing only.
   */
  [
    /^\/jobs\/scan$/,
    "POST",
    async (req, res) => {
      if (refuseIfBusy(res)) return;
      const body = await readJsonBody<{ mode?: ScanMode; from?: string; to?: string }>(req);
      // Resolved on the server so that what "incremental" means lives next to
      // the deletion rule it interacts with, rather than in the page.
      const range = await resolveRange(body.mode ?? "full", { from: body.from ?? null, to: body.to ?? null });
      json(res, 202, jobs.start({ kind: "scan", run: (onProgress, signal) => runScan(range, onProgress, signal) }));
    },
  ],
  [
    /^\/jobs\/local-scan$/,
    "POST",
    async (req, res) => {
      if (remote(req, res)) return;
      if (refuseIfBusy(res)) return;
      const body = await readJsonBody<{ sourceId?: unknown; volumeRoots?: unknown; mode?: unknown }>(req);
      if (typeof body.sourceId !== "string" || !isSourceId(body.sourceId)) {
        return json(res, 400, { error: "sourceId is required and must be valid" });
      }
      const mode = body.mode === undefined ? "incremental" : body.mode;
      if (mode !== "incremental" && mode !== "full") {
        return json(res, 400, { error: "mode must be incremental or full" });
      }

      const volumeRoots = body.volumeRoots === undefined ? await enumerateVolumeRoots() : body.volumeRoots;
      if (
        !Array.isArray(volumeRoots) ||
        volumeRoots.length > 64 ||
        !volumeRoots.every((root) => typeof root === "string" && isAbsolute(root))
      ) {
        return json(res, 400, { error: "volumeRoots must contain at most 64 absolute paths" });
      }

      const registry = await readRegistry();
      const source = registry.sources.find((entry) => entry.sourceId === body.sourceId);
      if (!source) return json(res, 404, { error: "Unknown local photo source" });
      const resolved = await resolveSource(source, { volumeRoots });
      if (resolved.status !== "online") {
        return json(res, 409, {
          error: "Local photo source is not available",
          status: resolved.status,
          reason: resolved.reason,
          detail: resolved.detail,
        });
      }

      await recordMount(source.sourceId, resolved.volumeRoot);
      invalidateLocalMediaCache();
      const ignored = source.ignore.map((path) => (process.platform === "win32" ? path.toLowerCase() : path));
      const matchesIgnore = (relativePath: string): boolean => {
        const path = process.platform === "win32" ? relativePath.toLowerCase() : relativePath;
        if (isMirrorPath(relativePath)) return true;
        return ignored.some((entry) => path === entry || path.startsWith(`${entry}/`));
      };

      const job = jobs.start({
        kind: "scan",
        run: async (onProgress, signal) => {
          const outcome = await runLocalScan(
            {
              sourceId: source.sourceId,
              label: source.label,
              rootPath: resolved.absoluteDir,
              mode,
              ignore: matchesIgnore,
            },
            onProgress,
            signal,
          );
          if (signal.aborted) return outcome.result;
          if (!outcome.complete) {
            const reasons: string[] = [];
            if (outcome.result.failed) reasons.push(`${outcome.result.failed} file(s) could not be read`);
            if (outcome.result.undated) reasons.push(`${outcome.result.undated} file(s) had no recoverable date`);
            const detail = reasons.length ? reasons.join(", ") : "the source could not be read in full";
            throw new Error(
              `Local scan incomplete: ${detail}. Existing photos were kept; reconnect the drive and run the scan again.`,
            );
          }
          await markFullScan(source.sourceId);
          return outcome.result;
        },
      });
      return json(res, 202, job);
    },
  ],
  [
    /^\/jobs\/local-analyze\/plan$/,
    "POST",
    async (req, res) => {
      if (remote(req, res)) return;
      const body = await readJsonBody<{ sourceId?: unknown; from?: unknown; to?: unknown; limit?: unknown }>(req);
      if (typeof body.sourceId !== "string" || !isSourceId(body.sourceId)) {
        return json(res, 400, { error: "sourceId is required and must be valid" });
      }
      if (
        (body.from !== undefined && body.from !== null && typeof body.from !== "string") ||
        (body.to !== undefined && body.to !== null && typeof body.to !== "string") ||
        (body.limit !== undefined && (!Number.isInteger(body.limit) || (body.limit as number) < 0))
      ) {
        return json(res, 400, { error: "from/to must be strings and limit must be a non-negative integer" });
      }
      const registry = await readRegistry();
      if (!registry.sources.some((source) => source.sourceId === body.sourceId)) {
        return json(res, 404, { error: "Unknown local photo source" });
      }
      return json(
        res,
        200,
        await planLocalAnalyze({
          sourceId: body.sourceId,
          from: (body.from as string | null | undefined) ?? null,
          to: (body.to as string | null | undefined) ?? null,
          limit: (body.limit as number | undefined) ?? Number.MAX_SAFE_INTEGER,
        }),
      );
    },
  ],
  [
    /^\/jobs\/local-analyze$/,
    "POST",
    async (req, res) => {
      if (remote(req, res)) return;
      if (refuseIfBusy(res)) return;
      const body = await readJsonBody<{
        sourceId?: unknown;
        from?: unknown;
        to?: unknown;
        limit?: unknown;
        volumeRoots?: unknown;
        confirmExternalAi?: unknown;
      }>(req);
      if (body.confirmExternalAi !== true) {
        return json(res, 428, {
          error: "Confirmation required",
          detail: "Local analysis sends rendered image data to the configured AI provider.",
        });
      }
      if (typeof body.sourceId !== "string" || !isSourceId(body.sourceId)) {
        return json(res, 400, { error: "sourceId is required and must be valid" });
      }
      if (
        (body.from !== undefined && body.from !== null && typeof body.from !== "string") ||
        (body.to !== undefined && body.to !== null && typeof body.to !== "string") ||
        (body.limit !== undefined && (!Number.isInteger(body.limit) || (body.limit as number) < 0))
      ) {
        return json(res, 400, { error: "from/to must be strings and limit must be a non-negative integer" });
      }
      const registry = await readRegistry();
      const source = registry.sources.find((entry) => entry.sourceId === body.sourceId);
      if (!source) return json(res, 404, { error: "Unknown local photo source" });
      const volumeRoots =
        body.volumeRoots === undefined ? await enumerateVolumeRoots() : body.volumeRoots;
      if (
        !Array.isArray(volumeRoots) ||
        volumeRoots.length > 64 ||
        !volumeRoots.every((root) => typeof root === "string" && isAbsolute(root))
      ) {
        return json(res, 400, { error: "volumeRoots must contain at most 64 absolute paths" });
      }
      const resolved = await resolveSource(source, { volumeRoots });
      if (resolved.status !== "online") {
        return json(res, 409, {
          error: "Local photo source is not available",
          status: resolved.status,
          reason: resolved.reason,
          detail: resolved.detail,
        });
      }
      await recordMount(source.sourceId, resolved.volumeRoot);
      invalidateLocalMediaCache();
      const opts = {
        sourceId: source.sourceId,
        from: (body.from as string | null | undefined) ?? null,
        to: (body.to as string | null | undefined) ?? null,
        limit: (body.limit as number | undefined) ?? Number.MAX_SAFE_INTEGER,
      };
      return json(
        res,
        202,
        jobs.start({ kind: "analyze", run: (onProgress, signal) => runLocalAnalyze(opts, onProgress, signal) }),
      );
    },
  ],
  [
    /^\/jobs\/local-organize\/plan$/,
    "POST",
    async (req, res) => {
      if (remote(req, res)) return;
      const body = await readJsonBody<{ sourceId?: unknown; only?: unknown; force?: unknown; days?: unknown }>(req);
      if (!(await registeredSource(body.sourceId))) return json(res, 404, { error: "Unknown local photo source" });
      if (
        (body.only !== undefined && body.only !== null && typeof body.only !== "string") ||
        (body.force !== undefined && typeof body.force !== "boolean") ||
        (body.days !== undefined && body.days !== null && (!Array.isArray(body.days) || !body.days.every((day) => typeof day === "string")))
      ) {
        return json(res, 400, { error: "only, force or days has an invalid value" });
      }
      return json(
        res,
        200,
        await planLocalOrganize({
          sourceId: body.sourceId as string,
          only: (body.only as string | null | undefined) ?? null,
          force: body.force === true,
          days: (body.days as string[] | null | undefined) ?? null,
        }),
      );
    },
  ],
  [
    /^\/jobs\/local-organize$/,
    "POST",
    async (req, res) => {
      if (remote(req, res)) return;
      if (refuseIfBusy(res)) return;
      const body = await readJsonBody<{
        only?: unknown;
        sourceId?: unknown;
        force?: unknown;
        days?: unknown;
        confirmExternalAi?: unknown;
      }>(req);
      if (body.confirmExternalAi !== true) {
        return json(res, 428, {
          error: "Confirmation required",
          detail: "Local captions and day notes will be sent to the configured AI provider.",
        });
      }
      if (!(await registeredSource(body.sourceId))) return json(res, 404, { error: "Unknown local photo source" });
      if (
        (body.only !== undefined && body.only !== null && typeof body.only !== "string") ||
        (body.force !== undefined && typeof body.force !== "boolean") ||
        (body.days !== undefined && body.days !== null && (!Array.isArray(body.days) || !body.days.every((day) => typeof day === "string")))
      ) {
        return json(res, 400, { error: "only, force or days has an invalid value" });
      }
      const opts = {
        sourceId: body.sourceId as string,
        only: (body.only as string | null | undefined) ?? null,
        force: body.force === true,
        days: (body.days as string[] | null | undefined) ?? null,
      };
      return json(
        res,
        202,
        jobs.start({ kind: "organize", run: (onProgress, signal) => runLocalOrganize(opts, onProgress, signal) }),
      );
    },
  ],
  [
    /^\/jobs\/local-trip\/plan$/,
    "POST",
    async (req, res) => {
      if (remote(req, res)) return;
      const body = await readJsonBody<{ sourceId?: unknown; startDate?: unknown; endDate?: unknown; allowMissingSummaries?: unknown }>(req);
      if (!(await registeredSource(body.sourceId))) return json(res, 404, { error: "Unknown local photo source" });
      if (typeof body.startDate !== "string" || typeof body.endDate !== "string") {
        return json(res, 400, { error: "startDate and endDate are required" });
      }
      if (body.allowMissingSummaries !== undefined && typeof body.allowMissingSummaries !== "boolean") {
        return json(res, 400, { error: "allowMissingSummaries must be a boolean" });
      }
      return json(
        res,
        200,
        await planLocalTrip({
          sourceId: body.sourceId as string,
          startDate: body.startDate,
          endDate: body.endDate,
          name: null,
          notes: null,
          documents: [],
          allowMissingSummaries: body.allowMissingSummaries === true,
        }),
      );
    },
  ],
  [
    /^\/jobs\/local-trip$/,
    "POST",
    async (req, res) => {
      if (remote(req, res)) return;
      if (refuseIfBusy(res)) return;
      const body = await readJsonBody<{
        sourceId?: unknown;
        startDate?: unknown;
        endDate?: unknown;
        name?: unknown;
        notes?: unknown;
        documents?: unknown;
        allowMissingSummaries?: unknown;
        confirmExternalAi?: unknown;
      }>(req);
      if (body.confirmExternalAi !== true) {
        return json(res, 428, {
          error: "Confirmation required",
          detail: "Local captions, day notes and trip text will be sent to the configured AI provider.",
        });
      }
      if (!(await registeredSource(body.sourceId))) return json(res, 404, { error: "Unknown local photo source" });
      if (typeof body.startDate !== "string" || typeof body.endDate !== "string") {
        return json(res, 400, { error: "startDate and endDate are required" });
      }
      if (
        (body.name !== undefined && body.name !== null && typeof body.name !== "string") ||
        (body.notes !== undefined && body.notes !== null && typeof body.notes !== "string") ||
        (body.allowMissingSummaries !== undefined && typeof body.allowMissingSummaries !== "boolean") ||
        (body.documents !== undefined &&
          (!Array.isArray(body.documents) ||
            !body.documents.every(
              (document) =>
                document &&
                typeof document === "object" &&
                typeof (document as { name?: unknown }).name === "string" &&
                typeof (document as { text?: unknown }).text === "string",
            )))
      ) {
        return json(res, 400, { error: "name, notes, documents or allowMissingSummaries has an invalid value" });
      }
      const opts = {
        sourceId: body.sourceId as string,
        startDate: body.startDate,
        endDate: body.endDate,
        name: (body.name as string | null | undefined) ?? null,
        notes: (body.notes as string | null | undefined) ?? null,
        documents: (body.documents as { name: string; text: string }[] | undefined) ?? [],
        allowMissingSummaries: body.allowMissingSummaries === true,
      };
      return json(
        res,
        202,
        jobs.start({ kind: "trip", run: (onProgress, signal) => runLocalTrip(opts, onProgress, signal) }),
      );
    },
  ],
  [
    // Describing the screenshots the allowlist keeps off the wire, on a model in
    // this machine. Its own route rather than a flag on /jobs/analyze: the two
    // jobs write to different places (the shards, which are uploaded, against a
    // local-only file), and a reader should have to mean this one.
    /^\/jobs\/screens$/,
    "POST",
    async (req, res) => {
      if (refuseIfBusy(res)) return;
      const body = await readJsonBody<{ limit?: number }>(req);
      json(
        res,
        202,
        jobs.start({
          kind: "screens",
          run: (onProgress, signal) => runScreenCaptions({ limit: body.limit }, onProgress, signal),
        }),
      );
    },
  ],
  [
    /^\/jobs\/local-translate\/plan$/,
    "POST",
    async (req, res) => {
      if (remote(req, res)) return;
      const body = await readJsonBody<{ sourceId?: unknown; lang?: unknown; scope?: unknown; only?: unknown }>(req);
      if (!(await registeredSource(body.sourceId))) return json(res, 404, { error: "Unknown local photo source" });
      const parsed = parseTranslateOptions(body);
      if ("error" in parsed) return json(res, 400, { error: parsed.error });
      return json(res, 200, await planLocalTranslate({ ...parsed, sourceId: body.sourceId as string }));
    },
  ],
  [
    /^\/jobs\/local-translate$/,
    "POST",
    async (req, res) => {
      if (remote(req, res)) return;
      if (refuseIfBusy(res)) return;
      const body = await readJsonBody<{
        sourceId?: unknown;
        lang?: unknown;
        scope?: unknown;
        only?: unknown;
        confirmExternalAi?: unknown;
      }>(req);
      if (body.confirmExternalAi !== true) {
        return json(res, 428, {
          error: "Confirmation required",
          detail: "Local captions and day/trip text will be sent to the configured AI provider.",
        });
      }
      if (!(await registeredSource(body.sourceId))) return json(res, 404, { error: "Unknown local photo source" });
      const parsed = parseTranslateOptions(body);
      if ("error" in parsed) return json(res, 400, { error: parsed.error });
      return json(
        res,
        202,
        jobs.start({
          kind: "translate",
          run: (onProgress, signal) => runLocalTranslate({ ...parsed, sourceId: body.sourceId as string }, onProgress, signal),
        }),
      );
    },
  ],

  [
    /^\/jobs\/analyze$/,
    "POST",
    async (req, res) => {
      if (refuseIfBusy(res)) return;
      const body = await readJsonBody<{ from?: string; to?: string; limit?: number; batch?: boolean }>(req);
      const opts = {
        from: body.from ?? null,
        to: body.to ?? null,
        limit: body.limit ?? Number.MAX_SAFE_INTEGER,
      };
      // `batch`: submit to the Batch API at half price instead of captioning
      // now. The job ends at submission; the timer below collects the results.
      const run = body.batch
        ? (onProgress: Parameters<typeof runAnalyze>[1], signal: AbortSignal) => submitAnalyzeBatch(opts, onProgress, signal)
        : (onProgress: Parameters<typeof runAnalyze>[1], signal: AbortSignal) => runAnalyze(opts, onProgress, signal);
      json(res, 202, jobs.start<object>({ kind: "analyze", run }));
    },
  ],

  /** Whether the server is carrying a batch submit on by itself — `autoSubmit` in analyzeBatch.ts. Null when off. */
  [/^\/jobs\/analyze\/auto$/, "GET", async (req, res) => (remote(req, res) ? undefined : json(res, 200, await autoSubmitStatus()))],

  [
    /^\/jobs\/analyze\/auto\/stop$/,
    "POST",
    async (_req, res) => {
      // The state file belongs to a running submit or collect; cancelling a
      // submit stops the chain as well.
      if (refuseIfBusy(res)) return;
      await stopAutoSubmit();
      json(res, 200, { ok: true });
    },
  ],

  [
    /^\/jobs\/analyze\/collect$/,
    "POST",
    async (_req, res) => {
      if (refuseIfBusy(res)) return;
      const job = jobs.start({ kind: "collect", run: (onProgress, signal) => collectAnalyzeBatches(onProgress, signal) });
      // A collect from the page frees the queue just as the timer's does.
      ctx.checkBatchesAfter(job.id);
      json(res, 202, job);
    },
  ],

  /** Submitted batches and their state. Asks Google about open ones; spends nothing, takes no lock. */
  [/^\/jobs\/analyze\/batches$/, "GET", async (req, res) => (remote(req, res) ? undefined : json(res, 200, await listAnalyzeBatches()))],
  /**
   * What an organize run would do, spending nothing. Same shape as the analyze
   * plan, and for the same reason: this is the step that costs money, so it
   * should be possible to look before paying.
   */
  [
    /^\/jobs\/organize\/plan$/,
    "POST",
    async (req, res) => {
      const body = await readJsonBody<{ only?: string; force?: boolean; days?: string[] }>(req);
      json(
        res,
        200,
        await planOrganize({ only: body.only ?? null, force: body.force === true, days: body.days ?? null }),
      );
    },
  ],

  [
    /^\/jobs\/organize$/,
    "POST",
    async (req, res) => {
      if (refuseIfBusy(res)) return;
      const body = await readJsonBody<{ only?: string; force?: boolean; days?: string[] }>(req);
      const opts = { only: body.only ?? null, force: body.force === true, days: body.days ?? null };
      json(
        res,
        202,
        jobs.start({ kind: "organize", run: (onProgress, signal) => runOrganize(opts, onProgress, signal) }),
      );
    },
  ],

  [
    /^\/jobs\/trip$/,
    "POST",
    async (req, res) => {
      if (refuseIfBusy(res)) return;
      const body = await readJsonBody<{
        startDate?: string;
        endDate?: string;
        name?: string;
        notes?: string;
        documents?: { name: string; text: string }[];
        allowMissingSummaries?: boolean;
      }>(req);

      if (!body.startDate || !body.endDate) {
        return json(res, 400, { error: "startDate and endDate are required (the range is chosen, not inferred)" });
      }
      const opts = {
        startDate: body.startDate,
        endDate: body.endDate,
        name: body.name?.trim() || null,
        notes: body.notes ?? null,
        documents: body.documents ?? [],
        allowMissingSummaries: body.allowMissingSummaries === true,
      };
      json(res, 202, jobs.start({ kind: "trip", run: (onProgress, signal) => runTrip(opts, onProgress, signal) }));
    },
  ],
  /**
   * Existing text into a second language. The plan spends nothing; the run is
   * text-only model calls, far cheaper than analyze, but still the owner's to
   * start — never a side effect of another job.
   */
  [
    /^\/jobs\/translate\/plan$/,
    "POST",
    async (req, res) => {
      const opts = parseTranslateOptions(await readJsonBody<{ lang?: string; scope?: string; only?: string }>(req));
      if ("error" in opts) return json(res, 400, opts);
      json(res, 200, await planTranslate(opts));
    },
  ],

  [
    /^\/jobs\/translate$/,
    "POST",
    async (req, res) => {
      if (refuseIfBusy(res)) return;
      const opts = parseTranslateOptions(await readJsonBody<{ lang?: string; scope?: string; only?: string }>(req));
      if ("error" in opts) return json(res, 400, opts);
      json(res, 202, jobs.start({ kind: "translate", run: (onProgress, signal) => runTranslate(opts, onProgress, signal) }));
    },
  ],

  [
    /^\/jobs\/([\w-]+)\/events$/,
    "GET",
    (req, res, [id]) => (remote(req, res) ? undefined : streamJob(res, id)),
  ],
  [
    /^\/jobs\/([\w-]+)\/cancel$/,
    "POST",
    (_req, res, [id]) => {
      const ok = jobs.cancel(id);
      json(res, ok ? 200 : 409, ok ? jobs.getJob(id) : { error: "Job is not running" });
    },
  ],

  [
    /^\/jobs\/([\w-]+)$/,
    "GET",
    (req, res, [id]) => {
      if (remote(req, res)) return;
      const record = jobs.getJob(id);
      record ? json(res, 200, record) : json(res, 404, { error: "No such job" });
    },
  ],
  ];
};
