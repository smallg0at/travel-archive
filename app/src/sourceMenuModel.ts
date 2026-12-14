/**
 * Pure helpers behind the title-bar source switcher. Kept free of DOM and
 * network code so the path labels, counts and thresholds can be tested alone.
 */
export type SourceMenuStatus = "checking" | "online" | "offline" | "ambiguous";

export interface SourcePathSource {
  lastMountPath: string | null;
  relativeDir: string;
}

/** A readable mount hint such as `F:\Photos`; never a new path or identity. */
export function localSourcePathHint(source: SourcePathSource): string {
  const relative = source.relativeDir
    .split("/")
    .filter(Boolean)
    .join("\\");
  if (!source.lastMountPath) return relative;
  const root = source.lastMountPath.replace(/[\\/]+$/, "");
  if (!relative) return source.lastMountPath;
  return source.lastMountPath.includes("/") && !source.lastMountPath.includes("\\")
    ? `${root}/${source.relativeDir}`
    : `${root}\\${relative}`;
}

/** Total photos in a composed view; null while any part is still unknown. */
export function allSourcesCount(
  counts: ReadonlyMap<string, number | null>,
  localKeys: readonly string[],
): number | null {
  const parts = [counts.get("onedrive") ?? null, ...localKeys.map((key) => counts.get(key) ?? null)];
  if (parts.some((part) => part === null)) return null;
  return parts.reduce((sum: number, part) => sum + (part as number), 0);
}

/** Photo count from an archive index, or null when no index was served. */
export function indexPhotoCount(index: { months?: { photoCount?: number }[] } | null | undefined): number | null {
  if (!index || !Array.isArray(index.months)) return null;
  return index.months.reduce((sum, month) => sum + (Number.isFinite(month.photoCount) ? Number(month.photoCount) : 0), 0);
}
