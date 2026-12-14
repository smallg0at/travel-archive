import { afterEach, describe, expect, it } from "vitest";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Writable } from "node:stream";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerSource } from "../src/localSources.js";
import { archiveRoutes } from "../src/server/routes/archive.js";
import type { RouteContext } from "../src/server/routes/context.js";
import type { Route } from "../src/server/http.js";

const LOCAL = "127.0.0.1";
let home = "";
let volume = "";
const previousHome = process.env.ARCHIVE_HOME;

class CapturingResponse extends Writable {
  status = 0;
  headersSent = false;
  headers: Record<string, string> = {};
  chunks: Buffer[] = [];

  setHeader(name: string, value: string): this {
    this.headers[name.toLowerCase()] = value;
    return this;
  }

  writeHead(status: number, headers: Record<string, string> = {}): this {
    this.status = status;
    this.headersSent = true;
    for (const [name, value] of Object.entries(headers)) this.headers[name.toLowerCase()] = value;
    return this;
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.chunks.push(Buffer.from(chunk));
    callback();
  }

  body(): Buffer {
    return Buffer.concat(this.chunks);
  }
}

afterEach(async () => {
  if (previousHome === undefined) delete process.env.ARCHIVE_HOME;
  else process.env.ARCHIVE_HOME = previousHome;
  await Promise.all([home, volume].filter(Boolean).map((dir) => rm(dir, { recursive: true, force: true })));
  home = "";
  volume = "";
});

describe("local video route", () => {
  it("streams only the requested byte range with 206 and refuses an impossible range with 416", async () => {
    home = await mkdtemp(join(tmpdir(), "local-video-home-"));
    volume = await mkdtemp(join(tmpdir(), "local-video-volume-"));
    process.env.ARCHIVE_HOME = home;
    const sourceDir = join(volume, "videos");
    await mkdir(sourceDir);
    await writeFile(join(sourceDir, "clip.mp4"), "0123456789");
    const source = await registerSource({ volumeRoot: volume, relativeDir: "videos", label: "Fixture source" });
    const id = `local:${source.sourceId}:clip.mp4`;
    const path = `/video/${encodeURIComponent(id)}`;
    const ctx = { access: { isLocal: (req: IncomingMessage) => req.socket.remoteAddress === LOCAL } } as unknown as RouteContext;
    const routes = archiveRoutes(ctx);
    const route = routes.find(([pattern, method]) => method === "GET" && pattern.test(path));
    if (!route) throw new Error("No local video route");
    const [pattern, , handler] = route;

    const request = (range?: string) =>
      ({
        method: "GET",
        url: path,
        headers: range ? { range } : {},
        socket: { remoteAddress: LOCAL },
      }) as unknown as IncomingMessage;
    const run = async (range?: string) => {
      const req = request(range);
      const res = new CapturingResponse();
      const finished = new Promise<void>((resolve, reject) => {
        res.once("finish", resolve);
        res.once("error", reject);
      });
      await handler(req, res as unknown as ServerResponse, pattern.exec(path)?.slice(1) ?? [], ctx);
      await finished;
      return res;
    };

    const partial = await run("bytes=2-5");
    expect(partial.status).toBe(206);
    expect(partial.headers["content-type"]).toBe("video/mp4");
    expect(partial.headers["accept-ranges"]).toBe("bytes");
    expect(partial.headers["content-range"]).toBe("bytes 2-5/10");
    expect(partial.headers["content-length"]).toBe(4);
    expect(partial.body().toString()).toBe("2345");

    const invalid = await run("bytes=20-");
    expect(invalid.status).toBe(416);
    expect(invalid.headers["content-range"]).toBe("bytes */10");
    expect(invalid.body().length).toBe(0);
  });
});
