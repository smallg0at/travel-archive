import type { ArchiveIndexFile, DayEdits, DayRecord, StopEdit } from "@travel-archive/shared";
import { CONTENT_LANGUAGES } from "@travel-archive/shared";
import { loadIndexForWriting, loadTranslationsForWriting, saveIndex, saveTranslations } from "../archiveStore.js";
import { getAccessToken } from "../auth.js";
import { withArchiveLock } from "../lock.js";
import { loadLocalIndex, loadLocalTranslations, saveLocalIndex, saveLocalTranslations } from "../localArchiveStore.js";
import { buildLocalSearchIndex } from "./localSearchIndex.js";

/**
 * The owner's own words: a note for the summarizer, and corrections to what it
 * wrote.
 *
 * Kept apart from `organize` deliberately. `organize` spends money and rewrites
 * whole days; this spends nothing and touches one field, and the two must not
 * share a path — the reason to correct a title by hand is usually that you do
 * *not* want to pay to have the day written again.
 *
 * Writes go through the server because the server is the only writer (see
 * docs/invariants.md): the app is a reader, and a second writer clobbering a
 * shard has actually happened here.
 */

/**
 * One change. `undefined` means "leave this alone"; an explicit `null` clears.
 *
 * The distinction is the whole interface: a form that always sends every field
 * cannot express "I did not touch the note", and would erase one every time the
 * title was corrected.
 */
export interface DayPatch {
  /** Text for the summarizer. `null` or blank removes it. */
  note?: string | null;
  /** Freeze the day's summary at this text. `null` hands it back to the model. */
  summary?: string | null;
  /** Per-stop corrections, each anchored to a photo — see `StopEdit`. */
  stops?: { anchorPhotoId: string; title?: string | null; summary?: string | null }[];
  /**
   * The language the summary and stop edits are written in.
   *
   * Absent or null: the original, on the day record, as it always was. A
   * language code: that language's edits, kept in its sidecar file
   * (`TranslationFile.owner`) and shown over its translation — touched by
   * neither a translate run nor a rewrite, and anchored the same way. `null`
   * there hands the text back to the translation.
   *
   * The note is not per-language. It is an instruction to the summarizer, in
   * whatever language the owner writes it, and always lives on the day.
   */
  lang?: string | null;
}

export interface DayEditResult {
  date: string;
  note: string | null;
  /** The edits now in force for the language written to. */
  edits: DayEdits | null;
  /** True when the change means the next `organize` run will rewrite this day. */
  stale: boolean;
}

function validateDayPatch(patch: DayPatch): void {
  const value = patch as unknown;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Day edit must be an object.");
  const fields = value as Record<string, unknown>;
  for (const key of ["note", "summary", "lang"] as const) {
    const field = fields[key];
    if (field !== undefined && field !== null && typeof field !== "string") {
      throw new Error(`${key} must be a string or null.`);
    }
  }
  if (
    fields.stops !== undefined &&
    (!Array.isArray(fields.stops) ||
      !fields.stops.every(
        (stop) =>
          !!stop &&
          typeof stop === "object" &&
          typeof (stop as Record<string, unknown>).anchorPhotoId === "string" &&
          ((stop as Record<string, unknown>).title === undefined ||
            (stop as Record<string, unknown>).title === null ||
            typeof (stop as Record<string, unknown>).title === "string") &&
          ((stop as Record<string, unknown>).summary === undefined ||
            (stop as Record<string, unknown>).summary === null ||
            typeof (stop as Record<string, unknown>).summary === "string"),
      ))
  ) {
    throw new Error("stops must be an array of valid photo-anchored edits.");
  }
}

function findDay(index: ArchiveIndexFile, date: string): DayRecord | null {
  for (const section of index.sections) {
    const day = section.days.find((d) => d.date === date);
    if (day) return day;
  }
  return null;
}

