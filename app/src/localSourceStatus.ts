import type { PhotoRecord } from "@travel-archive/shared";

/** The part of the lightbox status element this module writes to. */
export interface LocalSourceStatusHost {
  textContent: string | null;
  hidden: boolean | string;
}

export interface LocalSourceStatusDeps {
  resolve(sourceId: string): Promise<{ status: string }>;
  label(sourceId: string): string | null;
  formatMessage(label: string): string;
  isCurrent(): boolean;
}

/**
 * Shows an inline offline message when a photo or video from a local source
 * cannot be loaded. Never starts a scan or resolves a mount on its own: the
 * caller only asks after a media request has already failed.
 */
export async function reportOfflineLocalSource(
  photo: PhotoRecord,
  host: LocalSourceStatusHost,
  deps: LocalSourceStatusDeps,
): Promise<boolean> {
  const source = photo.source;
  if (source?.kind !== "local") return false;

  let resolution: { status: string };
  try {
    resolution = await deps.resolve(source.sourceId);
  } catch {
    return false;
  }
  if (resolution.status === "online" || !deps.isCurrent()) return false;

  host.textContent = deps.formatMessage(deps.label(source.sourceId) ?? source.sourceId);
  host.hidden = false;
  return true;
}

export function clearLocalSourceStatus(host: LocalSourceStatusHost): void {
  host.textContent = "";
  host.hidden = true;
}
