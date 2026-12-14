/**
 * Pure helpers behind the title-bar source switcher. Kept free of DOM and
 * network code so the path labels, counts and thresholds can be tested alone.
 */
export type SourceMenuStatus = "checking" | "online" | "offline" | "ambiguous";

export interface PresenceSource {
  sourceId: string;
  label: string;
}

export interface SelectedSourcePresence {
  status: "offline" | "ambiguous";
  /** True when the selected key is one local source, false for the All view. */
  local: boolean;
  sourceIds: string[];
}

/**
 * Which registered local sources currently affect the selected view. Online
 * and still-checking sources produce no warning.
 */
export function selectedSourcePresence(
  selectedKey: string,
  sources: readonly PresenceSource[],
  statuses: ReadonlyMap<string, SourceMenuStatus>,
  onedriveAvailable = true,
): SelectedSourcePresence | null {
  const badStatus = (status: SourceMenuStatus | undefined): status is "offline" | "ambiguous" =>
    status === "offline" || status === "ambiguous";
  if (selectedKey === "all") {
    // All is still useful while any one archive answers. Warn only when
    // OneDrive and every registered local source are unavailable together.
    if (onedriveAvailable || !sources.length) return null;
    const allLocalDown = sources.every((source) => badStatus(statuses.get(source.sourceId)));
    if (!allLocalDown) return null;
    return {
      status: sources.some((source) => statuses.get(source.sourceId) === "offline") ? "offline" : "ambiguous",
      local: false,
      sourceIds: sources.map((source) => source.sourceId),
    };
  }
  if (!selectedKey.startsWith("local:")) return null;
  const sourceId = selectedKey.slice("local:".length);
  const status = statuses.get(sourceId);
  return badStatus(status) ? { status, local: true, sourceIds: [sourceId] } : null;
}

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
