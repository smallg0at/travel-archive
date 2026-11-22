/**
 * Thumbnail bytes: the in-flight map, the disk cache, and warming.
 *
 * Extracted from `serve.ts` — the memory here is process-wide state
 * (`inFlight`, `warming`, `warmGeneration`) rather than request-local, which is
 * easier to reason about in a module that does nothing else.
 */

import { readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import sharp from "sharp";
import { getCachedAccessToken } from "../auth.js";
import { downloadPhotoBuffer, downloadThumbnailBuffer, GraphError } from "../graph.js";
import { dataFile } from "../paths.js";
import { readThumb, thumbSize, writeThumb, type ThumbSize } from "../thumbStore.js";

/** The sizes the cache holds — re-exported so routes can name one. */
export type { ThumbSize };

/**
 * Fetches one image and caches it, collapsing concurrent requests for the same
 * one.
 *
 * Without this, a browser asking for the same thumbnail twice — easy during a
 * fast scroll, and certain once warming runs alongside rendering — makes two
 * Graph round trips for bytes that are about to be identical.
 */
const inFlight = new Map<string, Promise<Buffer | null>>();

/**
 * Only the most recent warm run may continue.
 *
 * Warming competes with the app's own Graph calls — the month shards it needs
 * before it can render anything at all — and measurably so: with a previous
 * run still going, loading a trip took 5,745ms of shard fetches against
 * 4,021ms with the warm loop dead, one shard inflating from 1,335ms to
 * 3,313ms. A reload should supersede whatever the last page load started
 * rather than adding to it.
 */
let warmGeneration = 0;

/**
 * What the latest `/thumb/warm` is doing, for `/health` — the app's Activity
 * page shows it. Warming is not a job (it does not take the archive lock and
 * must not block one), so it has no record of its own; each request replaces
 * this, as it replaces the work.
 */
export interface Warming {
  size: ThumbSize;
  total: number;
  done: number;
  failed: number;
  startedAt: string;
  finishedAt: string | null;
}
let warming: Warming | null = null;
/** How long a finished warm stays in `/health`, so a page polling every 15 s still sees how it ended. */
const WARMING_SHOWN_FOR_MS = 10 * 60_000;

export function warmingStatus(): Warming | null {
  if (warming?.finishedAt && Date.now() - Date.parse(warming.finishedAt) > WARMING_SHOWN_FOR_MS) return null;
  return warming;
}

/** How long a failed fetch is remembered, so one dead id cannot cost every request. */
const UNAVAILABLE_MS = 60_000;

/**
 * The most a single cache miss may cost the caller. Warming and rendering both
 * sit behind this, and a content backend that answers slowly is worse than one
 * that answers "no": 2026-11-13 saw one thumbnail take 104 seconds before
 * failing.
 */
const FETCH_BUDGET_MS = 15_000;

/** Thrown when the bytes cannot be had right now — not when the item is gone. */
export class ThumbUnavailable extends Error {
  constructor(
    readonly itemId: string,
    readonly reason: "timeout" | "failed",
  ) {
    super(
      reason === "timeout"
        ? `Gave up waiting for ${itemId} after ${FETCH_BUDGET_MS}ms`
        : `No bytes for ${itemId}; the content backend refused the request`,
    );
  }
}

/** Keys whose last fetch failed, and when to try again. */
const unavailable = new Map<string, number>();

/**
 * When a thumbnail fetch last failed for a reason the far end owns.
 *
 * A plain flag was wrong: 250 good images finish loading around the handful
 * that fail, and every success cleared it — the banner appeared for half a
 * second and vanished (reported within minutes). Failures are remembered for a
 * while instead, so the strip stays readable; a couple of quiet minutes is the
 * signal that the far end is back.
 */
let lastUnavailableAt = 0;
const UNAVAILABLE_WINDOW_MS = 120_000;

export function contentState(): "ok" | "unavailable" {
  return Date.now() - lastUnavailableAt < UNAVAILABLE_WINDOW_MS ? "unavailable" : "ok";
}

/**
 * What is known about one id right now, without fetching it.
 *
 * "unavailable" means the last attempt failed for a reason the far end owns;
 * anything else is either cached or unknown to this server. The app asks after
 * an `<img>` fails, because an image element cannot read a status code and the
 * difference between "this photo has no preview" and "OneDrive would not answer"
 * is exactly what the reader needs to see.
 */
export function knownUnavailable(size: ThumbSize, itemId: string): boolean {
  const until = unavailable.get(`${size}:${itemId}`);
  return until !== undefined && until > Date.now();
}

export function fetchAndCache(size: ThumbSize, itemId: string): Promise<Buffer | null> {
  const key = `${size}:${itemId}`;
  const existing = inFlight.get(key);
  if (existing) return existing;

  // Circuit breaker. When the far end is down it is down for minutes, not for
  // one photo — on 2026-11-13 SharePoint answered 504 after 30 seconds to every
  // content read, so a 4-wide warm batch sat on 4 sockets for ~190 s each
  // (5 attempts × 30 s + backoff) while every caller waited behind them. While
  // the last failure is recent, answer immediately instead: the app then shows
  // its "OneDrive is not returning photos" state at once, which is the truth,
  // and nothing spends a socket learning it again.
  if (contentState() === "unavailable") return Promise.reject(new ThumbUnavailable(itemId, "failed"));

  const until = unavailable.get(key);
  if (until !== undefined) {
    if (until > Date.now()) return Promise.reject(new ThumbUnavailable(itemId, "failed"));
    unavailable.delete(key);
  }

  let timer: NodeJS.Timeout | undefined;
  const work = (async () => {
    const token = await getCachedAccessToken();
    if (!token) return null;
    const bytes =
      size === "full"
        ? await downloadPhotoBuffer(token, itemId)
        : await downloadThumbnailBuffer(token, itemId, size);
    if (bytes) await writeThumb(size, itemId, bytes);
    return bytes;
  })().finally(() => {
    clearTimeout(timer);
    inFlight.delete(key);
  });

  // The budget is a race, not a cancel: the fetch below is already in a socket
  // and nobody can abort it here, but the caller must not wait for it either.
  const budgeted = Promise.race([
    work,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new ThumbUnavailable(itemId, "timeout")), FETCH_BUDGET_MS);
      timer.unref?.();
    }),
  ]).catch((err: unknown) => {
    // Not every failure is the far end's. A 404 (no such item / no thumbnail)
    // or a 400 is the archive's own answer, and the honest reply is "this photo
    // has no preview" — the slash, not the network-failure icon. Marking those
    // as unavailable also tripped the breaker for a fact about the archive.
    if (err instanceof GraphError && (err.status === 404 || err.status === 400 || err.status === 406)) {
      return null;
    }
    unavailable.set(key, Date.now() + UNAVAILABLE_MS);
    lastUnavailableAt = Date.now();
    throw err instanceof ThumbUnavailable ? err : new ThumbUnavailable(itemId, "failed");
  });

  inFlight.set(key, budgeted);
  return budgeted;
}

