import { readFile } from "node:fs/promises";
import type { ArchiveIndexFile } from "@travel-archive/shared";
import { dataFile } from "./paths.js";
import { writeFileAtomic } from "./atomicWrite.js";
import { definitionsFromIndex, type TripDefinition } from "./tripDefs.js";
import { isSourceId } from "./localSources.js";
import { assertNoLegacyLocalFile } from "./localArchiveStore.js";

const LOCAL_TRIP_ID = /^local-trip-[a-z0-9-]+-\d{4}-\d{2}-\d{2}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

function localTripPath(sourceId: string): string {
  if (!isSourceId(sourceId)) throw new Error(`Invalid local source ID ${JSON.stringify(sourceId)}.`);
  return dataFile("local", "sources", sourceId, "trips.json");
}

function validDate(date: unknown): date is string {
  if (typeof date !== "string" || !DATE.test(date)) return false;
  const parsed = new Date(`${date}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
}

function validateDefinitions(value: unknown): TripDefinition[] {
  if (!Array.isArray(value)) throw new Error("Local trip definitions must be an array.");
  const seen = new Set<string>();
  const definitions: TripDefinition[] = [];
  for (const [i, entry] of value.entries()) {
    if (!entry || typeof entry !== "object") throw new Error(`Invalid local trip definition at index ${i}`);
    const trip = entry as Record<string, unknown>;
    if (
      typeof trip.id !== "string" ||
      !LOCAL_TRIP_ID.test(trip.id) ||
      typeof trip.name !== "string" ||
      !trip.name.trim() ||
      !validDate(trip.startDate) ||
      !validDate(trip.endDate) ||
      trip.endDate < trip.startDate
    ) {
      throw new Error(`Invalid local trip definition at index ${i}`);
    }
    if (seen.has(trip.id)) throw new Error(`Duplicate local trip id ${trip.id}`);
    seen.add(trip.id);
    definitions.push({
      id: trip.id,
      name: trip.name.trim(),
      startDate: trip.startDate,
      endDate: trip.endDate,
    });
  }
  const sorted = [...definitions].sort((a, b) => a.startDate.localeCompare(b.startDate));
  let priorEnd: string | null = null;
  for (const trip of sorted) {
    if (priorEnd && trip.startDate <= priorEnd) throw new Error(`Overlapping local trip range at ${trip.startDate}`);
    priorEnd = trip.endDate;
  }
  return definitions;
}

async function readStoredDefinitions(sourceId: string): Promise<TripDefinition[] | null> {
  let text: string;
  try {
    text = await readFile(localTripPath(sourceId), "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      await assertNoLegacyLocalFile("trips.json");
      return null;
    }
    throw new Error(
      `Could not read data/local/sources/${sourceId}/trips.json: ${(error as Error).message}. ` +
        "Refusing to treat a broken local trip list as empty.",
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`Could not read data/local/sources/${sourceId}/trips.json: invalid JSON. Refusing to treat it as empty.`);
  }
  return validateDefinitions(parsed);
}

/** Read-only loader for free plan previews. Recovery stays in memory. */
export async function readLocalTripDefinitions(sourceId: string, index?: ArchiveIndexFile): Promise<TripDefinition[]> {
  const parsed = await readStoredDefinitions(sourceId);
  if (parsed?.length) return parsed;
  const recovered = index ? definitionsFromIndex(index) : [];
  return validateDefinitions(recovered);
}

/**
 * Trip definitions for the local index. A broken file is an error; an absent
 * or empty file is recoverable from that index's trip sections only.
 */
export async function loadLocalTripDefinitions(sourceId: string, index?: ArchiveIndexFile): Promise<TripDefinition[]> {
  const parsed = await readStoredDefinitions(sourceId);
  if (parsed?.length) return parsed;
  const recovered = index ? validateDefinitions(definitionsFromIndex(index)) : [];
  if (recovered.length) {
    await writeLocalTripDefinitions(sourceId, recovered);
    return recovered;
  }
  return [];
}

export async function writeLocalTripDefinitions(sourceId: string, definitions: TripDefinition[]): Promise<void> {
  await writeFileAtomic(localTripPath(sourceId), `${JSON.stringify(validateDefinitions(definitions), null, 2)}\n`);
}

export function localTripId(name: string | null, startDate: string): string {
  const slug = (name ?? "trip")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  return `local-trip-${slug || "trip"}-${startDate}`;
}
