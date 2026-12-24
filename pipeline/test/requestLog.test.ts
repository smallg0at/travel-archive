import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import { attachRequestLog, requestLogLine, requestLogPath } from "../src/server/requestLog.js";

describe("request log", () => {
  it("writes method path status and remote address, never the query string", () => {
    expect(
      requestLogLine("GET", "/thumb/full/abc?w=800&token=secret", 200, "192.168.1.40"),
    ).toBe("GET /thumb/full/abc 200 192.168.1.40");
    expect(requestLogPath("/archive/status?x=1")).toBe("/archive/status");
  });

  it("keeps a malformed URL from throwing and scrubs line breaks", () => {
    expect(requestLogPath("http://[bad")).toBe("/");
    expect(requestLogLine("GET\r\n", "/x", 421, "fe80::1%\neth0")).toBe("GET /x 421 fe80::1% eth0");
  });

  it("logs once after the response finishes, including refused requests", () => {
    const req = { method: "GET", url: "/config?token=secret", socket: { remoteAddress: "127.0.0.1" } };
    const res = Object.assign(new EventEmitter(), { statusCode: 403 });
    const lines: string[] = [];
    attachRequestLog(req as unknown as IncomingMessage, res as unknown as ServerResponse, (line) => lines.push(line));
    expect(lines).toEqual([]);
    res.emit("finish");
    res.emit("finish");
    expect(lines).toEqual(["GET /config 403 127.0.0.1"]);
  });
});
