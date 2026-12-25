/**
 * What a remote reader gets of a month shard.
 *
 * The photo record remains for withheld screenshots by default, but the
 * machine-written text about them does not travel. The server-level policy may
 * instead remove the whole record; local owner requests never use this view.
 */
import type { PhotoRecord, PrivacyPolicy } from "@travel-archive/shared";
import { DEFAULT_PRIVACY_POLICY, photoForRemoteReader } from "../privacyPolicy.js";

/**
 * Returns the same text untouched when nothing needs removing, so a shard with
 * no withheld photos is not re-serialised byte for byte on every request.
 */
export function redactShardForGuest(text: string, policy: PrivacyPolicy = DEFAULT_PRIVACY_POLICY): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Not this function's job to reject a malformed shard: the route sends what
    // the mirror holds, and a parse failure here would turn a data problem into
    // a 500 on the read path.
    return text;
  }
  const shard = parsed as { photos?: Record<string, PhotoRecord> } | null;
  const photos = shard?.photos;
  if (!photos || typeof photos !== "object") return text;

  let changed = false;
  for (const [id, photo] of Object.entries(photos)) {
    if (!photo) continue;
    const next = photoForRemoteReader(photo, policy);
    if (next === photo) continue;
    changed = true;
    if (next === null) delete photos[id];
    else photos[id] = next;
  }
  return changed ? JSON.stringify(shard) : text;
}
