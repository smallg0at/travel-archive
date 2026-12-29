import type { ArchiveIndexFile } from "@travel-archive/shared";
import {
  canWrite,
  checkLocalSource,
  fetchLocalArchiveFile,
  isLocalMachine,
  listLocalSources,
  oobeState,
} from "./backend";
import type { LocalSourceOption } from "./backend";
import {
  archiveSourceKey,
  currentArchiveSource,
  currentArchiveSourceKey,
  isOneDriveAvailable,
  onArchiveSourceChange,
  selectArchiveSource,
  setLocalSourceOptions,
  setOneDriveAvailability,
} from "./archiveSource";
import { contentHealth, onContentHealthChange, syncContentHealth } from "./contentStatus";
import { icon } from "./icons";
import { num, ui } from "./i18n";
import {
  allSourcesCount,
  indexPhotoCount,
  localSourcePathHint,
  selectedSourcePresence,
  type SourceMenuStatus,
} from "./sourceMenuModel";

const COUNT_TTL_MS = 30_000;
const STATUS_POLL_MS = 8_000;
const STATUS_FORCE_TTL_MS = 2_000;

const SOURCE_ICON_PATHS = {
  cloud:
    "M12 5.5a4.5 4.5 0 0 0-4.5 4.29.75.75 0 0 1-.74.71H6.5a3 3 0 1 0 0 6h11a3 3 0 1 0 0-6h-.26a.75.75 0 0 1-.74-.71A4.5 4.5 0 0 0 12 5.5M6.08 9.02a6 6 0 0 1 11.84 0A4.5 4.5 0 0 1 17.5 18h-11a4.5 4.5 0 0 1-.42-8.98",
  folder:
    "M3.5 6.25V8h4.63q.31 0 .53-.22l1.53-1.53-1.53-1.53a.8.8 0 0 0-.53-.22H5.25c-.97 0-1.75.78-1.75 1.75m-1.5 0C2 4.45 3.46 3 5.25 3h2.88c.6 0 1.17.24 1.59.66l1.84 1.84h7.19c1.8 0 3.25 1.46 3.25 3.25v9c0 1.8-1.46 3.25-3.25 3.25H5.25A3.25 3.25 0 0 1 2 17.75zM3.5 9.5v8.25c0 .97.78 1.75 1.75 1.75h13.5c.97 0 1.75-.78 1.75-1.75v-9c0-.97-.78-1.75-1.75-1.75h-7.19L9.72 8.84c-.42.42-1 .66-1.6.66z",
  library:
    "M4 3h1a2 2 0 0 1 2 1.85V19a2 2 0 0 1-1.85 2H4a2 2 0 0 1-2-1.85V5a2 2 0 0 1 1.85-2zh1zm6 0h1a2 2 0 0 1 2 1.85V19a2 2 0 0 1-1.85 2H10a2 2 0 0 1-2-1.85V5a2 2 0 0 1 1.85-2zh1zm6.97 2a2 2 0 0 1 1.9 1.35l.04.15 3.02 11.75a2 2 0 0 1-1.3 2.39l-.14.04-.97.25q-.26.06-.5.06a2 2 0 0 1-1.89-1.34l-.05-.16-3.01-11.74a2 2 0 0 1 1.3-2.4l.14-.04.97-.25q.24-.06.5-.06M5 4.5H4a.5.5 0 0 0-.5.41V19c0 .24.18.45.41.5H5a.5.5 0 0 0 .5-.41V5a.5.5 0 0 0-.41-.5zm6 0h-1a.5.5 0 0 0-.5.41V19c0 .24.18.45.41.5H11a.5.5 0 0 0 .5-.41V5a.5.5 0 0 0-.41-.5zm5.98 2h-.07l-.06.02-.97.24a.5.5 0 0 0-.38.51l.02.1 3.02 11.75c.06.26.3.37.48.37h.06l.06-.01.97-.25a.5.5 0 0 0 .38-.52l-.02-.09-3.01-11.74a.5.5 0 0 0-.48-.38",
} as const;

type SourceKind = "all" | "onedrive" | "local";

