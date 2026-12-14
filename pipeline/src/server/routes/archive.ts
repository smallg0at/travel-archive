/**
 * Reading the archive: the metadata the reader asks for, and the bytes behind
 * a thumbnail or a video.
 */

import { createReadStream } from "node:fs";
import type { ServerResponse } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { getCachedAccessToken } from "../../auth.js";
import { GraphError, fetchItemDownloadUrl } from "../../graph.js";
import { BOX, renderImageThumbnail, renderVideoPoster } from "../../localThumb.js";
import { invalidateLocalMediaCache, parseLocalPhotoId, resolveLocalPhotoFile } from "../../localMedia.js";
import { localMediaKind, localMediaMimeType } from "../../localMediaTypes.js";
import { parseByteRange } from "../byteRange.js";
import { SCREEN_CAPTIONS_FILE } from "../../screenCaptions.js";
import { readThumb, writeThumb } from "../../thumbStore.js";
import {
  emptyLocalTranslations,
  hasLocalShard,
  loadLocalIndex,
  loadLocalSearchIndex,
  loadLocalShard,
  loadLocalTranslations,
} from "../../localArchiveStore.js";
import type { ArchiveIndexFile, PhotoShard, SearchIndexFile, TranslationFile } from "@travel-archive/shared";
import { composeArchiveIndex, composePhotoShard, composeSearchIndex } from "../localArchiveView.js";
import { decodeSegment, json, sendJsonText, type Route } from "../http.js";
import {
  cachedResized,
  fetchAndCache,
  imageType,
  knownUnavailable,
  MAX_WIDTH,
  MIN_WIDTH,
  parseWidth,
  resized,
  ThumbUnavailable,
  WIDTH_LADDER,
  type ThumbSize,
} from "../media.js";
import { mirrorOrFetch, archiveStatus } from "../mirror.js";
import { redactShardForGuest } from "../shardView.js";
import { CONTENT_LANGUAGES } from "@travel-archive/shared";
import type { RouteContext } from "./context.js";

function noStore(res: ServerResponse): void {
  res.setHeader("Cache-Control", "no-store");
}

async function safeMirror(path: string): Promise<{ text: string | null; failed: boolean }> {
  try {
    return { text: await mirrorOrFetch(path), failed: false };
  } catch {
    return { text: null, failed: true };
  }
}