/** Drops a stop edit that no longer says anything, so cleared fields do not accumulate. */
function prune(edits: DayEdits): DayEdits | null {
  const stops = (edits.stops ?? []).filter((s) => s.title !== undefined || s.summary !== undefined);
  const next: DayEdits = {};
  if (edits.summary !== undefined) next.summary = edits.summary;
  if (stops.length) next.stops = stops;
  return next.summary === undefined && !next.stops ? null : next;
}

function copyEdits(edits: DayEdits | null | undefined): DayEdits {
  const next: DayEdits = { ...(edits ?? {}) };
  if (next.stops) next.stops = next.stops.map((s) => ({ ...s }));
  return next;
}

function applyStopPatch(edits: DayEdits, patch: NonNullable<DayPatch["stops"]>[number]): void {
  const stops = (edits.stops ??= []);
  let entry = stops.find((s) => s.anchorPhotoId === patch.anchorPhotoId);
  if (!entry) {
    entry = { anchorPhotoId: patch.anchorPhotoId } satisfies StopEdit;
    stops.push(entry);
  }
  // `null` clears the freeze rather than freezing the empty string, so the
  // field goes back to being the model's to write.
  if (patch.title !== undefined) {
    if (patch.title === null) delete entry.title;
    else entry.title = patch.title;
  }
  if (patch.summary !== undefined) {
    if (patch.summary === null) delete entry.summary;
    else entry.summary = patch.summary;
  }
}

/**
 * Applies a patch to one day and writes what it touched.
 *
 * The visible text is updated in place as well as frozen, so a correction shows
 * immediately instead of waiting for a run that costs money. Clearing a freeze
 * is the one asymmetric case: the model's original text was never stored, so
 * the words stay on screen until the day is next summarized — the day is
 * reported `stale` so the caller can offer that.
 */
export async function editDay(date: string, patch: DayPatch): Promise<DayEditResult> {
  validateDayPatch(patch);
  const lang = patch.lang ?? null;
  if (lang !== null && !(CONTENT_LANGUAGES as readonly string[]).includes(lang)) {
    throw new Error(`No content language "${lang}".`);
  }

  return withArchiveLock("edit day", async () => {
    // The mirror when it is provably current, Graph otherwise — see
    // `loadIndexForWriting`. A save is one field, and it used to pay a full
    // download of the index to read the record it was about to change.
    const token = await getAccessToken();
    const index = await loadIndexForWriting(token);
    const day = findDay(index, date);
    if (!day) throw new Error(`No day ${date} in the archive. Run organize for it first.`);

    // Checked before anything is written, in either language, so a bad anchor
    // leaves nothing half-saved.
    for (const stopPatch of patch.stops ?? []) {
      if (!day.segments.some((seg) => seg.photoIds.includes(stopPatch.anchorPhotoId))) {
        throw new Error(`No stop in ${date} contains photo ${stopPatch.anchorPhotoId}.`);
      }
    }

    let indexChanged = false;
    if (patch.note !== undefined) {
      const note = patch.note?.trim();
      day.note = note ? note : null;
      indexChanged = true;
    }

    const touchesText = patch.summary !== undefined || (patch.stops?.length ?? 0) > 0;
    let edits: DayEdits | null = day.edits ?? null;

    if (touchesText && lang) {
      // Another language's edits: its own file, loaded from Graph for the same
      // reason as the index. The day record is not touched.
      const file = await loadTranslationsForWriting(token, lang, "index");
      file.parts ??= [];
      file.owner ??= {};
      const next = copyEdits(file.owner[date]);
      if (patch.summary !== undefined) {
        if (patch.summary === null) delete next.summary;
        else next.summary = patch.summary;
      }
      for (const stopPatch of patch.stops ?? []) applyStopPatch(next, stopPatch);
      edits = prune(next);
      if (edits) file.owner[date] = edits;
      else delete file.owner[date];
      await saveTranslations(token, lang, "index", file);
    } else if (touchesText) {
      const next = copyEdits(day.edits);
      if (patch.summary !== undefined) {
        if (patch.summary === null) delete next.summary;
        else {
          next.summary = patch.summary;
          day.summary = patch.summary;
        }
      }
      for (const stopPatch of patch.stops ?? []) {
        applyStopPatch(next, stopPatch);
        const segment = day.segments.find((seg) => seg.photoIds.includes(stopPatch.anchorPhotoId))!;
        if (typeof stopPatch.title === "string") segment.title = stopPatch.title;
        if (stopPatch.summary !== undefined && stopPatch.summary !== null) segment.summary = stopPatch.summary;
      }
      day.edits = prune(next);
      edits = day.edits;
      indexChanged = true;
    }

    if (indexChanged) await saveIndex(token, index);

    return {
      date,
      note: day.note ?? null,
      edits,
      stale: (day.summarizedNote ?? null) !== (day.note ?? null),
    };
  });
}

