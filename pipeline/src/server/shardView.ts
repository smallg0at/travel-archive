/**
 * What a remote reader gets of a month shard.
 *
 * The shard holds every photo, because the owner's own timeline shows their
 * screenshots. `search.json` already leaves out the ones the archive will not
 * describe (`searchIndex.ts`), so a guest searching cannot find them, while
 * opening the month page can. That asymmetry is deliberate for the photographs
 * themselves: a shared password means "read the archive", and the owner decided
 * that includes them.
 *
 * What is not part of that decision is the machine-written text about them.
 * `extractedText` is OCR output and `sensitive.samples` are the masked excerpts
 * a redaction pass matched, which mention card numbers, ID pages and booking
 * references. Those are dropped for a remote reader, together with
 * `oneDrivePath`, which describes this machine's folder layout rather than the
 * photograph. The photo, its caption and its renditions stay.
 *
 * The predicates are imported rather than re-expressed: a second copy of "which
 * photos are withheld" is how the search index and a route drift apart.
 */
import type { PhotoRecord } from "@travel-archive/shared";
import { mayBeAnalyzed } from "../screenshots.js";
import { withheldFromSummaries } from "../sensitive.js";

function withheldFromRemote(photo: PhotoRecord): boolean {
  return !mayBeAnalyzed(photo) || withheldFromSummaries(photo);
}

/**
 * Returns the same text untouched when nothing needs removing, so a shard with
 * no withheld photos is not re-serialised byte for byte on every request.
 */
export function redactShardForGuest(text: string): string {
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
  for (const photo of Object.values(photos)) {
    if (!photo || !withheldFromRemote(photo)) continue;
    changed = true;
    delete (photo as { extractedText?: unknown }).extractedText;
    delete (photo as { oneDrivePath?: unknown }).oneDrivePath;
    if (photo.sensitive) {
      // The kinds stay ("this was flagged as an ID page"); the matched excerpts
      // do not. The app has no reader for either, so nothing breaks.
      photo.sensitive = { ...photo.sensitive, samples: [] };
    }
  }
  return changed ? JSON.stringify(shard) : text;
}