interface DisplaySource {
  key: string;
  kind: SourceKind;
  label: string;
  subtitle?: string;
  count: number | null;
  status?: SourceMenuStatus;
  selected: boolean;
}

let ready = false;
let onChange: (() => void) | null = null;
let removeListener: (() => void) | null = null;
let localSourceOptions: LocalSourceOption[] = [];
let counts = new Map<string, number | null>();
let countsAt = 0;
let statuses = new Map<string, SourceMenuStatus>();
let pendingCounts: Promise<void> | null = null;
let pendingStatuses: Promise<void> | null = null;
let statusesQueued = false;
let lastStatusAt = 0;
let statusTimer: number | null = null;
let monitorListenersAttached = false;
let contentListenerAttached = false;
const statusListeners = new Set<() => void>();
let notice: HTMLDivElement | null = null;

let menu: HTMLDivElement | null = null;
let openTrigger: HTMLButtonElement | null = null;
let globalListenersAttached = false;

function sourceIcon(kind: SourceKind, className: string): string {
  const path = kind === "all" ? SOURCE_ICON_PATHS.library : kind === "local" ? SOURCE_ICON_PATHS.folder : SOURCE_ICON_PATHS.cloud;
  const cls = className ? ` class="${className}"` : "";
  return `<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true"${cls}><path d="${path}"/></svg>`;
}

function effectiveSelectedKey(): string {
  const key = currentArchiveSourceKey();
  if (key === "onedrive" && isOneDriveAvailable()) return key;
  if (key === "all" && isOneDriveAvailable() && localSourceOptions.length > 0) return key;
  if (key.startsWith("local:") && localSourceOptions.some((source) => `local:${source.sourceId}` === key)) return key;
  if (localSourceOptions.length > 0) return localKey(localSourceOptions[0]);
  return "onedrive";
}

function localKey(source: LocalSourceOption): string {
  return `local:${source.sourceId}`;
}

function describeSource(key: string): DisplaySource {
  const selected = effectiveSelectedKey() === key;
  if (key === "all") {
    return {
      key,
      kind: "all",
      label: ui.nav.allSources,
      count: allSourcesCount(counts, localSourceOptions.map(localKey)),
      selected,
    };
  }
  if (key.startsWith("local:")) {
    const sourceId = key.slice("local:".length);
    const source = localSourceOptions.find((item) => item.sourceId === sourceId);
    if (source) {
      return {
        key,
        kind: "local",
        label: source.label,
        subtitle: localSourcePathHint(source),
        count: counts.get(key) ?? null,
        status: statuses.get(source.sourceId),
        selected,
      };
    }
  }
  return {
    key: "onedrive",
    kind: "onedrive",
    label: ui.settings.oneDrive,
    subtitle: ui.nav.sourceCloudHint,
    count: counts.get("onedrive") ?? null,
    selected: effectiveSelectedKey() === "onedrive",
  };
}

interface SelectedPresence {
  status: "offline" | "ambiguous";
  short: string;
  long: string;
  notice: string;
}

function presenceForSelected(key: string): SelectedPresence | null {
  const selected = selectedSourcePresence(
    key,
    localSourceOptions,
    statuses,
    contentHealth() === "ok",
  );
  if (!selected) return null;
  if (selected.local) {
    const label = localSourceOptions.find((source) => source.sourceId === selected.sourceIds[0])?.label ?? selected.sourceIds[0];
    const notice =
      selected.status === "offline"
        ? ui.nav.sourceOfflineBanner(label)
        : ui.nav.sourceAmbiguousBanner(label);
    return { status: selected.status, short: "", long: notice, notice };
  }
  const notice = ui.nav.sourceAllOfflineBanner;
  return { status: "offline", short: "", long: notice, notice };
}