/** Deletes cached files of these sizes, skipping anything pinned. */
export async function clearCache(sizes: ThumbSize[], keep: Set<string>): Promise<number> {
  let removed = 0;
  for (const size of sizes) {
    const dir = dataFile(`thumbs/${size}`);
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      const path = join(dir, name);
      if (keep.has(path)) continue;
      try {
        await unlink(path);
        removed++;
      } catch {
        /* already gone */
      }
    }
  }
  return removed;
}

/** JPEG and PNG are the only things this library holds; sniffed, not assumed. */
export function imageType(bytes: Buffer): string {
  if (bytes[0] === 0x89 && bytes[1] === 0x50) return "image/png";
  return "image/jpeg";
}

/**
 * The widths a caller may ask for, and the words used to refuse a bad one.
 *
 * A ladder rather than "any number between 160 and 4096": the width is part of
 * the cache key, so `?w=1919` next to `?w=1920` would otherwise be two resizes
 * and two files for one picture nobody can tell apart. A request is rounded *up*
 * to the next rung, which is the direction that never loses detail.
 *
 * `160` is the smallest thing still worth looking at and `4096` the largest
 * original this library holds. Nothing is enlarged beyond its source: a 1920
 * request on an 800px file answers 800, and says so in `X-Image-Width` rather
 * than pretending the ceiling did not apply.
 */
