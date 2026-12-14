import { canWrite, isLocalMachine, listLocalSources } from "./backend";
import type { LocalSourceOption } from "./backend";
import {
  archiveSourceKey,
  currentArchiveSource,
  currentArchiveSourceKey,
  onArchiveSourceChange,
  selectArchiveSource,
  setLocalSourceOptions,
} from "./archiveSource";
import { ui } from "./i18n";

let ready = false;
let onChange: (() => void) | null = null;
let removeListener: (() => void) | null = null;
let localSourceOptions: LocalSourceOption[] = [];

function render(): void {
  const host = document.getElementById("archive-source-picker");
  if (!host) return;
  const sources = localSourceOptions;
  if (!isLocalMachine || !canWrite() || sources.length === 0) {
    host.hidden = true;
    host.replaceChildren();
    return;
  }

  const label = document.createElement("label");
  label.className = "archive-source-picker-label";
  label.textContent = ui.nav.sourceLabel;
  label.htmlFor = "archive-source-select";

  const select = document.createElement("select");
  select.id = "archive-source-select";
  select.className = "set-select archive-source-select";
  select.setAttribute("aria-label", ui.nav.sourceLabel);

  const options = [
    { key: "onedrive", label: ui.settings.oneDrive },
    ...sources.map((source) => ({ key: `local:${source.sourceId}`, label: source.label })),
    { key: "all", label: ui.nav.allSources },
  ];
  for (const option of options) {
    const node = document.createElement("option");
    node.value = option.key;
    node.textContent = option.label;
    select.appendChild(node);
  }
  select.value = currentArchiveSourceKey();
  select.addEventListener("change", () => {
    selectArchiveSource(select.value);
  });
  host.replaceChildren(label, select);
  host.hidden = false;
}

export async function initArchiveSourceSelector(onSourceChange: () => void): Promise<void> {
  onChange = onSourceChange;
  removeListener?.();
  removeListener = onArchiveSourceChange(() => {
    render();
    if (ready) onChange?.();
  });
  await refreshArchiveSourceOptions();
  ready = true;
}

/** Re-read only the registry after a source is registered or removed. No mount resolution or scan. */
export async function refreshArchiveSourceOptions(): Promise<void> {
  localSourceOptions = (await listLocalSources()) ?? [];
  setLocalSourceOptions(localSourceOptions);
  render();
}

export function archiveSourceSelection(): ReturnType<typeof currentArchiveSource> {
  return currentArchiveSource();
}

export function archiveSourceParam(): string {
  return archiveSourceKey();
}
