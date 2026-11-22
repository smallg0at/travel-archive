import { mkdtemp, readdir, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * `?w=`: the ladder, the refusals, the variant cache, and the two things it
 * must never do — enlarge a picture, or charge the rate limiter for a file that
 * is already on disk.
 *
 * Modules are imported dynamically because `env.ts` reads `AZURE_CLIENT_ID` at
 * load time and `paths.ts` reads `ARCHIVE_HOME`: both have to be set before the
 * import, and a static import would run first. Nothing here reaches Graph or
 * OneDrive, so a placeholder client id is the honest thing to pass.
 */

let tmp: string;
let media: typeof import("../src/server/media.js");
let store: typeof import("../src/thumbStore.js");
let server: Server;
let base: string;
/** How many times the limiter was asked for a token. */
const limiter = { takes: 0 };

async function jpeg(width: number, height: number, orientation?: number): Promise<Buffer> {
  let image = sharp({
    create: { width, height, channels: 3, background: { r: 30, g: 90, b: 150 } },
  }).jpeg({ quality: 90 });
  if (orientation !== undefined) image = image.withMetadata({ orientation });
  return image.toBuffer();
}

beforeAll(async () => {
  tmp = await mkdtemp(join(tmpdir(), "thumb-width-"));
  process.env.ARCHIVE_HOME = tmp;
  process.env.AZURE_CLIENT_ID = "00000000-0000-0000-0000-000000000000";

  media = await import("../src/server/media.js");
  store = await import("../src/thumbStore.js");
  const { archiveRoutes } = await import("../src/server/routes/archive.js");

  // The parts of the context this route touches. `isLocal` is false so the
  // limiter actually applies — on loopback it never would, which is why the
  // double-charge this test forbids went unnoticed.
  const ctx = {
    access: { isLocal: () => false, gated: false },
    thumbLimiter: {
      take: () => {
        limiter.takes += 1;
        return true;
      },
    },
  } as unknown as Parameters<typeof archiveRoutes>[0];

  const routes = archiveRoutes(ctx);
  server = createServer(async (req, res) => {
    // The dispatcher matches on the path: `.+` in the thumb pattern would
    // otherwise swallow `?w=960` into the item id, and the test would be
    // checking a URL the server never serves.
    const path = (req.url ?? "/").split("?")[0];
    for (const [pattern, method, handler] of routes) {
      if (method !== req.method) continue;
      const match = pattern.exec(path);
      if (!match) continue;
      await handler(req, res, match.slice(1));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  base = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(tmp, { recursive: true, force: true });
});

describe("parseWidth", () => {
  it("rounds up to the ladder, never down", () => {
    // Up rather than down because down is the direction that loses detail, and
    // the ladder is what keeps `1919` and `1920` from being two files.
    const cases: [string, number][] = [
      ["160", 160],
      ["161", 240],
      ["801", 960],
      ["1919", 1920],
      ["1920", 1920],
      ["4096", 4096],
    ];
    for (const [raw, width] of cases) expect(media.parseWidth(raw)).toEqual({ kind: "width", width });
  });

  it("refuses what it cannot honour, and says why", () => {
    for (const raw of ["", "abc", "159", "4097", "99999", "1920px", "-100", "1920.4", "0", "1e3"]) {
      const answer = media.parseWidth(raw);
      expect(answer.kind).toBe("invalid");
      if (answer.kind === "invalid") expect(answer.reason.length).toBeGreaterThan(10);
    }
    expect(media.parseWidth(null)).toEqual({ kind: "none" });
    // A fractional width is the interesting refusal: `1920.4` is obviously a
    // width somebody meant, and rounding it silently would make the cache key
    // depend on how the caller phrased it.
    expect(media.parseWidth("1920.4")).toEqual({
      kind: "invalid",
      reason: "?w=1920.4 is not a whole number of pixels",
    });
  });
});

describe("?w= over HTTP", () => {
  it("answers 400 for a width it will not resize to", async () => {
    await store.writeThumb("full", "ITEM!bad", await jpeg(400, 200));
    store.invalidateCacheStats();

    const res = await fetch(`${base}/thumb/full/${encodeURIComponent("ITEM!bad")}?w=abc`);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; accepted: string };
    expect(body.error).toContain("not a whole number");
    // The range and the ladder are in the answer so the next caller does not
    // have to guess what is accepted.
    expect(body.accepted).toContain("160..4096");
    expect(body.accepted).toContain("1920");
  });

  it("serves a cached variant without spending a rate-limit token", async () => {
    // A source wider than the ask produces a real variant, and that variant is
    // what later requests must be answered from. (An 800px source asked for 960
    // takes the no-enlargement shortcut instead, which deliberately caches
    // nothing — see the `resized` tests below.)
    await store.writeThumb("full", "ITEM!hit", await jpeg(1600, 1200));

    // First ask: no variant yet, so it may cost a token and it writes the file.
    const first = await fetch(`${base}/thumb/full/${encodeURIComponent("ITEM!hit")}?w=800`);
    expect(first.status).toBe(200);
    expect(first.headers.get("x-image-width")).toBe("800");
    const made = Buffer.from(await first.arrayBuffer());

    const before = limiter.takes;
    const res = await fetch(`${base}/thumb/full/${encodeURIComponent("ITEM!hit")}?w=800`);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-image-width")).toBe("800");
    // Named so a browser's `fetch()` can read it at all; without this the header
    // exists on the wire and is invisible to the only caller that matters.
    expect(res.headers.get("access-control-expose-headers")).toContain("X-Image-Width");
    expect(Buffer.from(await res.arrayBuffer()).equals(made)).toBe(true);
    // The limiter guards Graph and the CPU. A file that is already on disk costs
    // neither, so a phone polling the same URL must not be throttled for it.
    expect(limiter.takes).toBe(before);
  });

  it("answers a plain request with no width header", async () => {
    // The rendition path is unchanged: no `?w=` means no `X-Image-Width`, and a
    // caller must be able to tell the two answers apart.
    await store.writeThumb("full", "ITEM!plain", await jpeg(1600, 1200));
    const before = limiter.takes;
    const res = await fetch(`${base}/thumb/full/${encodeURIComponent("ITEM!plain")}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-image-width")).toBeNull();
    expect(Buffer.from(await res.arrayBuffer()).length).toBeGreaterThan(0);
    expect(limiter.takes).toBe(before);
  });

  it("keeps hitting the same cached variant without ever charging the limiter", async () => {
    // The acceptance shape from review: twenty requests for one cached width, and
    // the limiter must not see the second one as a miss.
    await store.writeThumb("full", "ITEM!poll", await jpeg(1200, 900), 1280);
    const before = limiter.takes;
    for (let i = 0; i < 20; i += 1) {
      const res = await fetch(`${base}/thumb/full/${encodeURIComponent("ITEM!poll")}?w=1280`);
      expect(res.status).toBe(200);
    }
    expect(limiter.takes).toBe(before);
  });

  it("makes one file for two pronunciations of the same width", async () => {
    // `1919` and `1920` are the same answer to any reader and to any encoder;
    // two files for them would be two encodings of one picture, and there would
    // be no way afterwards to know which was which. Same for `161`/`240`.
    await store.writeThumb("full", "ITEM!ladder", await jpeg(2400, 1600));
    const count = (suffix: string) =>
      readdir(join(tmp, "data", "thumbs", "full")).then((names) => names.filter((n) => n.endsWith(suffix)).length);

    const beforeFiles = await count(".w1920.bin");
    for (const w of ["1919", "1920"]) {
      const res = await fetch(`${base}/thumb/full/${encodeURIComponent("ITEM!ladder")}?w=${w}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("x-image-width")).toBe("1920");
    }
    expect((await count(".w1920.bin")) - beforeFiles).toBe(1);

    const beforeSmall = await count(".w240.bin");
    for (const w of ["161", "240"]) {
      const res = await fetch(`${base}/thumb/full/${encodeURIComponent("ITEM!ladder")}?w=${w}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("x-image-width")).toBe("240");
    }
    expect((await count(".w240.bin")) - beforeSmall).toBe(1);
  });
});

describe("cacheStats", () => {
  it("counts variants apart from the renditions they came from", async () => {
    // Measured as a delta rather than an absolute: the other tests in this file
    // share the cache directory, and a figure that has to be read with the
    // neighbours in mind is exactly the bug being tested for.
    store.invalidateCacheStats();
    const before = await store.cacheStats(["full"]);

    await store.writeThumb("full", "STAT!1", await jpeg(900, 600));
    await store.writeThumb("full", "STAT!1", await jpeg(320, 213), 320);
    await store.writeThumb("full", "STAT!1", await jpeg(640, 427), 640);
    store.invalidateCacheStats();
    const after = await store.cacheStats(["full"]);

    // One photo, downloaded once. The two re-sized copies are working files: if
    // they were counted here, every new width would read as another photo.
    expect(after.count - before.count).toBe(1);
    expect(after.variants.count - before.variants.count).toBe(2);
    expect(after.bytes).toBeGreaterThan(before.bytes);
    expect(after.variants.bytes).toBeGreaterThan(before.variants.bytes);

    const names = await readdir(join(tmp, "data", "thumbs", "full"));
    expect(names.some((n) => /\.w320\.bin$/.test(n))).toBe(true);
    expect(names.some((n) => /\.w640\.bin$/.test(n))).toBe(true);
  });
});

describe("resized", () => {
  it("snaps a width it is handed directly, not only through the route", async () => {
    // The route goes through parseWidth(); a prefetch or a warm-up loop calls
    // resized() itself. 1919 must not become a second file beside 1920, so the
    // ladder is applied where the cache key is made.
    await store.writeThumb("full", "SNAP!1", await jpeg(2400, 1800));
    const made = await media.resized("full", "SNAP!1", 1919);
    expect(made?.width).toBe(1920);

    const names = await readdir(join(tmp, "data", "thumbs", "full"));
    expect(names.some((n) => /\.w1919\.bin$/.test(n))).toBe(false);

    const again = await media.resized("full", "SNAP!1", 1919);
    expect(again?.width).toBe(1920);
    expect((await readdir(join(tmp, "data", "thumbs", "full"))).filter((n) => /\.w1919\.bin$/.test(n))).toHaveLength(0);
  });

  it("refuses a width that is not a finite number", async () => {
    // Clamping NaN up to 4096 would turn a prefetch's arithmetic bug into the
    // most expensive encode on the ladder, and the caller would never find out
    // it had asked for nothing sensible.
    await store.writeThumb("full", "NAN!1", await jpeg(800, 600));
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() => media.snapWidth(bad)).toThrow(RangeError);
      await expect(media.resized("full", "NAN!1", bad)).rejects.toThrow(RangeError);
    }
    const names = await readdir(join(tmp, "data", "thumbs", "full"));
    expect(names.some((n) => /\.w(4096|NaN|Infinity)\.bin$/.test(n))).toBe(false);
  });

  it("does not enlarge a source smaller than the request", async () => {
    await store.writeThumb("full", "SMALL!1", await jpeg(400, 200));
    const made = await media.resized("full", "SMALL!1", 1920);
    expect(made?.width).toBe(400);
  });

  it("applies the EXIF orientation before resizing", async () => {
    // 400x200 stored sideways with orientation 6 (rotate 90° clockwise): upright
    // it is 200x400, so a 160 request gives 160x320. Resizing the unrotated
    // pixels would give 160x80, a photograph of nothing, and it only shows up on
    // phone photos.
    await store.writeThumb("full", "EXIF!1", await jpeg(400, 200, 6));
    const made = await media.resized("full", "EXIF!1", 160);
    const meta = await sharp(made!.bytes).metadata();
    expect(meta.width).toBe(160);
    expect(meta.height).toBe(320);
  });

  it("answers an oversized request with the source's own bytes", async () => {
    // `?w=4096` on an 800px rendition has no more pixels to find. Re-encoding
    // would hand back a JPEG of the same picture at a worse quality; the honest
    // answer is the file itself, unchanged, which is also the one a caller can
    // verify byte for byte.
    const source = await jpeg(800, 600);
    await store.writeThumb("full", "SAME!1", source);
    const made = await media.resized("full", "SAME!1", 4096);
    expect(made?.width).toBe(800);
    expect(made!.bytes.equals(source)).toBe(true);
  });

  it("does not file the source's bytes under a width it does not have", async () => {
    // The shortcut above returns the source unchanged. Filing those bytes as
    // `.w960` / `.w1280` / `.w4096` would leave an 800px picture behind three
    // names, each claiming a width it does not contain, and `variants.count`
    // would report three different pictures. Nothing is written instead, and the
    // second ask is answered the same way from the source alone.
    const dir = join(tmp, "data", "thumbs", "full");
    const before = new Set(await readdir(dir));
    const source = await jpeg(800, 600);

    store.invalidateCacheStats();
    const statsBefore = await store.cacheStats(["full"]);

    // Written after the two snapshots so the rendition itself shows up as the
    // one added file and the one added count below.
    await store.writeThumb("full", "SAME!2", source);

    // Three rungs above the source, in the order an agent that does not know the
    // source width would ask them.
    const answers = [];
    for (const w of [960, 1280, 4096]) {
      answers.push(await media.resized("full", "SAME!2", w));
    }

    expect(answers.map((a) => a?.width)).toEqual([800, 800, 800]);
    for (const a of answers) expect(a!.bytes.equals(source)).toBe(true);

    // Only SAME!2's own rendition was added; no `.w*.bin` variant appeared,
    // under any of the three widths that were asked for.
    const added = (await readdir(dir)).filter((n) => !before.has(n));
    expect(added.filter((n) => n.includes(".w")).length).toBe(0);
    expect(added.length).toBe(1);

    // The count a person reads: three widths asked, no new picture to report.
    store.invalidateCacheStats();
    const statsAfter = await store.cacheStats(["full"]);
    expect(statsAfter.variants.count - statsBefore.variants.count).toBe(0);
    expect(statsAfter.count - statsBefore.count).toBe(1);
  });

  it("puts a transparent picture on white, not black", async () => {
    // A PNG screenshot is half transparent; the variant is a JPEG and has no
    // alpha, so the choice of background is visible — black looks like a broken
    // photograph.
    const raw = Buffer.alloc(200 * 100 * 4);
    for (let y = 0; y < 100; y += 1) {
      for (let x = 0; x < 200; x += 1) {
        const i = (y * 200 + x) * 4;
        if (x >= 100) {
          raw[i + 2] = 255;
          raw[i + 3] = 255;
        }
      }
    }
    const png = await sharp(raw, { raw: { width: 200, height: 100, channels: 4 } }).png().toBuffer();
    await store.writeThumb("full", "ALPHA!1", png);

    const made = await media.resized("full", "ALPHA!1", 160);
    const { data, info } = await sharp(made!.bytes).raw().toBuffer({ resolveWithObject: true });
    const pixel = (x: number, y: number) => {
      const i = (y * info.width + x) * info.channels;
      return [data[i], data[i + 1], data[i + 2]];
    };
    expect(info.width).toBe(160);
    // JPEG is lossy, so this is "white" and "blue" rather than 255/0 exact — the
    // point is which of the two the transparent half became.
    const [r1, g1, b1] = pixel(5, 25);
    expect(Math.min(r1, g1, b1)).toBeGreaterThan(250);
    const [r2, g2, b2] = pixel(95, 25);
    expect(b2).toBeGreaterThan(240);
    expect(Math.max(r2, g2)).toBeLessThan(15);
  });

  it("reads a variant back from disk without the rendition", async () => {
    // No rendition for this id at all: if `cachedResized` went looking for one it
    // would have to call Graph, which cannot answer here.
    await store.writeThumb("full", "VAR!1", await jpeg(1500, 1000), 1280);
    const hit = await media.cachedResized("full", "VAR!1", 1280);
    expect(hit?.width).toBe(1500);
    expect(await media.cachedResized("full", "VAR!1", 640)).toBeNull();
  });
});
