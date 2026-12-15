import { describe, expect, it } from "vitest";
import { createEtaTracker, estimateEta, recordEtaSample } from "../src/jobEta";

const T0 = 1_800_000_000_000;

describe("job progress ETA", () => {
  it("stays hidden until there is enough observed progress", () => {
    const t = createEtaTracker();
    expect(estimateEta(t, T0)).toBeNull();
    recordEtaSample(t, T0, "analyzing", 0, 100);
    recordEtaSample(t, T0 + 5_000, "analyzing", 2, 100);
    expect(estimateEta(t, T0 + 5_000)).toBeNull(); // only 5 s of history
    recordEtaSample(t, T0 + 20_000, "analyzing", 8, 100);
    const eta = estimateEta(t, T0 + 20_000);
    expect(eta).not.toBeNull();
    // 8 items in 20 s: 0.4/s, 92 remaining -> 230 s.
    expect(eta!.remainingMs).toBeCloseTo(230_000, -1);
    expect(eta!.finishAt).toBe(T0 + 20_000 + eta!.remainingMs);
  });

  it("ignores repeated observations of the same done count", () => {
    const t = createEtaTracker();
    recordEtaSample(t, T0, "analyzing", 10, 100);
    recordEtaSample(t, T0 + 30_000, "analyzing", 40, 100); // 1/s
    recordEtaSample(t, T0 + 60_000, "analyzing", 40, 100); // same count, later
    const eta = estimateEta(t, T0 + 60_000);
    expect(eta!.remainingMs).toBeCloseTo(60_000, -1);
  });

  it("uses only the recent window, so an early burst does not set the pace", () => {
    const t = createEtaTracker();
    recordEtaSample(t, T0, "analyzing", 0, 1000);
    recordEtaSample(t, T0 + 10_000, "analyzing", 400, 1000); // fast burst
    recordEtaSample(t, T0 + 60_000, "analyzing", 450, 1000); // 1/s since the burst
    recordEtaSample(t, T0 + 200_000, "analyzing", 460, 1000); // 10 in 140 s
    const eta = estimateEta(t, T0 + 200_000);
    // Samples inside the 180 s window start at the burst-end sample (450 at
    // +60 s): 10 items over 140 s -> 0.0714/s, 540 remaining -> 7,560 s.
    expect(eta!.remainingMs).toBeCloseTo(7_560_000, -3);
  });

  it("steps back to an earlier sample when the in-window stretch is too short", () => {
    const t = createEtaTracker();
    recordEtaSample(t, T0, "analyzing", 0, 100);
    recordEtaSample(t, T0 + 10_000, "analyzing", 5, 100);
    recordEtaSample(t, T0 + 300_000, "analyzing", 50, 100); // 290 s since the last sample
    const eta = estimateEta(t, T0 + 300_000);
    // Back to T0 + 10 s: 45 items over 290 s -> rate 0.155/s, 50 left -> ~322 s.
    expect(eta!.remainingMs).toBeCloseTo((50 * 290_000) / 45, -1);
  });

  it("resets its history when the phase, total or direction changes", () => {
    const t = createEtaTracker();
    recordEtaSample(t, T0, "analyzing", 10, 100);
    recordEtaSample(t, T0 + 30_000, "analyzing", 40, 100);
    expect(estimateEta(t, T0 + 30_000)).not.toBeNull();

    recordEtaSample(t, T0 + 35_000, "saving", 0, 0);
    expect(estimateEta(t, T0 + 35_000)).toBeNull();
    expect(t.samples).toHaveLength(0);

    recordEtaSample(t, T0 + 40_000, "listing", 20, 500);
    recordEtaSample(t, T0 + 70_000, "listing", 50, 500);
    expect(estimateEta(t, T0 + 70_000)).not.toBeNull();
    recordEtaSample(t, T0 + 75_000, "listing", 30, 500); // went backwards
    expect(estimateEta(t, T0 + 75_000)).toBeNull();
    expect(t.samples).toHaveLength(1);

    recordEtaSample(t, T0 + 80_000, "listing", 40, 500); // new total
    recordEtaSample(t, T0 + 110_000, "listing", 70, 600);
    expect(t.total).toBe(600);
  });

  it("hides the ETA once all items are done, when there is no total, or when progress goes stale", () => {
    const t = createEtaTracker();
    recordEtaSample(t, T0, "analyzing", 0, 50);
    recordEtaSample(t, T0 + 30_000, "analyzing", 25, 50);
    expect(estimateEta(t, T0 + 30_000)).not.toBeNull();
    recordEtaSample(t, T0 + 35_000, "analyzing", 50, 50);
    expect(estimateEta(t, T0 + 35_000)).toBeNull();

    const unknownTotal = createEtaTracker();
    recordEtaSample(unknownTotal, T0, "planning", 5, 0);
    recordEtaSample(unknownTotal, T0 + 30_000, "planning", 10, 0);
    expect(estimateEta(unknownTotal, T0 + 30_000)).toBeNull();

    const stalled = createEtaTracker();
    recordEtaSample(stalled, T0, "analyzing", 0, 100);
    recordEtaSample(stalled, T0 + 30_000, "analyzing", 10, 100);
    expect(estimateEta(stalled, T0 + 30_000 + 299_000)).not.toBeNull();
    expect(estimateEta(stalled, T0 + 30_000 + 301_000)).toBeNull();
  });
});
