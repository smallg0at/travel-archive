import { afterEach, describe, expect, it, vi } from "vitest";
import type { JobProgress } from "@travel-archive/shared";
import { uploadWithHeartbeat } from "../src/jobs/analyzeBatch.js";

type Progress = Partial<JobProgress> & { message?: string };

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const base = {
  sizeBytes: 330_000_000,
  requests: 3812,
  displayName: "analyze 2026-12-25T00:00 #1",
};

afterEach(() => {
  vi.useRealTimers();
});

describe("batch upload progress", () => {
  it("reports size, attempt and elapsed time on a timer, then stops on success", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-25T00:00:00Z"));
    const work = deferred<{ name: string }>();
    const progress: Progress[] = [];
    const pending = uploadWithHeartbeat(() => work.promise, { ...base, onProgress: (p) => progress.push(p) });

    expect(progress).toHaveLength(1);
    expect(progress[0]).toMatchObject({ phase: "uploading", done: 0, total: 0 });
    expect(progress[0].message).toBe(
      "Uploading 3812 request(s) — analyze 2026-12-25T00:00 #1 — 330.0 MB, attempt 1 of 3",
    );
    expect(progress[0].message).not.toContain("%");

    await vi.advanceTimersByTimeAsync(10_000);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(progress).toHaveLength(4);
    expect(progress[1].message).toContain("attempt 1 of 3, 10s elapsed");
    expect(progress[2].message).toContain("attempt 1 of 3, 20s elapsed");
    expect(progress[3].message).toContain("attempt 1 of 3, 30s elapsed");
    expect(progress.every((p) => p.phase === "uploading" && p.done === 0 && p.total === 0)).toBe(true);

    work.resolve({ name: "files/abc" });
    await expect(pending).resolves.toEqual({ name: "files/abc" });
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(progress).toHaveLength(4);
  });

  it("names the next attempt on a retryable failure and resets elapsed time per attempt", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-25T00:00:00Z"));
    const first = deferred<{ name: string }>();
    const second = deferred<{ name: string }>();
    const upload = vi.fn(() => (upload.mock.calls.length === 1 ? first.promise : second.promise));
    const progress: Progress[] = [];
    const pending = uploadWithHeartbeat(upload, { ...base, onProgress: (p) => progress.push(p) });

    await vi.advanceTimersByTimeAsync(10_000);
    first.reject(Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }));
    await vi.advanceTimersByTimeAsync(0);
    expect(upload).toHaveBeenCalledTimes(1);
    expect(progress.at(-1)?.message).toBe(
      "Upload failed (socket hang up) — trying again in 15s, attempt 2 of 3.",
    );

    await vi.advanceTimersByTimeAsync(14_000);
    expect(upload).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(upload).toHaveBeenCalledTimes(2);
    expect(progress.at(-1)?.message).toBe(
      "Uploading 3812 request(s) — analyze 2026-12-25T00:00 #1 — 330.0 MB, attempt 2 of 3",
    );

    await vi.advanceTimersByTimeAsync(10_000);
    expect(progress.at(-1)?.message).toContain("attempt 2 of 3, 10s elapsed");
    second.resolve({ name: "files/def" });
    await expect(pending).resolves.toEqual({ name: "files/def" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops the heartbeat on a non-retryable error", async () => {
    vi.useFakeTimers();
    const work = deferred<{ name: string }>();
    const upload = vi.fn(() => work.promise);
    const progress: Progress[] = [];
    const pending = uploadWithHeartbeat(upload, { ...base, onProgress: (p) => progress.push(p) });

    await vi.advanceTimersByTimeAsync(10_000);
    work.reject(new Error("403 Forbidden"));
    await expect(pending).rejects.toThrow("403 Forbidden");
    expect(upload).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    const sent = progress.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(progress).toHaveLength(sent);
  });

  it("rejects at once when cancelled mid-upload and stops the heartbeat", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const work = deferred<{ name: string }>();
    const progress: Progress[] = [];
    const pending = uploadWithHeartbeat(() => work.promise, {
      ...base,
      signal: controller.signal,
      onProgress: (p) => progress.push(p),
    });

    await vi.advanceTimersByTimeAsync(10_000);
    expect(progress).toHaveLength(2);
    controller.abort();
    await expect(pending).rejects.toThrow("Cancelled");
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(progress).toHaveLength(2);

    // The abandoned SDK upload settling later must not go unhandled.
    work.reject(new Error("late failure"));
    await Promise.resolve();
  });

  it("cancels a retry pause at once without starting another attempt", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const upload = vi.fn(async () => {
      throw Object.assign(new Error("fetch failed"), { code: "ECONNRESET" });
    });
    const progress: Progress[] = [];
    const pending = uploadWithHeartbeat(upload, {
      ...base,
      signal: controller.signal,
      onProgress: (p) => progress.push(p),
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(progress.at(-1)?.message).toBe(
      "Upload failed (fetch failed) — trying again in 15s, attempt 2 of 3.",
    );
    expect(upload).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);

    controller.abort();
    await expect(pending).rejects.toThrow("Cancelled");
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(upload).toHaveBeenCalledTimes(1);
    expect(progress).toHaveLength(2);
  });

  it("does not start uploading when already cancelled", async () => {
    const controller = new AbortController();
    controller.abort();
    const upload = vi.fn(async () => ({ name: "files/never" }));
    const progress: Progress[] = [];
    await expect(
      uploadWithHeartbeat(upload, { ...base, signal: controller.signal, onProgress: (p) => progress.push(p) }),
    ).rejects.toThrow("Cancelled");
    expect(upload).not.toHaveBeenCalled();
    expect(progress).toEqual([]);
  });
});