/** The routes, in the order they were written; the dispatcher keeps looking after a method mismatch. */
export const archiveRoutes = (ctx: RouteContext): Route[] => [
  [
    /^\/archive\/local\/view\/index$/,
    "GET",
    async (req, res) => {
      if (!ctx.access.isLocal(req)) return json(res, 404, { error: "No such route" });
      noStore(res);
      const mirror = await safeMirror("index.json");
      let cloud: ArchiveIndexFile | null = null;
      if (mirror.text) {
        try {
          cloud = JSON.parse(mirror.text) as ArchiveIndexFile;
        } catch {
          mirror.failed = true;
        }
      }
      let local: ArchiveIndexFile | null = null;
      let localFailed = false;
      try {
        local = await loadLocalIndex();
      } catch {
        localFailed = true;
      }
      if (mirror.failed) res.setHeader("X-OneDrive-Archive-State", "unavailable");
      if (localFailed) res.setHeader("X-Local-Archive-State", "unavailable");
      const hasLocalData = !!local && (local.months.length > 0 || local.sections.length > 0);
      if (!cloud && !hasLocalData) {
        return json(res, 404, { error: "No archive index" });
      }
      return json(res, 200, composeArchiveIndex(cloud, hasLocalData ? local : null));
    },
  ],
  [
    /^\/archive\/local\/view\/search$/,
    "GET",
    async (req, res) => {
      if (!ctx.access.isLocal(req)) return json(res, 404, { error: "No such route" });
      noStore(res);
      const mirror = await safeMirror("search.json");
      let cloud: SearchIndexFile | null = null;
      if (mirror.text) {
        try {
          cloud = JSON.parse(mirror.text) as SearchIndexFile;
        } catch {
          mirror.failed = true;
        }
      }
      let local: SearchIndexFile | null = null;
      let localFailed = false;
      try {
        local = await loadLocalSearchIndex();
      } catch {
        localFailed = true;
      }
      if (mirror.failed) res.setHeader("X-OneDrive-Archive-State", "unavailable");
      if (localFailed) res.setHeader("X-Local-Archive-State", "unavailable");
      const result = composeSearchIndex(cloud, local);
      if (!result) return json(res, 404, { error: "No search index" });
      return json(res, 200, result);
    },
  ],
  [
    /^\/archive\/local\/view\/shard\/(\d{4}-(?:0[1-9]|1[0-2]))$/,
    "GET",
    async (req, res, [month]) => {
      if (!ctx.access.isLocal(req)) return json(res, 404, { error: "No such route" });
      noStore(res);
      const mirror = await safeMirror(`photos/${month}.json`);
      let cloud: PhotoShard | null = null;
      if (mirror.text) {
        try {
          cloud = JSON.parse(mirror.text) as PhotoShard;
        } catch {
          mirror.failed = true;
        }
      }
      let index: ArchiveIndexFile | null = null;
      let localFailed = false;
      try {
        index = await loadLocalIndex();
      } catch {
        localFailed = true;
      }
      let local: PhotoShard | null = null;
      let localShardExists = false;
      try {
        localShardExists = await hasLocalShard(month);
        if (localShardExists) local = await loadLocalShard(month);
      } catch {
        localFailed = true;
        local = null;
      }
      if (index?.months.some((entry) => entry.month === month) && !localShardExists) localFailed = true;
      if (mirror.failed) res.setHeader("X-OneDrive-Archive-State", "unavailable");
      if (localFailed) res.setHeader("X-Local-Archive-State", "unavailable");
      if (!cloud && !local) return json(res, 404, { error: `No shard for ${month}` });
      let result: PhotoShard | null;
      try {
        result = composePhotoShard(month, cloud, local);
      } catch {
        return json(res, 500, { error: "Cannot compose this archive shard." });
      }
      if (!result) return json(res, 404, { error: `No shard for ${month}` });
      return json(res, 200, result);
    },
  ],
  [
    /^\/archive\/local\/view\/i18n\/([a-z]{2}(?:-[A-Za-z]{2,4})?)\/index$/,
    "GET",
    async (req, res, [lang]) => {
      if (!ctx.access.isLocal(req)) return json(res, 404, { error: "No such route" });
      noStore(res);
      if (!(CONTENT_LANGUAGES as readonly string[]).includes(lang)) return json(res, 404, { error: "No such language" });
      const mirror = await safeMirror(`i18n/${lang}/index.json`);
      let cloud: TranslationFile | null = null;
      if (mirror.text) {
        try {
          cloud = JSON.parse(mirror.text) as TranslationFile;
        } catch {
          mirror.failed = true;
        }
      }
      let local: TranslationFile;
      try {
        local = await loadLocalTranslations(lang, "index");
      } catch {
        local = emptyLocalTranslations(lang, "index");
        res.setHeader("X-Local-Archive-State", "unavailable");
      }
      if (mirror.failed) res.setHeader("X-OneDrive-Archive-State", "unavailable");
      return json(res, 200, { onedrive: cloud, local });
    },
  ],
  [
    /^\/archive\/local\/view\/i18n\/([a-z]{2}(?:-[A-Za-z]{2,4})?)\/shard\/(\d{4}-(?:0[1-9]|1[0-2]))$/,
    "GET",
    async (req, res, [lang, month]) => {
      if (!ctx.access.isLocal(req)) return json(res, 404, { error: "No such route" });
      noStore(res);
      if (!(CONTENT_LANGUAGES as readonly string[]).includes(lang)) return json(res, 404, { error: "No such language" });
      const mirror = await safeMirror(`i18n/${lang}/photos/${month}.json`);
      let cloud: TranslationFile | null = null;
      if (mirror.text) {
        try {
          cloud = JSON.parse(mirror.text) as TranslationFile;
        } catch {
          mirror.failed = true;
        }
      }
      let local: TranslationFile;
      try {
        local = await loadLocalTranslations(lang, month);
      } catch {
        local = emptyLocalTranslations(lang, month);
        res.setHeader("X-Local-Archive-State", "unavailable");
      }
      if (mirror.failed) res.setHeader("X-OneDrive-Archive-State", "unavailable");
      return json(res, 200, { onedrive: cloud, local });
    },
  ],
  [
    /^\/archive\/local\/index$/,
    "GET",
    async (req, res) => {
      if (!ctx.access.isLocal(req)) return json(res, 404, { error: "No such route" });
      noStore(res);
      return json(res, 200, await loadLocalIndex());
    },
  ],
  [
    /^\/archive\/local\/search$/,
    "GET",
    async (req, res) => {
      if (!ctx.access.isLocal(req)) return json(res, 404, { error: "No such route" });
      noStore(res);
      const file = await loadLocalSearchIndex();
      if (!file) return json(res, 404, { error: "No local search index" });
      return json(res, 200, file);
    },
  ],
  [
    /^\/archive\/local\/shard\/(\d{4}-(?:0[1-9]|1[0-2]))$/,
    "GET",
    async (req, res, [month]) => {
      if (!ctx.access.isLocal(req)) return json(res, 404, { error: "No such route" });
      noStore(res);
      return json(res, 200, await loadLocalShard(month));
    },
  ],
  /**
   * The archive metadata, from the local mirror.
   *
   * The app read `index.json` and every month shard straight from OneDrive on
   * every load — a **2.4MB** download for the index alone, measured between
   * 1,237ms and 3,289ms, and strictly blocking: the months a trip spans are
   * not known until it lands, so nothing else can even start.
   *
   * Every pipeline run already writes the identical content to `data/`, so the
   * bytes were sitting on the disk the whole time. Reading them locally is a
   * few milliseconds.
   *
   * Safe because the writer is singular: this server is the only thing that
   * ever writes the archive, and the phone is read-only by design. The mirror
   * can only be stale if the pipeline was run on a *different* machine, in
   * which case a `scan` here brings it back. The app still falls back to Graph
   * when no server is running, which is the phone's normal path.
   */
  [/^\/archive\/status$/, "GET", async (_req, res) => json(res, 200, await archiveStatus())],

  [
    /^\/archive\/index$/,
    "GET",
    async (_req, res) => {
      const body = await mirrorOrFetch("index.json");
      if (!body) return json(res, 404, { error: "No index.json, in the mirror or in OneDrive" });
      sendJsonText(res, body);
    },
  ],

  [
    /^\/archive\/search$/,
    "GET",
    async (_req, res) => {
      const body = await mirrorOrFetch("search.json");
      if (!body) return json(res, 404, { error: "No search.json, in the mirror or in OneDrive" });
      sendJsonText(res, body);
    },
  ],

  [
    /^\/archive\/home$/,
    "GET",
    async (_req, res) => {
      const body = await mirrorOrFetch("home.json");
      if (!body) return json(res, 404, { error: "No home.json, in the mirror or in OneDrive" });
      sendJsonText(res, body);
    },
  ],
  /**
   * The sealed screenshot descriptions, from the mirror.
   *
   * The same route as the other archive files, for the same reason: the file
   * the pipeline writes is on the disk, and asking OneDrive for it again costs
   * a round trip. What it carries is ciphertext — the page decrypts it, so the
   * plaintext never crosses this server.
   */
  [
    /^\/archive\/screens$/,
    "GET",
    async (_req, res) => {
      const body = await mirrorOrFetch(SCREEN_CAPTIONS_FILE);
      if (!body) return json(res, 404, { error: `No ${SCREEN_CAPTIONS_FILE}, in the mirror or in OneDrive` });
      sendJsonText(res, body);
    },
  ],

  [
    /^\/archive\/shard\/(\d{4}-\d{2})$/,
    "GET",
    async (req, res, [month]) => {
      const body = await mirrorOrFetch(`photos/${month}.json`);
      if (!body) return json(res, 404, { error: `No shard for ${month}, in the mirror or in OneDrive` });
      // The owner reads the shard unchanged; a reader on the network gets the
      // same photographs without the machine-written text about the withheld
      // ones — see shardView.ts for which fields and why.
      sendJsonText(res, ctx.access.isLocal(req) ? body : redactShardForGuest(body));
    },
  ],
  /**
   * The second language's files, from the mirror, for the same reason as the
   * two above. The language pattern admits only a code — no dots, no slashes —
   * so the path cannot be walked out of `i18n/`.
   */
  [
    /^\/archive\/i18n\/([a-z]{2}(?:-[A-Za-z]{2,4})?)\/index$/,
    "GET",
    async (_req, res, [lang]) => {
      const body = await mirrorOrFetch(`i18n/${lang}/index.json`);
      if (!body) return json(res, 404, { error: `No ${lang} text, in the mirror or in OneDrive` });
      sendJsonText(res, body);
    },
  ],

  [
    /^\/archive\/i18n\/([a-z]{2}(?:-[A-Za-z]{2,4})?)\/shard\/(\d{4}-\d{2})$/,
    "GET",
    async (_req, res, [lang, month]) => {
      const body = await mirrorOrFetch(`i18n/${lang}/photos/${month}.json`);
      if (!body) return json(res, 404, { error: `No ${lang} captions for ${month}, in the mirror or in OneDrive` });
      sendJsonText(res, body);
    },
  ],
  /**
   * What this server knows about one thumbnail, without going to OneDrive.
   *
   * The app asks after an `<img>` errors: an image element reports only "this
   * failed", and the two answers a reader needs — "no preview exists" and
   * "OneDrive would not answer" — are indistinguishable from it.
   */
  [
    /^\/thumb\/state\/(medium|large|full)\/(.+)$/,
    "GET",
    async (_req, res, [size, encodedId]) => {
      const itemId = decodeURIComponent(encodedId);
      json(res, 200, { state: knownUnavailable(size as ThumbSize, itemId) ? "unavailable" : "unknown" });
    },
  ],
  /**
   * A thumbnail, from disk when it has been fetched before.
   *
   * The app used to mint a short-lived CDN link per image through a Graph
   * `$batch` and cache the bytes in IndexedDB. That is per-browser, vanishes
   * when a privacy-minded browser clears site data, and degrades silently when
   * it does. Serving from here instead makes the cache shared, durable and
   * independent of the browser.
   *
   * The URL is keyed on the item id and never changes, which is what lets it
   * be marked immutable — the CDN links it replaces were different every time,
   * so ordinary HTTP caching could never help. A cached image therefore costs
   * neither a Graph call nor a request to this server.
   *
   * `?w=1920` asks for that size instead of the rendition's own: the `large`
   * rendition is 800px and an original is 4–6MB, and neither is what a caller
   * laying a photo into a 1080p timeline wants. The resized copy is cached
   * beside the size it came from, so the second request for it is a disk read.
   * A width beyond the source's own is not enlarged.
   */
  [
    /^\/thumb\/(medium|large|full)\/(.+)$/,
    "GET",
    async (req, res, [size, encodedId]) => {
      const itemId = decodeSegment(encodedId);
      if (!itemId) return json(res, 404, { error: "No such photo" });
      const localId = parseLocalPhotoId(itemId);
      if (localId.kind !== "not-local" && !ctx.access.isLocal(req)) return json(res, 404, { error: "No such photo" });
      if (localId.kind === "invalid") return json(res, 404, { error: "No such photo" });
      if (localId.kind === "local" && size === "full" && localMediaKind(localId.relativePath) === "video") {
        return json(res, 404, { error: "Use the video route for local video" });
      }

      /**
       * A bad `?w=` is refused, not ignored.
       *
       * Ignoring it would answer `?w=abc` with the full-size original, and a
       * caller has no way to tell that from success — it asked for a smaller
       * picture and got bytes. Naming the range and the ladder in the 400 also
       * saves the next caller from guessing what is accepted.
       */
      const want = parseWidth(new URL(req.url ?? "/", "http://localhost").searchParams.get("w"));
      if (want.kind === "invalid") {
        return json(res, 400, {
          error: want.reason,
          accepted: `${MIN_WIDTH}..${MAX_WIDTH}, rounded up to the nearest of ${WIDTH_LADDER.join(", ")}`,
        });
      }
      const requestedWidth = want.kind === "width" ? want.width : null;

      const sendImage = (
        bytes: Buffer,
        actualWidth?: number,
        opts: { cacheControl?: string; contentType?: string } = {},
      ) => {
        if (actualWidth !== undefined) {
          // What the file actually is, which is not always what was asked for:
          // nothing is enlarged, so a 1920 request on an 800px source answers
          // 800. A caller that asked for a width and got one is entitled to know
          // it was honoured; a caller that asked and silently got less would
          // only find out by decoding the image.
          res.setHeader("X-Image-Width", String(actualWidth));
          // The app reads this in a browser, where a custom header is invisible
          // to `fetch()` unless it is named here.
          res.setHeader("Access-Control-Expose-Headers", "X-Image-Width");
        }
        res.writeHead(200, {
          "Content-Type": opts.contentType ?? imageType(bytes),
          "Content-Length": bytes.length,
          // No CORS header here: cors() has already set it with setHeader, and
          // headers passed to writeHead take precedence — repeating it would
          // overwrite a correct origin with an empty one.
          //
          // `public` only when the archive is open at all. With a password set
          // this response was authorised by a cookie, and a shared cache must
          // not be allowed to hand it to someone else; `private` keeps the
          // browser's own cache, which is where the speed came from anyway.
          "Cache-Control":
            opts.cacheControl ??
            (ctx.access.gated ? "private, max-age=31536000, immutable" : "public, max-age=31536000, immutable"),
        });
        res.end(bytes);
      };

      // A hit on disk is answered before the limiter, variant or not: the
      // limiter guards Graph and the CPU, and a file already there costs
      // neither. Looping the variant through `resized()` here instead (as this
      // did at first) charged a token for a request that never left the machine
      // — invisible on loopback, which is not limited, and a spurious 429 on a
      // phone.
      if (requestedWidth === null) {
        const cached = await readThumb(size as ThumbSize, itemId);
        if (cached) {
          return sendImage(
            cached,
            undefined,
            localId.kind === "local"
              ? {
                  cacheControl: "no-store",
                  ...(size === "full" ? { contentType: localMediaMimeType(localId.relativePath) } : {}),
                }
              : {},
          );
        }
      } else {
        const hit = await cachedResized(size as ThumbSize, itemId, requestedWidth);
        if (hit) {
          return sendImage(hit.bytes, hit.width, localId.kind === "local" ? { cacheControl: "no-store" } : {});
        }
      }

      if (localId.kind === "local") {
        let bytes = await readThumb(size as ThumbSize, itemId);
        let contentType: string | undefined;
        if (!bytes) {
          const local = await resolveLocalPhotoFile(itemId);
          if (local.kind === "offline") {
            return json(res, 409, {
              error: "local-source-offline",
              label: local.label,
              reason: local.reason,
            });
          }
          if (local.kind === "missing") return json(res, 404, { error: "No such local photo" });
          if (local.kind === "invalid") return json(res, 404, { error: "No such local photo" });
          if (local.kind !== "file") return json(res, 404, { error: "No such local photo" });
          if (size === "full") {
            if (local.mediaKind === "video") return json(res, 404, { error: "Use the video route for local video" });
            try {
              bytes = await readFile(local.path);
              contentType = localMediaMimeType(local.relativePath);
            } catch (error) {
              if (["ENOENT", "ENODEV", "EIO"].includes((error as NodeJS.ErrnoException).code ?? "")) {
                invalidateLocalMediaCache();
                return json(res, 409, { error: "local-source-offline", label: local.label });
              }
              throw error;
            }
          } else if (local.mediaKind === "video") {
            bytes = await renderVideoPoster(local.path, BOX[size as "medium" | "large"]);
          } else {
            const original = await readFile(local.path);
            bytes = await renderImageThumbnail(original, BOX[size as "medium" | "large"]);
          }
          if (!bytes) return json(res, 404, { error: "No local preview for this media" });
          await writeThumb(size as ThumbSize, itemId, bytes);
        }

        if (requestedWidth !== null) {
          const made = await resized(size as ThumbSize, itemId, requestedWidth);
          if (!made) return json(res, 404, { error: "No local image for that item" });
          return sendImage(made.bytes, made.width, { cacheControl: "no-store" });
        }
        return sendImage(bytes, undefined, {
          cacheControl: "no-store",
          ...(contentType ? { contentType } : {}),
        });
      }

      // Only a miss costs a Graph request and a disk write. Loopback is the
      // owner's own machine and is not limited.
      if (!ctx.access.isLocal(req) && !ctx.thumbLimiter.take(req.socket.remoteAddress ?? "unknown")) {
        res.setHeader("Retry-After", "1");
        return json(res, 429, { error: "Too many thumbnails at once; slow down." });
      }

      let bytes: Buffer | null;
      try {
        if (requestedWidth !== null) {
          const made = await resized(size as ThumbSize, itemId, requestedWidth);
          if (!made) return json(res, 404, { error: "No image for that item, or not signed in" });
          return sendImage(made.bytes, made.width);
        }
        bytes = await fetchAndCache(size as ThumbSize, itemId);
      } catch (err) {
        // "That item does not exist" is the archive's answer, not the server
        // breaking. The generic handler maps anything else to 500, which told
        // the reader a ghost month's worth of ids (TODO, #12) was a server
        // fault, and 500 is not the status the app reads as "no preview".
        if (err instanceof GraphError && err.status === 404) {
          return json(res, 404, { error: "No such item, or not signed in" });
        }
        // The content backend is refusing reads, or too slow to answer. Not a
        // missing photo and not a broken server: a separate answer so the app
        // can say "OneDrive is having trouble" instead of drawing nothing.
        if (err instanceof ThumbUnavailable) {
          res.setHeader("Retry-After", "60");
          return json(res, 503, { error: "content-unavailable", reason: err.reason });
        }
        throw err;
      }
      if (!bytes) return json(res, 404, { error: "No image for that item, or not signed in" });
      sendImage(bytes);
    },
  ],
  /**
   * A video, streamed. The app points a `<video>` at this, and its range
   * requests are redirected to OneDrive — so only the part being watched
   * crosses the wire, the difference between a few MB and a 382MB original. A
   * 302 rather than a proxy because the pre-authenticated CDN URL already
   * speaks Range; this server never touches the bytes.
   */
  [
    /^\/video\/(.+)$/,
    "GET",
    async (req, res, [encodedId]) => {
      // A remote reader does not get video. It is the one route that hands out a
      // pre-authenticated OneDrive URL rather than fetching the bytes itself, so
      // the traffic is the owner's and the URL is a capability for anyone who
      // sees it; and the app hides its own video affordances on a remote
      // connection to match. Nothing here is worth that.
      if (!ctx.access.isLocal(req)) return json(res, 404, { error: "No such route" });
      const itemId = decodeSegment(encodedId);
      if (!itemId) return json(res, 404, { error: "No such route" });
      const localId = parseLocalPhotoId(itemId);
      if (localId.kind === "invalid") return json(res, 404, { error: "No such route" });
      if (localId.kind === "local") {
        if (localMediaKind(localId.relativePath) !== "video") return json(res, 404, { error: "No local video" });
        const local = await resolveLocalPhotoFile(itemId);
        if (local.kind === "offline") {
          return json(res, 409, { error: "local-source-offline", label: local.label, reason: local.reason });
        }
        if (local.kind !== "file" || local.mediaKind !== "video") {
          return json(res, 404, { error: "No local video" });
        }

        let sizeBytes: number;
        try {
          sizeBytes = (await stat(local.path)).size;
        } catch (error) {
          if (["ENOENT", "ENODEV", "EIO"].includes((error as NodeJS.ErrnoException).code ?? "")) {
            invalidateLocalMediaCache();
            return json(res, 409, { error: "local-source-offline", label: local.label });
          }
          throw error;
        }
        const range = parseByteRange(typeof req.headers.range === "string" ? req.headers.range : undefined, sizeBytes);
        if (range.kind === "invalid") {
          res.writeHead(416, {
            "Accept-Ranges": "bytes",
            "Content-Range": `bytes */${sizeBytes}`,
            "Cache-Control": "no-store",
          });
          res.end();
          return;
        }

        const partial = range.kind === "range";
        const start = partial ? range.range.start : 0;
        const end = partial ? range.range.end : sizeBytes - 1;
        const stream = createReadStream(local.path, partial ? { start, end } : undefined);
        stream.once("error", (error) => {
          invalidateLocalMediaCache();
          if (!res.headersSent) json(res, 409, { error: "local-source-offline", label: local.label });
          else res.destroy(error);
        });
        res.writeHead(partial ? 206 : 200, {
          "Content-Type": localMediaMimeType(local.relativePath),
          "Content-Length": partial ? range.range.length : sizeBytes,
          "Accept-Ranges": "bytes",
          "Cache-Control": "no-store",
          ...(partial ? { "Content-Range": `bytes ${start}-${end}/${sizeBytes}` } : {}),
        });
        stream.pipe(res);
        return;
      }

      const token = await getCachedAccessToken();
      if (!token) return json(res, 404, { error: "Not signed in" });
      const url = await fetchItemDownloadUrl(token, itemId);
      if (!url) return json(res, 404, { error: "No video for that item" });
      res.writeHead(302, { Location: url, "Cache-Control": "no-store" });
      res.end();
    },
  ],
];
