/**
 * Opt-in one-line request log (`LOG_REQUESTS=1`).
 *
 * Off by default because the owner's own window is the only caller and the
 * lines are noise. On, each finished request writes `method path status
 * remoteAddress` to `serve.log` (stdout is mirrored there), which separates
 * "never reached the server", "refused before the route", "500", and "all 200,
 * fault is in the page".
 *
 * The query string is dropped: download URLs carry tokens there, and a log
 * that leaks them is worse than no log. The path only says which route answered.
 */
import type { IncomingMessage, ServerResponse } from "node:http";

function clean(value: unknown): string {
  return String(value ?? "").replace(/[\r\n\t]+/g, " ").trim() || "-";
}

/** Pathname only, never the query string. */
export function requestLogPath(url: string | undefined): string {
  try {
    return new URL(url ?? "/", "http://localhost").pathname || "/";
  } catch {
    return "/";
  }
}

export function requestLogLine(
  method: string | undefined,
  url: string | undefined,
  status: number | undefined,
  remoteAddress: string | undefined,
): string {
  return `${clean(method ?? "?")} ${clean(requestLogPath(url))} ${Number(status) || 0} ${clean(remoteAddress ?? "unknown")}`;
}

/** Log once, when the response has actually finished. */
export function attachRequestLog(
  req: IncomingMessage,
  res: ServerResponse,
  write: (line: string) => void = console.log,
): void {
  res.once("finish", () => {
    write(requestLogLine(req.method, req.url, res.statusCode, req.socket?.remoteAddress));
  });
}
