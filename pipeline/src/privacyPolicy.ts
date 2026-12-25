import { readFile } from "node:fs/promises";
import type { PhotoRecord, PrivacyPolicy, PrivacyRemoteStatus } from "@travel-archive/shared";
import { dataFile } from "./paths.js";
import { writeFileAtomic } from "./atomicWrite.js";
import { mayBeAnalyzed } from "./screenshots.js";
import { withheldFromSummaries } from "./sensitive.js";

/**
 * Server-enforced privacy for readers on another device. Missing file keeps
 * today's behaviour. A malformed file fails closed. The owner's own loopback
 * requests are never filtered by this policy.
 */

export const DEFAULT_PRIVACY_POLICY: PrivacyPolicy = {
  showWithheldScreenshots: true,
  stripDerivedText: true,
};

export const PRIVACY_MALFORMED_WARNING =
  "privacy.json could not be read. Shared readers will not see withheld screenshots and derived text is stripped until the file is repaired.";

export class PrivacyPolicyError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
    this.name = "PrivacyPolicyError";
  }
}

export const privacyPolicyFile = (): string => dataFile("privacy.json");

interface ParsedPolicy {
  policy: PrivacyPolicy;
  revision: number;
  configured: boolean;
  warning: string | null;
}

let writeQueue: Promise<unknown> = Promise.resolve();

async function readPolicy(): Promise<ParsedPolicy> {
  let text: string;
  try {
    text = await readFile(privacyPolicyFile(), "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { policy: { ...DEFAULT_PRIVACY_POLICY }, revision: 0, configured: false, warning: null };
    }
    return {
      policy: { showWithheldScreenshots: false, stripDerivedText: true },
      revision: 0,
      configured: true,
      warning: PRIVACY_MALFORMED_WARNING,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {
      policy: { showWithheldScreenshots: false, stripDerivedText: true },
      revision: 0,
      configured: true,
      warning: PRIVACY_MALFORMED_WARNING,
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      policy: { showWithheldScreenshots: false, stripDerivedText: true },
      revision: 0,
      configured: true,
      warning: PRIVACY_MALFORMED_WARNING,
    };
  }
  const object = parsed as Record<string, unknown>;
  const revision = typeof object.revision === "number" && Number.isFinite(object.revision) && object.revision >= 0 ? Math.floor(object.revision) : 0;
  if (
    object.version !== 1 ||
    typeof object.showWithheldScreenshots !== "boolean" ||
    typeof object.stripDerivedText !== "boolean"
  ) {
    return {
      policy: { showWithheldScreenshots: false, stripDerivedText: true },
      revision,
      configured: true,
      warning: PRIVACY_MALFORMED_WARNING,
    };
  }
  return {
    policy: { showWithheldScreenshots: object.showWithheldScreenshots, stripDerivedText: object.stripDerivedText },
    revision,
    configured: true,
    warning: null,
  };
}

export async function privacyPolicySnapshot(): Promise<ParsedPolicy> {
  return readPolicy();
}

/** Non-secret revision for health/remote cache busting. */
export async function privacyRevision(): Promise<number> {
  return (await readPolicy()).revision;
}

export function needsWithholding(photo: PhotoRecord): boolean {
  return !mayBeAnalyzed(photo) || withheldFromSummaries(photo);
}

/**
 * Applies server policy to one photo for a non-local response. Returns null when
 * the whole record must be omitted; otherwise may return a stripped copy.
 */
export function photoForRemoteReader(photo: PhotoRecord, policy: PrivacyPolicy): PhotoRecord | null {
  if (!needsWithholding(photo)) return photo;
  if (!policy.showWithheldScreenshots) return null;
  if (!policy.stripDerivedText) return photo;
  const copy = { ...photo } as unknown as Record<string, unknown>;
  delete copy.extractedText;
  delete copy.oneDrivePath;
  if (photo.sensitive) copy.sensitive = { ...photo.sensitive, samples: [] };
  return copy as unknown as PhotoRecord;
}

export async function privacyRemoteStatus(access: { exposed: boolean; gated: boolean }): Promise<PrivacyRemoteStatus> {
  const parsed = await readPolicy();
  return {
    policy: parsed.policy,
    defaults: { ...DEFAULT_PRIVACY_POLICY },
    revision: parsed.revision,
    exposed: access.exposed,
    gated: access.gated,
    file: privacyPolicyFile(),
    warning: parsed.warning,
  };
}

function enqueue<T>(work: () => Promise<T>): Promise<T> {
  const run = writeQueue.then(work, work);
  writeQueue = run.catch(() => undefined);
  return run;
}

export async function saveRemotePrivacy(patch: {
  showWithheldScreenshots?: unknown;
  stripDerivedText?: unknown;
}): Promise<ParsedPolicy> {
  const hasShow = patch.showWithheldScreenshots !== undefined;
  const hasStrip = patch.stripDerivedText !== undefined;
  if (!hasShow && !hasStrip) throw new PrivacyPolicyError("Provide showWithheldScreenshots or stripDerivedText.");
  if (hasShow && typeof patch.showWithheldScreenshots !== "boolean") {
    throw new PrivacyPolicyError("showWithheldScreenshots must be true or false.");
  }
  if (hasStrip && typeof patch.stripDerivedText !== "boolean") {
    throw new PrivacyPolicyError("stripDerivedText must be true or false.");
  }
  return enqueue(async () => {
    const current = await readPolicy();
    const nextPolicy: PrivacyPolicy = {
      showWithheldScreenshots: hasShow ? (patch.showWithheldScreenshots as boolean) : current.policy.showWithheldScreenshots,
      stripDerivedText: hasStrip ? (patch.stripDerivedText as boolean) : current.policy.stripDerivedText,
    };
    const revision = Math.max(current.revision + 1, 1);
    const file = { version: 1, revision, ...nextPolicy };
    await writeFileAtomic(privacyPolicyFile(), `${JSON.stringify(file, null, 2)}\n`);
    return { policy: nextPolicy, revision, configured: true, warning: null };
  });
}