export const MIN_WIDTH = 160;
export const MAX_WIDTH = 4096;
export const WIDTH_LADDER: readonly number[] = [160, 240, 320, 480, 640, 800, 960, 1280, 1920, 2560, 3200, 4096];

/**
 * What `?w=` asked for, including the ways it can be wrong.
 *
 * Three outcomes rather than "a number or nothing", because "nothing" and
 * "garbage" are different answers: a caller that sent `?w=abc` and got the 6MB
 * original back would reasonably conclude the parameter worked, which is the
 * class of quiet wrong answer this codebase refuses.
 */
export type WidthRequest =
  | { kind: "none" }
  | { kind: "width"; width: number }
  | { kind: "invalid"; reason: string };

/**
 * The rung a requested width lands on, computed one way for every caller.
 *
 * `parseWidth()` is the door the HTTP route goes through, but `resized()` is a
 * function other code may call directly — a prefetch or a warm-up loop would
 * otherwise be free to put `.w1919.bin` on disk next to `.w1920.bin`, which is
 * exactly the pair the ladder exists to prevent. Snapping here as well makes the
 * rule a property of the cache rather than of one caller's discipline.
 *
 * A non-finite width is refused rather than clamped. Clamping would turn a bug in
 * a prefetch - a division that produced `NaN`, a filter that produced `Infinity` -
 * into a 4096px encode, the most expensive rung there is, and the caller would
 * never learn it asked for nothing sensible. `parseWidth()` rejects such input at
 * the HTTP door, so this only fires for direct callers.
 */
export function snapWidth(width: number): number {
  if (!Number.isFinite(width)) throw new RangeError(`width must be a finite number, got ${width}`);
  const n = Math.ceil(width);
  if (n <= MIN_WIDTH) return MIN_WIDTH;
  return WIDTH_LADDER.find((w) => w >= n) ?? MAX_WIDTH;
}

export function parseWidth(raw: string | null | undefined): WidthRequest {
  if (raw === null || raw === undefined) return { kind: "none" };
  const text = raw.trim();
  if (text === "") return { kind: "invalid", reason: "?w= is empty" };
  if (!/^\d+$/.test(text)) return { kind: "invalid", reason: `?w=${text} is not a whole number of pixels` };
  const n = Number(text);
  if (n < MIN_WIDTH) return { kind: "invalid", reason: `?w=${text} is below the smallest width, ${MIN_WIDTH}` };
  if (n > MAX_WIDTH) return { kind: "invalid", reason: `?w=${text} is above the largest width, ${MAX_WIDTH}` };
  return { kind: "width", width: snapWidth(n) };
}

/** A resized image and the width it actually came out at. */
export interface ResizedImage {
  bytes: Buffer;
  width: number;
}

/**
 * A variant that is already on disk, with the width it really has.
 *
 * Separated from `resized()` so the route can answer a repeated request without
 * spending a rate-limit token: the limiter exists to protect Graph and the CPU,
 * and a file that is already there costs neither. `resized()` calls this first
 * as well, so the two paths cannot drift apart.
 *
 * The width is read from the JPEG header rather than taken from the argument:
 * `withoutEnlargement` means the file may be narrower than was asked for, and a
 * caller echoing the request back as the answer would be lying quietly.
 */
export async function cachedResized(
  size: ThumbSize,
  itemId: string,
  width: number,
): Promise<ResizedImage | null> {
  const cached = await readThumb(size, itemId, width);
  if (!cached) return null;
  const meta = await sharp(cached).metadata();
  return { bytes: cached, width: meta.width ?? width };
}

/**
 * One image at a chosen width, cached as its own variant.
 *
 * The reason this exists: an original is ~4–6MB and a `large` is 800px, so a
 * caller that wanted a 1920px picture to lay into a timeline had no answer
 * between "download 6MB" and "upscale a thumbnail". The lightbox wanted the
 * same thing for a different reason — filling a 4K screen from an 800px
 * rendition looks like a soft photo rather than a small one.
 *
 * `rotate()` first, because phone photos carry the orientation in EXIF and
 * resizing the un-rotated pixels makes a portrait picture come out sideways.
 * JPEG at 82 rather than "whatever the source was": the variant is a working
 * copy, and a 1920 PNG would be larger than the original it came from.
 *
 * The returned width is read back from the image, not assumed: `withoutEnlargement`
 * means a request for 1920 on an 800px source answers 800, and the caller is
 * told that rather than left to discover it by measuring.
 */
