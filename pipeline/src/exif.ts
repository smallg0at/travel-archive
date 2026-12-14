import exifr from "exifr";
import type { GeoPoint } from "@travel-archive/shared";

export interface ExifResult {
  takenAt: string | null;
  gps: GeoPoint | null;
}

export async function extractExif(buffer: Buffer): Promise<ExifResult> {
  return extractExifFromInput(buffer);
}

/**
 * Parses metadata directly from a file path. exifr's Node reader handles this
 * in chunks, so scanning a large local image does not require loading its full
 * contents into memory.
 */
export async function extractExifFile(filePath: string): Promise<ExifResult> {
  return extractExifFromInput(filePath);
}

async function extractExifFromInput(input: Buffer | string): Promise<ExifResult> {
  const [gps, tags] = await Promise.all([
    exifr.gps(input).catch(() => null),
    exifr.parse(input, ["DateTimeOriginal", "CreateDate"]).catch(() => null),
  ]);

  const rawDate = tags?.DateTimeOriginal ?? tags?.CreateDate ?? null;

  return {
    takenAt: rawDate ? new Date(rawDate).toISOString() : null,
    gps: gps ? { lat: gps.latitude, lon: gps.longitude } : null,
  };
}