function createTrigger(host: HTMLElement): HTMLButtonElement {
  const trigger = document.createElement("button");
  trigger.type = "button";
  trigger.className = "source-trigger";
  trigger.setAttribute("aria-haspopup", "menu");
  trigger.setAttribute("aria-expanded", "false");
  trigger.innerHTML = `<span class="source-trigger-icon"></span><span class="source-trigger-name"></span><span class="source-trigger-status" hidden></span>${icon("twisty", 12, "source-trigger-chevron")}`;
  trigger.addEventListener("click", (event) => {
    event.stopPropagation();
    if (openTrigger === trigger && menu && !menu.hidden) closeMenu();
    else openMenu(trigger, effectiveSelectedKey());
  });
  trigger.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      openMenu(trigger, effectiveSelectedKey());
    }
  });
  host.appendChild(trigger);
  return trigger;
}

function paintTrigger(trigger: HTMLButtonElement, source: DisplaySource): void {
  const presence = presenceForSelected(source.key);
  trigger.dataset.sourceKey = source.key;
  trigger.dataset.status = presence?.status ?? "online";
  if (trigger.dataset.sourceKind !== source.kind) {
    trigger.dataset.sourceKind = source.kind;
    trigger.querySelector(".source-trigger-icon")!.innerHTML = sourceIcon(source.kind, "source-svg");
  }
  trigger.querySelector(".source-trigger-name")!.textContent = source.label;
  const status = trigger.querySelector<HTMLElement>(".source-trigger-status")!;
  status.hidden = !presence;
  // A dot keeps short source names readable in the 230px sidebar; the
  // accessible label, tooltip, menu row and inline notice carry the words.
  status.textContent = "";
  status.classList.toggle("is-dot-only", !!presence);
  trigger.setAttribute(
    "aria-label",
    `${ui.nav.sourceLabel}: ${source.label}${presence ? ` · ${presence.long}` : ""}`,
  );
  trigger.title = presence ? `${source.label} · ${presence.long}` : source.label;
  trigger.setAttribute("aria-expanded", String(openTrigger === trigger && !!menu && !menu.hidden));
}

function ensureNotice(): HTMLDivElement {
  if (notice) return notice;
  const node = document.createElement("div");
  node.id = "local-source-notice";
  // Reuse the same Fluent-style toast card as serverStatus/contentStatus.
  node.className = "server-banner";
  node.setAttribute("role", "status");
  node.setAttribute("aria-live", "polite");
  const text = document.createElement("span");
  text.className = "server-banner-text";
  node.appendChild(text);
  node.hidden = true;
  let stack = document.getElementById("toasts");
  if (!stack) {
    stack = document.createElement("div");
    stack.id = "toasts";
    document.body.appendChild(stack);
  }
  stack.appendChild(node);
  notice = node;
  return node;
}

function renderPresenceNotice(): void {
  if (!isLocalMachine || !canWrite()) {
    if (notice) notice.hidden = true;
    return;
  }
  const presence = presenceForSelected(effectiveSelectedKey());
  if (!presence) {
    if (notice) notice.hidden = true;
    return;
  }
  const node = ensureNotice();
  node.querySelector(".server-banner-text")!.textContent = presence.notice;
  node.hidden = false;
}

function render(): void {
  const available = isLocalMachine && canWrite();
  if (!available && openTrigger) closeMenu(false);
  for (const slot of document.querySelectorAll<HTMLElement>("[data-source-slot]")) {
    const host = slot.querySelector<HTMLElement>("[data-source-picker-host]");
    slot.hidden = !available;
    if (!available || !host) {
      host?.replaceChildren();
      continue;
    }
    const trigger = host.querySelector<HTMLButtonElement>(".source-trigger") ?? createTrigger(host);
    paintTrigger(trigger, describeSource(effectiveSelectedKey()));
  }
  renderPresenceNotice();
}