export async function resized(size: ThumbSize, itemId: string, width: number): Promise<ResizedImage | null> {
  // Snapped here too, not only in `parseWidth()`: a caller that arrives with 1919
  // must not put `.w1919.bin` beside `.w1920.bin` for one picture.
  width = snapWidth(width);
  const cached = await cachedResized(size, itemId, width);
  if (cached) return cached;

  const source = (await readThumb(size, itemId)) ?? (await fetchAndCache(size, itemId));
  if (!source) return null;

  /**
   * The target is not wider than the source, so the source's own bytes *are* the
   * answer: `withoutEnlargement` would give the same pixels at JPEG 82, i.e. a
   * second, slightly worse copy. Answering with the source also makes `?w=4096`
   * on an 800px rendition byte-identical to that rendition, which is a property a
   * caller can check.
   *
   * Nothing is written to the variant store here, on purpose. The bytes are the
   * source's, so caching them under the requested width would put an 800px file
   * behind `.w960.bin`, `.w1280.bin`, `.w4096.bin` … one copy per rung at or
   * above the source, and `variants.count` would claim six different pictures.
   * Re-deriving the answer next time costs a source cache read plus a
   * `metadata()` call, which is cheaper than any of those copies.
   *
   * Skipped when the picture carries an EXIF orientation: the shortcut would
   * copy the file as stored, and the width reported here is the upright one.
   */
  const meta = await sharp(source).metadata();
  const orientation = meta.orientation ?? 1;
  if (meta.width !== undefined && orientation === 1 && meta.width <= width) {
    return { bytes: source, width: meta.width };
  }

  // `resolveWithObject` rather than a second metadata() call: the encoder
  // already knows the width it produced.
  const { data, info } = await sharp(source)
    .rotate()
    // Flattened onto white because the variant is a JPEG and JPEG has no alpha:
    // without this a transparent PNG screenshot comes out on black, which looks
    // like a broken photograph rather than a converted one. No-op when there is
    // no alpha channel.
    .flatten({ background: "#ffffff" })
    .resize({ width, withoutEnlargement: true })
    .jpeg({ quality: 82, chromaSubsampling: "4:2:0" })
    .toBuffer({ resolveWithObject: true });
  await writeThumb(size, itemId, data, width);
  return { bytes: data, width: info.width };
}

/**
 * Starts warming the ids that are not on disk yet, and answers immediately.
 *
 * A cold thumbnail costs a Graph round trip — ~2.7s — and a browser will only
 * hold about six connections to one host on HTTP/1.1, so 169 requests issued
 * during one fast scroll took 28 seconds to drain, with a p90 of 22s. The
 * server itself is not the constraint: 30 requests fired straight at it
 * finished in 2.2s, 13.6 per second. So the answer is not faster requests but
 * earlier ones.
 *
 * Concurrency 4, not 8: this runs while the user is browsing, and the thing it
 * competes with is the app's own Graph traffic, so being greedy here slows down
 * the very load it is meant to help.
 */
export async function beginWarm(
  size: ThumbSize,
  ids: string[],
): Promise<{ requested: number; alreadyCached: number; warming: number }> {
  const missing: string[] = [];
  for (const id of ids) if ((await thumbSize(size, id)) === null) missing.push(id);

  const answer = { requested: ids.length, alreadyCached: ids.length - missing.length, warming: missing.length };

  const generation = ++warmGeneration;
  if (missing.length === 0) return answer;

  const record: Warming = {
    size,
    total: missing.length,
    done: 0,
    failed: 0,
    startedAt: new Date().toISOString(),
    finishedAt: null,
  };
  warming = record;
  void (async () => {
    let next = 0;
    const worker = async () => {
      while (next < missing.length && generation === warmGeneration) {
        const id = missing[next++];
        const bytes = await fetchAndCache(size, id).catch(() => null);
        if (bytes) record.done++;
        else record.failed++;
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, missing.length) }, worker));
    record.finishedAt = new Date().toISOString();
  })();
  return answer;
}
