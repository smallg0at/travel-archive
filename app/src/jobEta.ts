/**
 * Remaining-time estimate for a running job's progress bar.
 *
 * The estimate is driven by observed progress, not by the clock since the job
 * started: a run spends its first seconds planning and loading a model, and
 * some phases advance in uneven steps (a caption batch covers up to four
 * photos at once). Only the last few minutes of samples count, so a burst of
 * quick items early in a job does not promise a finish time the rest of the
 * job cannot keep.
 */

export interface EtaSample {
  /** Epoch milliseconds when this progress value arrived. */
  at: number;
  /** Completed units at that moment. */
  done: number;
}

export interface EtaTracker {
  phase: string;
  total: number;
  lastDone: number;
  samples: EtaSample[];
}

export interface EtaEstimate {
  /** Expected time until done >= total, in milliseconds. */
  remainingMs: number;
  /** Epoch milliseconds of the expected finish. */
  finishAt: number;
}

/** Samples older than this stop influencing the rate. */
const WINDOW_MS = 180_000;
/** Below this much history the rate is too noisy to show. */
const MIN_SPAN_MS = 20_000;
/** No progress update for this long means the estimate is stale. */
const STALE_AFTER_MS = 300_000;
/** A finish further out than this is nonsense (rate near zero); hide it. */
const MAX_REMAINING_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_SAMPLES = 600;

export function createEtaTracker(): EtaTracker {
  return { phase: "", total: 0, lastDone: 0, samples: [] };
}

/**
 * Feeds one progress observation into the tracker.
 *
 * Call it with the job's current phase, done and total whenever the job
 * reports progress (and once when first shown). A change of phase, total, or
 * a backwards step starts a fresh history, because the old rate belongs to
 * different work.
 */
export function recordEtaSample(
  tracker: EtaTracker,
  at: number,
  phase: string,
  done: number,
  total: number,
): void {
  if (!Number.isFinite(at) || !Number.isFinite(done) || !Number.isFinite(total)) return;
  if (tracker.phase !== phase || tracker.total !== total || done < tracker.lastDone) {
    tracker.samples = [];
  }
  tracker.phase = phase;
  tracker.total = total;
  // Nothing to extrapolate from before any progress, and nothing left once the
  // count reaches the total (the job may still be saving or building indexes).
  if (total <= 0 || done >= total) {
    if (done >= total) tracker.samples = [];
    tracker.lastDone = done;
    return;
  }
  if (tracker.samples.length > 0 && tracker.lastDone === done) return;
  tracker.lastDone = done;
  if (done <= 0) {
    // Zero-progress observations are only useful as the anchor for the first
    // rate calculation; replace any earlier anchor rather than piling them up.
    tracker.samples = [{ at, done: 0 }];
    return;
  }
  tracker.samples.push({ at, done });
  if (tracker.samples.length > MAX_SAMPLES) tracker.samples.splice(0, tracker.samples.length - MAX_SAMPLES);
}

/** The current estimate, or null when there is not enough recent progress to make one. */
export function estimateEta(tracker: EtaTracker, now: number): EtaEstimate | null {
  const { samples, total, lastDone } = tracker;
  if (total <= 0 || lastDone <= 0 || lastDone >= total) return null;
  if (samples.length < 2) return null;
  const last = samples[samples.length - 1];
  if (last.at > now || now - last.at > STALE_AFTER_MS) return null;

  // Anchor at the oldest sample still inside the window, so bursts older than
  // the window do not set the pace. If the in-window stretch is too short to
  // measure, step back one sample; a quarter-minute of history is still enough.
  const cutoff = now - WINDOW_MS;
  let anchorIndex = 0;
  for (let i = 0; i < samples.length; i++) {
    if (samples[i].at >= cutoff) {
      anchorIndex = i;
      break;
    }
  }
  let first = samples[anchorIndex];
  if (last.at - first.at < MIN_SPAN_MS && anchorIndex > 0) {
    anchorIndex--;
    first = samples[anchorIndex];
  }
  const span = last.at - first.at;
  const delta = last.done - first.done;
  if (span < MIN_SPAN_MS || delta <= 0) return null;
  const remainingMs = ((total - lastDone) * span) / delta;
  if (!Number.isFinite(remainingMs) || remainingMs > MAX_REMAINING_MS) return null;
  return { remainingMs: Math.max(0, remainingMs), finishAt: now + Math.max(0, remainingMs) };
}