function menuItems(): HTMLButtonElement[] {
  if (!menu) return [];
  return [...menu.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"], [role="menuitem"]')];
}

function focusSelectedItem(): void {
  const items = menuItems();
  const selected = items.find((item) => item.getAttribute("aria-checked") === "true");
  (selected ?? items[0])?.focus();
}

function buildItem(source: DisplaySource): HTMLButtonElement {
  const item = document.createElement("button");
  item.type = "button";
  item.className = "source-item";
  item.dataset.sourceKey = source.key;
  item.setAttribute("role", "menuitemradio");
  item.setAttribute("aria-checked", String(source.selected));
  if (source.selected) item.classList.add("selected");

  const iconHost = document.createElement("span");
  iconHost.className = "source-item-visual";
  iconHost.innerHTML = sourceIcon(source.kind, "source-item-icon");
  item.appendChild(iconHost);

  const text = document.createElement("span");
  text.className = "source-item-text";
  const name = document.createElement("span");
  name.className = "source-item-name";
  name.textContent = source.label;
  text.appendChild(name);
  if (source.subtitle) {
    const subtitle = document.createElement("span");
    subtitle.className = "source-item-sub";
    subtitle.textContent = source.subtitle;
    if (source.kind === "local") subtitle.title = source.subtitle;
    if (source.kind === "local" && (source.status === "offline" || source.status === "ambiguous")) {
      const status = document.createElement("span");
      status.className = "source-item-status";
      status.textContent = ` · ${source.status === "ambiguous" ? ui.settings.localSourceAmbiguous : ui.settings.localSourceOffline}`;
      subtitle.appendChild(status);
    }
    text.appendChild(subtitle);
  }
  item.appendChild(text);

  const meta = document.createElement("span");
  meta.className = "source-item-meta";
  if (source.count !== null) {
    meta.textContent = num(source.count);
    meta.setAttribute("aria-label", ui.common.photos(source.count));
  }
  item.appendChild(meta);

  item.addEventListener("click", () => {
    closeMenu(false);
    selectArchiveSource(source.key);
  });
  return item;
}

function buildMenu(): void {
  if (!menu) return;
  const selectedKey = effectiveSelectedKey();
  const hasOneDrive = isOneDriveAvailable();
  menu.replaceChildren();

  const divider = () => {
    const line = document.createElement("div");
    line.className = "source-menu-divider";
    line.setAttribute("role", "separator");
    return line;
  };

  if (hasOneDrive && localSourceOptions.length > 0) {
    menu.appendChild(buildItem(describeSource("all")));
    menu.appendChild(divider());
  }

  if (hasOneDrive || localSourceOptions.length > 0) {
    const groupLabel = document.createElement("div");
    groupLabel.className = "source-menu-group";
    groupLabel.setAttribute("role", "presentation");
    groupLabel.textContent = hasOneDrive ? ui.nav.sourceGroup : ui.settings.localSources;
    menu.appendChild(groupLabel);
    if (hasOneDrive) menu.appendChild(buildItem(describeSource("onedrive")));
    for (const source of localSourceOptions) menu.appendChild(buildItem(describeSource(localKey(source))));
  }

  menu.appendChild(divider());
  const manage = document.createElement("button");
  manage.type = "button";
  manage.className = "source-item source-item-action";
  manage.dataset.sourceKey = "manage";
  manage.setAttribute("role", "menuitem");
  manage.innerHTML = `<span class="source-item-visual">${sourceIcon("local", "source-item-icon")}</span><span class="source-item-text"><span class="source-item-name"></span></span>`;
  manage.querySelector(".source-item-name")!.textContent = ui.nav.sourceManage;
  manage.addEventListener("click", () => {
    closeMenu(false);
    location.hash = "#settings/local-sources";
    // Album navigation follows popstate, not hashchange; notify it after the
    // address changes so Settings opens directly on the local-sources pane.
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  menu.appendChild(manage);
  void selectedKey;
}

function ensureMenu(): HTMLDivElement {
  if (menu) return menu;
  const node = document.createElement("div");
  node.id = "source-flyout";
  node.className = "source-flyout";
  node.hidden = true;
  node.setAttribute("role", "menu");
  node.setAttribute("aria-label", ui.nav.sourceLabel);
  node.addEventListener("keydown", (event) => {
    if (!menu || menu.hidden) return;
    const items = menuItems();
    if (!items.length) return;
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      items[(index + 1 + items.length) % items.length].focus();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      items[(index - 1 + items.length) % items.length].focus();
    } else if (event.key === "Home") {
      event.preventDefault();
      items[0].focus();
    } else if (event.key === "End") {
      event.preventDefault();
      items[items.length - 1].focus();
    } else if (event.key === "Tab") {
      closeMenu(false);
    }
  });
  document.body.appendChild(node);
  menu = node;
  return node;
}

function positionMenu(): void {
  if (!menu || !openTrigger || menu.hidden) return;
  const rect = openTrigger.getBoundingClientRect();
  const width = menu.offsetWidth || 248;
  const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
  menu.style.left = `${left}px`;
  menu.style.top = `${rect.bottom + 4}px`;
}

function onDocumentPointerDown(event: PointerEvent): void {
  const target = event.target;
  if (!(target instanceof Element)) return;
  if (menu?.contains(target)) return;
  if (target.closest(".source-trigger")) return;
  closeMenu(false);
}

function onWindowKeyDown(event: KeyboardEvent): void {
  if (event.key !== "Escape" || !menu || menu.hidden) return;
  event.preventDefault();
  closeMenu(true);
}

function onWindowResize(): void {
  closeMenu(false);
}

function closeMenu(restoreFocus = true): void {
  const trigger = openTrigger;
  openTrigger = null;
  if (menu && !menu.hidden) {
    menu.hidden = true;
    menu.replaceChildren();
  }
  for (const button of document.querySelectorAll<HTMLButtonElement>(".source-trigger")) {
    button.setAttribute("aria-expanded", "false");
  }
  if (globalListenersAttached) {
    document.removeEventListener("pointerdown", onDocumentPointerDown, true);
    window.removeEventListener("keydown", onWindowKeyDown, true);
    window.removeEventListener("resize", onWindowResize);
    globalListenersAttached = false;
  }
  if (restoreFocus && trigger?.isConnected) trigger.focus();
}

function openMenu(trigger: HTMLButtonElement, selectedKey: string): void {
  void selectedKey;
  if (openTrigger && openTrigger !== trigger) closeMenu(false);
  openTrigger = trigger;
  trigger.setAttribute("aria-expanded", "true");
  const node = ensureMenu();
  node.hidden = false;
  buildMenu();
  positionMenu();
  focusSelectedItem();
  if (!globalListenersAttached) {
    document.addEventListener("pointerdown", onDocumentPointerDown, true);
    window.addEventListener("keydown", onWindowKeyDown, true);
    window.addEventListener("resize", onWindowResize);
    globalListenersAttached = true;
  }
  void loadMenuData();
}

function updateOpenMenu(): void {
  if (!menu || menu.hidden) return;
  const active = document.activeElement instanceof HTMLElement && menu.contains(document.activeElement)
    ? document.activeElement.dataset.sourceKey
    : null;
  buildMenu();
  positionMenu();
  const items = menuItems();
  const target = active ? items.find((item) => item.dataset.sourceKey === active) : null;
  (target ?? items.find((item) => item.getAttribute("aria-checked") === "true") ?? items[0])?.focus();
}

async function loadCounts(sources: LocalSourceOption[]): Promise<void> {
  const keys = [...(isOneDriveAvailable() ? ["onedrive"] : []), ...sources.map(localKey)];
  const next = new Map<string, number | null>();
  await Promise.all(
    keys.map(async (key) => {
      const result = await fetchLocalArchiveFile<ArchiveIndexFile>(`local/view/index?source=${encodeURIComponent(key)}`);
      next.set(key, result.reachable && result.data ? indexPhotoCount(result.data) : null);
    }),
  );
  counts = next;
  countsAt = Date.now();
  updateOpenMenu();
}

export function localSourceStatus(sourceId: string): SourceMenuStatus | undefined {
  return statuses.get(sourceId);
}

export function onLocalSourceStatusChange(listener: () => void): () => void {
  statusListeners.add(listener);
  return () => statusListeners.delete(listener);
}

/**
 * Check registered source folders against their recorded mount. This only
 * stats the folder and its marker on the host; it never scans, never writes
 * archive data, and never enumerates unrelated volumes.
 */
async function refreshSourceStatuses(): Promise<void> {
  if (!isLocalMachine || !canWrite()) return;
  if (pendingStatuses) {
    statusesQueued = true;
    return pendingStatuses;
  }
  const snapshot = [...localSourceOptions];
  if (!snapshot.length) {
    const changed = statuses.size > 0;
    statuses = new Map();
    lastStatusAt = Date.now();
    if (changed) {
      for (const listener of [...statusListeners]) listener();
      render();
    }
    return;
  }
  const work = (async () => {
    const next = new Map<string, SourceMenuStatus>();
    await Promise.all(
      snapshot.map(async (source) => {
        try {
          const result = await checkLocalSource(source.sourceId);
          next.set(source.sourceId, result.status);
        } catch {
          // A failed network check is unknown, not proof that a folder vanished.
          next.set(source.sourceId, statuses.get(source.sourceId) ?? "checking");
        }
      }),
    );
    const currentIds = new Set(localSourceOptions.map((source) => source.sourceId));
    const applied = new Map([...next].filter(([id]) => currentIds.has(id)));
    let changed = applied.size !== statuses.size;
    if (!changed) {
      for (const [id, status] of applied) {
        if (statuses.get(id) !== status) {
          changed = true;
          break;
        }
      }
    }
    lastStatusAt = Date.now();
    statuses = applied;
    if (changed) {
      for (const listener of [...statusListeners]) listener();
      render();
      if (menu && !menu.hidden) updateOpenMenu();
    }
  })();
  pendingStatuses = work
    .catch(() => undefined)
    .finally(() => {
      pendingStatuses = null;
      if (statusesQueued) {
        statusesQueued = false;
        void refreshSourceStatuses();
      }
    });
  return pendingStatuses;
}

function startStatusMonitor(): void {
  if (!isLocalMachine || !canWrite()) return;
  if (statusTimer === null) {
    statusTimer = window.setInterval(() => {
      if (document.visibilityState !== "hidden") void refreshSourceStatuses();
    }, STATUS_POLL_MS);
  }
  if (!monitorListenersAttached) {
    monitorListenersAttached = true;
    const wake = () => {
      if (document.visibilityState !== "hidden") void refreshSourceStatuses();
    };
    window.addEventListener("focus", wake);
    document.addEventListener("visibilitychange", wake);
  }
}

function loadMenuData(): void {
  const sources = [...localSourceOptions];
  if (Date.now() - countsAt > COUNT_TTL_MS && !pendingCounts) {
    pendingCounts = loadCounts(sources)
      .catch(() => undefined)
      .finally(() => {
        pendingCounts = null;
      });
  }
  if (Date.now() - lastStatusAt > STATUS_FORCE_TTL_MS) void refreshSourceStatuses();
}

export async function initArchiveSourceSelector(onSourceChange: () => void): Promise<void> {
  onChange = onSourceChange;
  removeListener?.();
  removeListener = onArchiveSourceChange(() => {
    render();
    if (ready) {
      void refreshSourceStatuses();
      onChange?.();
    }
  });
  if (!contentListenerAttached) {
    contentListenerAttached = true;
    onContentHealthChange(() => {
      render();
      if (menu && !menu.hidden) updateOpenMenu();
    });
  }
  syncContentHealth();
  await refreshArchiveSourceOptions();
  ready = true;
  startStatusMonitor();
}

/** Re-read only the registry after a source is registered, renamed or removed. Checks presence read-only. */
export async function refreshArchiveSourceOptions(): Promise<void> {
  const [sources, state] = await Promise.all([listLocalSources(), oobeState()]);
  if (typeof state?.oneDriveAvailable === "boolean") setOneDriveAvailability(state.oneDriveAvailable);
  localSourceOptions = sources ?? [];
  setLocalSourceOptions(localSourceOptions);
  countsAt = 0;
  const next = new Map<string, SourceMenuStatus>();
  for (const source of localSourceOptions) next.set(source.sourceId, statuses.get(source.sourceId) ?? "checking");
  statuses = next;
  lastStatusAt = 0;
  render();
  if (menu && !menu.hidden) {
    buildMenu();
    positionMenu();
  }
  if (isLocalMachine && canWrite()) void refreshSourceStatuses();
}

export function archiveSourceSelection(): ReturnType<typeof currentArchiveSource> {
  return currentArchiveSource();
}

export function archiveSourceParam(): string {
  return archiveSourceKey();
}