/** Applies an original-language edit to the local partition only. */
export async function editLocalDay(sourceId: string, date: string, patch: DayPatch): Promise<DayEditResult> {
  validateDayPatch(patch);
  const lang = patch.lang ?? null;
  if (lang !== null) {
    if (!(CONTENT_LANGUAGES as readonly string[]).includes(lang)) throw new Error(`No content language "${lang}".`);
  }

  return withArchiveLock("edit local day", async () => {
    const index = await loadLocalIndex(sourceId);
    const day = index.sections.flatMap((section) => section.days).find((entry) => entry.date === date);
    if (!day) throw new Error(`No local day ${date}. Run local organize for it first.`);

    for (const stopPatch of patch.stops ?? []) {
      if (!day.segments.some((segment) => segment.photoIds.includes(stopPatch.anchorPhotoId))) {
        throw new Error(`No local stop in ${date} contains photo ${stopPatch.anchorPhotoId}.`);
      }
    }

    let indexChanged = false;
    if (patch.note !== undefined) {
      const note = patch.note?.trim();
      day.note = note ? note : null;
      indexChanged = true;
    }

    const touchesText = patch.summary !== undefined || (patch.stops?.length ?? 0) > 0;
    let edits: DayEdits | null = day.edits ?? null;
    if (touchesText && lang) {
      const file = await loadLocalTranslations(sourceId, lang, "index");
      file.owner ??= {};
      const next = copyEdits(file.owner[date]);
      if (patch.summary !== undefined) {
        if (patch.summary === null) delete next.summary;
        else next.summary = patch.summary;
      }
      for (const stopPatch of patch.stops ?? []) applyStopPatch(next, stopPatch);
      edits = prune(next);
      if (edits) file.owner[date] = edits;
      else delete file.owner[date];
      await saveLocalTranslations(sourceId, lang, "index", file);
    } else if (touchesText) {
      const next = copyEdits(day.edits);
      if (patch.summary !== undefined) {
        if (patch.summary === null) delete next.summary;
        else {
          next.summary = patch.summary;
          day.summary = patch.summary;
        }
      }
      for (const stopPatch of patch.stops ?? []) {
        applyStopPatch(next, stopPatch);
        const segment = day.segments.find((entry) => entry.photoIds.includes(stopPatch.anchorPhotoId))!;
        if (typeof stopPatch.title === "string") segment.title = stopPatch.title;
        if (stopPatch.summary !== undefined && stopPatch.summary !== null) segment.summary = stopPatch.summary;
      }
      day.edits = prune(next);
      edits = day.edits;
      indexChanged = true;
    }

    if (indexChanged) {
      await saveLocalIndex(sourceId, index);
      await buildLocalSearchIndex(sourceId, () => {});
    }
    return {
      date,
      note: day.note ?? null,
      edits,
      stale: (day.summarizedNote ?? null) !== (day.note ?? null),
    };
  });
}
