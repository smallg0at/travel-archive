import type { ArchiveSourceSelection } from "@travel-archive/shared";
import { canWrite, isLocalMachine } from "./backend";
import type { LocalSourceOption } from "./backend";

const STORAGE_KEY = "archive-source-selection";
const listeners = new Set<(selection: ArchiveSourceSelection) => void>();
let localSources: LocalSourceOption[] = [];

function storedKey(): string {
  try {
    return localStorage.getItem(STORAGE_KEY) ?? "onedrive";
  } catch {
    return "onedrive";
  }
}

function parseKey(key: string): ArchiveSourceSelection | null {
  if (key === "onedrive") return { kind: "onedrive" };
  if (key === "all" && localSources.length > 0) return { kind: "all" };
  if (key.startsWith("local:")) {
    const sourceId = key.slice("local:".length);
    if (localSources.some((source) => source.sourceId === sourceId)) return { kind: "local", sourceId };
  }
  return null;
}

let selected: ArchiveSourceSelection = parseKey(storedKey()) ?? { kind: "onedrive" };

export function archiveSourceKey(selection: ArchiveSourceSelection = selected): string {
  if (selection.kind === "onedrive") return "onedrive";
  if (selection.kind === "all") return "all";
  return `local:${selection.sourceId}`;
}

export function currentArchiveSource(): ArchiveSourceSelection {
  return isLocalMachine && canWrite() ? selected : { kind: "onedrive" };
}

export function currentArchiveSourceKey(): string {
  return archiveSourceKey(currentArchiveSource());
}

export function activeLocalSourceId(): string | null {
  const source = currentArchiveSource();
  return source.kind === "local" ? source.sourceId : null;
}

/** Generation needs one writable target; All is a read/compose view only. */
export function canGenerateForCurrentArchive(): boolean {
  return canWrite() && currentArchiveSource().kind !== "all";
}

export function currentLocalSources(): LocalSourceOption[] {
  return [...localSources];
}

export function localSourceLabel(sourceId: string): string | null {
  return localSources.find((source) => source.sourceId === sourceId)?.label ?? null;
}

/** Reconciles the saved selector with the source registry. It never resolves mounts or scans. */
export function setLocalSourceOptions(sources: LocalSourceOption[] | null): boolean {
  if (sources === null) return false;
  const before = archiveSourceKey(selected);
  localSources = [...sources];
  const preferred = parseKey(storedKey());
  if (preferred) selected = preferred;
  else if (!parseKey(before)) {
    selected = { kind: "onedrive" };
    try {
      localStorage.setItem(STORAGE_KEY, "onedrive");
    } catch {
      // The session selection is still safe if storage is unavailable.
    }
  }
  const changed = archiveSourceKey(selected) !== before;
  if (changed) for (const listener of listeners) listener(selected);
  return changed;
}

export function selectArchiveSource(key: string): boolean {
  if (!isLocalMachine || !canWrite()) return false;
  const next = parseKey(key);
  if (!next || archiveSourceKey(next) === archiveSourceKey(selected)) return false;
  selected = next;
  try {
    localStorage.setItem(STORAGE_KEY, archiveSourceKey(next));
  } catch {
    // The source change still applies to this session.
  }
  for (const listener of listeners) listener(selected);
  return true;
}

export function onArchiveSourceChange(listener: (selection: ArchiveSourceSelection) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
