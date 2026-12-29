import type {
  ArchiveIndexFile,
  ArchiveStatus,
  AutostartStatus,
  ConfigStatus,
  FirewallStatus,
  JobRecord,
  ProviderOption,
  RemoteAccessStatus,
  SyncState,
  SyncStatus,
} from "@travel-archive/shared";
import {
  archiveStatus,
  allowThroughFirewall,
  autostartStatus,
  canWrite,
  checkHealth,
  fetchLocalArchiveFile,
  getConfig,
  getFirewallStatus,
  clearCache,
  remoteAccessStatus,
  restartServer,
  saveSyncSettings,
  setAutostart,
  setRemoteAccess,
  setPin,
  saveConfig,
  startSync,
  startScan,
  listLocalSources,
  registerLocalSource,
  inspectLocalUsbMirror,
  importOrSyncLocalUsbMirror,
  LocalSourceRequestError,
  removeLocalSource,
  renameLocalSource,
  resolveLocalSource,
  setLocalSourceMirror,
  startLocalScan,
  syncStatus,
  testNotification,
  oobeState,
  validateGeneration,
  watchJob,
  isLocalMachine,
  type ConflictChoice,
  type ScanMode,
  type LocalSourceOption,
  type LocalSourceResolution,
  type LocalUsbImportResult,
  type LocalUsbMirrorSummary,
} from "./backend";
import { el } from "./photoUi";
import { icon } from "./icons";
import { legalText } from "./legalText";
import { updateRow } from "./updateRow";
import { createFolderPanel } from "./photoFolder";
import { renderDensityControl, getCachedIndex, formatMonthLabel } from "./album";
import { resetSidebarWidth } from "./chrome";
import { renderThemeControl } from "./theme";
import { renderContentLanguageControl } from "./contentLang";
import { fmtDate, jobPhase, num, ui } from "./i18n";
import qrcode from "qrcode-generator";
import { checkProvider, keyState, providerChoice, providerName } from "./providerChoice";
import { button, card, listCard, labelledInput, row, section, setPathValue, setRowValue } from "./settingsUi";
import { privacySections } from "./privacySettings";
import { renderSettingsSection } from "./renderSettings";
import { oneDriveConnectSection } from "./oneDriveConnect";
import { localSourceStatus, onLocalSourceStatusChange, refreshArchiveSourceOptions } from "./sourceSelector";
import { refreshCurrentArchive } from "./dayEdit";

/**
 * Settings, as a page rather than a popup.
 *
 * It used to be a 230px floating panel holding two controls, which is no longer
 * anywhere near enough: sync needs a status, a resolver and progress, and
 * "what is kept on this device" needs a list. It renders into `#content` like a
 * trip or a month and is reached from the sidebar, which is also what the
 * burger menu was asked to become.
 *
 * Everything here is read from the server. With no server — the phone — the
 * page says so rather than showing dead controls, since the archive is still
 * perfectly readable without one.
 */

/** Read at use rather than captured here: the language can still be applied in place while the app starts. */
const stateLabel = (state: SyncState): string => ui.settings.syncState[state];

/** Green for settled, amber for "something to do", red only for a real decision. */
const STATE_TONE: Record<SyncState, string> = {
  "in-sync": "ok",
  behind: "warn",
  ahead: "warn",
  conflict: "bad",
  "never-synced": "warn",
  offline: "muted",
};

const mb = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

function relative(iso: string | null): string {
  if (!iso) return ui.settings.never;
  const seconds = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (seconds < 60) return ui.settings.justNow;
  if (seconds < 3600) return ui.settings.minutesAgo(Math.round(seconds / 60));
  if (seconds < 86400) return ui.settings.hoursAgo(Math.round(seconds / 3600));
  return fmtDate(new Date(iso), {});
}

/**
 * The conflict resolver.
 *
 * Two choices, each named for what it does to the data rather than which side
 * it prefers — "keep local" never says whether the other copy survives, and
 * both of these destroy one copy. Shown with both timestamps so the choice is
 * informed rather than a coin toss.
 */
function conflictBlock(status: SyncStatus, rerun: (r: ConflictChoice) => void): HTMLElement {
  const box = el<HTMLElement>(`
    <div class="set-conflict">
      <p class="set-conflict-lead"></p>
      <div class="set-conflict-sides"></div>
      <div class="set-conflict-actions"></div>
    </div>
  `);
  box.querySelector(".set-conflict-lead")!.textContent = ui.settings.conflictLead;

  const sides = box.querySelector(".set-conflict-sides")!;
  sides.appendChild(row(ui.settings.thisDevice, relative(status.localGeneratedAt)));
  sides.appendChild(row(ui.settings.oneDrive, relative(status.remoteLastModified)));

  const actions = box.querySelector(".set-conflict-actions")!;
  actions.appendChild(button(ui.settings.uploadMine, () => rerun("upload-mine"), "danger"));
  actions.appendChild(button(ui.settings.replaceMine, () => rerun("replace-mine"), "danger"));
  return box;
}

let refreshTimer: ReturnType<typeof setInterval> | null = null;

/**
 * Where the page keeps its live state.
 *
 * Settings used to rebuild itself by calling `showSettings()` again after every
 * button press, which meant a full teardown plus both status round trips — the
 * reason a sync button felt like a page load. Sections now register an updater
 * and the page mutates in place; nothing below re-renders `#content`.
 */
const updaters: ((status: SyncStatus) => void)[] = [];
/**
 * Live job subscriptions, dropped when the page is left.
 *
 * Settings is rebuilt on every open — unlike the Generate panel, which is
 * constructed once and moved into the page precisely so a running job survives
 * being navigated away from. Without these the streams would pile up one per
 * visit; without the reattach in `followRunningJob` the progress would vanish
 * the moment you closed Settings during a scan, which is what happened.
 */
const watchers: (() => void)[] = [];

/**
 * Shows a job's progress in `line`, and re-enables `busy` when it ends.
 *
 * Used both for a job this page just started and for one found already running,
 * so a reattached scan looks exactly like one you watched from the beginning.
 */
function followJob(
  job: JobRecord,
  line: HTMLElement,
  busy: HTMLButtonElement | HTMLButtonElement[] | null,
  onDone: () => void,
): void {
  line.hidden = false;
  const busyButtons = busy ? (Array.isArray(busy) ? busy : [busy]) : [];
  for (const button of busyButtons) button.disabled = true;
  const stop = watchJob(job.id, (j) => {
    const p = j.progress;
    line.textContent =
      j.status === "running" || j.status === "queued"
        ? `${jobPhase(p.phase)}${p.total ? ui.settings.ofTotal(p.done, p.total) : ""}`
        : j.status === "failed"
          ? ui.settings.failed(j.error ?? ui.edit.unknownError)
          : (p.message ?? ui.settings.finished);
    if (j.status !== "running" && j.status !== "queued") {
      stop();
      for (const button of busyButtons) button.disabled = false;
      onDone();
    }
  });
  watchers.push(stop);
}

/**
 * Reattaches to a job of this kind that is already running.
 *
 * Asked of `/health` rather than remembered locally, so it also finds a job
 * started from the CLI, from another tab, or from an earlier visit to this
 * page — the case that made closing Settings mid-scan lose the progress.
 */
function followRunningJob(kind: JobRecord["kind"], line: HTMLElement, busy: HTMLButtonElement | null, onDone: () => void): void {
  void checkHealth().then((health) => {
    const running = health?.running;
    if (running && running.kind === kind && document.querySelector(".set-section")) {
      followJob(running, line, busy, onDone);
    }
  });
}

/** Separate from the sync updaters: these are fed by `archiveStatus`, not `syncStatus`. */
const archiveUpdaters: ((archive: ArchiveStatus | null) => void)[] = [];
let inFlight = false;

/** Re-reads the library totals. Cheap now that they come from the local mirror. */
async function refreshArchive(): Promise<void> {
  const next = await archiveStatus();
  if (document.querySelector(".set-section")) for (const update of archiveUpdaters) update(next);
}

function applyStatus(status: SyncStatus): void {
  for (const update of updaters) update(status);
}

/**
 * Asks for a checked status and applies it.
 *
 * Guarded against overlap because this is called from the poll, from every
 * button, and once on open: two eTag comparisons in flight would race to write
 * the same labels, and the loser could be the older answer.
 */
async function refreshStatus(): Promise<void> {
  if (inFlight) return;
  inFlight = true;
  try {
    const next = await syncStatus();
    if (next && document.querySelector(".set-section")) applyStatus(next);
  } finally {
    inFlight = false;
  }
}

/** Stops the panel's polling. Called when the view changes. */
export function releaseSettings(): void {
  if (refreshTimer) clearInterval(refreshTimer);
  refreshTimer = null;
  updaters.length = 0;
  archiveUpdaters.length = 0;
  for (const stop of watchers.splice(0)) stop();
}

/**
 * One pane of Settings: what a task needs, in reading order.
 *
 * `build` is lazy so a pane's sections are constructed when it is opened; the
 * archive pane builds immediately, because it is the one that paints first.
 */
interface SettingGroup {
  id: string;
  label: string;
  build: () => (HTMLElement | null)[];
}

const GROUP_HASH = /^#settings\/([\w-]+)/;

/** The pane's address, so a link can open Settings on the right group. */
function groupFromHash(): string | null {
  return GROUP_HASH.exec(location.hash)?.[1] ?? null;
}

function settingsLayout(groups: SettingGroup[], sync: SyncStatus): HTMLElement {
  const first = groupFromHash() ?? groups[0].id;
  const nav = el<HTMLElement>(`<nav class="set-nav" role="tablist"></nav>`);
  const panes = el<HTMLElement>(`<div class="set-panes"></div>`);
  const built = new Map<string, HTMLElement>();

  const paneFor = (group: SettingGroup): HTMLElement => {
    const existing = built.get(group.id);
    if (existing) return existing;
    const pane = el<HTMLElement>(`<div class="set-pane" role="tabpanel" data-group="${group.id}" hidden></div>`);
    for (const node of group.build()) if (node) pane.appendChild(node);
    panes.appendChild(pane);
    built.set(group.id, pane);
    return pane;
  };

  // The same row style as the main sidebar — one Fluent list, not a second
  // visual language. `month-link` brings the hover, the accent bar and the
  // bold-on-selected behaviour with it.
  const buttons = new Map<string, HTMLButtonElement>();
  for (const group of groups) {
    const button = el<HTMLButtonElement>(
      `<button type="button" role="tab" class="month-link set-nav-item" data-group="${group.id}">${group.label}</button>`,
    );
    button.addEventListener("click", () => select(group.id, true));
    buttons.set(group.id, button);
    nav.appendChild(button);
  }

  const select = (id: string, remember: boolean) => {
    const group = groups.find((g) => g.id === id) ?? groups[0];
    for (const [key, button] of buttons) {
      const active = key === group.id;
      button.classList.toggle("active", active);
      button.setAttribute("aria-selected", String(active));
    }
    for (const [key, pane] of built) pane.hidden = key !== group.id;
    paneFor(group).hidden = false;
    if (remember) history.replaceState(null, "", `#settings/${group.id}`);
    // Switching a group is a jump to a new page, not a scroll within one; the
    // scroll position of the old pane belongs to it, not here.
    document.querySelector("main")?.scrollTo({ top: 0 });
  };

  const node = el<HTMLElement>(`<div class="set-layout"></div>`);
  node.append(nav, panes);
  // Deferred: `select` reads `main`, which does not exist until this is mounted.
  queueMicrotask(() => select(first, false));
  void sync;
  return node;
}

export async function showSettings(): Promise<void> {
  const content = document.getElementById("content")!;
  releaseSettings();
  content.replaceChildren(el(`<div class="loading">${ui.settings.loading}</div>`));

  // The cached status costs no Graph call, so the page paints from disk. The
  // checked one is fetched below and swapped in when it lands.
  const [sync, archive, sources, oobe] = await Promise.all([
    syncStatus({ cached: true }),
    archiveStatus(),
    listLocalSources(),
    canWrite() ? oobeState() : Promise.resolve(null),
  ]);
  const oneDriveSignedIn = Boolean(oobe?.signedIn);
  const localSources = sources ?? [];
  const frag = document.createDocumentFragment();
  frag.appendChild(el(`<div class="month-heading"><h1>${ui.nav.settings}</h1><span></span></div>`));

  if (!sync) {
    // No backend. Not an error state: the archive reads from OneDrive and the
    // phone lives here permanently.
    const none = section(ui.settings.localServer);
    none.querySelector(".set-body")!.append(el(`<p class="set-note">${ui.settings.noServer}</p>`));
    frag.appendChild(none);
    content.replaceChildren(frag);
    return;
  }

  const writable = canWrite();
  // One pane per task, instead of 14 sections in a 4,100px scroll. Grouped so
  // no pane is a two-row stub: what the archive is, what it costs to keep, and
  // where its bytes live all belong to 档案; the licence and the look of the
  // window belong to the app itself.
  const groups: SettingGroup[] = [
    {
      id: "archive",
      label: ui.settings.groups.archive,
      build: () => [
        librarySection(archive, localSources),
        writable ? offlineSection(sync) : null,
        writable ? storageSection(sync) : null,
        writable ? renderSettingsSection() : null,
      ],
    },
    {
      id: "sync",
      label: ui.settings.groups.sync,
      // This machine's: the folder OneDrive mirrors, scanning and syncing the
      // archive, and the pass that watches it while nobody is looking. A remote
      // reader is shown only the archive it is reading and how this window
      // looks — the server refuses every control here anyway.
      build: () => {
        if (!writable) return [];
        if (!oneDriveSignedIn) {
          return [
            oneDriveConnectSection({
              onConnected: () => {
                void refreshArchiveSourceOptions();
                void showSettings();
              },
              cleanup: (stop) => watchers.push(stop),
            }),
            backgroundSection(),
          ];
        }
        return [photosFolderSection(), scanSection(sync), syncSection(sync), backgroundSection()];
      },
    },
    {
      id: "local-sources",
      label: ui.settings.localSources,
      build: () => (writable ? [localSourcesSection(sources ?? [])] : []),
    },
    {
      id: "generate",
      label: ui.settings.groups.generate,
      build: () =>
        writable
          ? // Notifications sit beside generation because they are the job
            // server's way of saying a job finished.
            [concurrencySection(), generationSection(), notifySection()]
          : [],
    },
    { id: "access", label: ui.settings.groups.access, build: () => (writable ? [remoteSection(), proxySection()] : []) },
    {
      id: "privacy",
      label: ui.settings.groups.privacy,
      build: () => (writable ? privacySections() : []),
    },
    {
      id: "app",
      label: ui.settings.groups.app,
      // GeoNames is CC BY 4.0, which asks for credit "as suitable for your
      // medium". Natural Earth is public domain and needs none, but naming it
      // costs a line.
      build: () => [appearanceSection(), aboutSection(archive)],
    },
  ].filter((group) => writable || group.id === "archive" || group.id === "app");

  frag.appendChild(settingsLayout(groups, sync));
  content.replaceChildren(frag);

  void refreshStatus();

  // The status changes underneath while a sync runs; a page showing "Behind"
  // after it finished would be worse than no page.
  refreshTimer = setInterval(() => {
    if (!document.querySelector(".set-section")) return releaseSettings();
    void refreshStatus();
  }, 5000);
}

function applyState(node: HTMLElement, status: SyncStatus): void {
  node.textContent = stateLabel(status.state);
  node.className = `set-sync-state tone-${STATE_TONE[status.state]}`;
}

function librarySection(archive: ArchiveStatus | null, localSources: LocalSourceOption[] = []): HTMLElement {
  const s = section(ui.settings.library);
  const body = s.querySelector(".set-body")!;
  const note = el<HTMLParagraphElement>(`<p class="set-note">${ui.settings.notSignedIn}</p>`);
  const rows = {
    photos: row(ui.settings.photos, ""),
    analyzed: row(ui.settings.analyzed, ""),
    days: row(ui.settings.days, ""),
    sections: row(ui.settings.sections, ""),
    schema: row(ui.settings.schema, ""),
  };
  const rowsCard = listCard(...Object.values(rows));
  body.append(note, rowsCard);

  let localRequest = 0;
  const loadLocalStats = (): void => {
    const request = ++localRequest;
    void Promise.all(
      localSources.map((source) =>
        fetchLocalArchiveFile<ArchiveIndexFile>(
          `local/view/index?source=${encodeURIComponent(`local:${source.sourceId}`)}`,
        ),
      ),
    ).then((results) => {
      if (request !== localRequest || !rowsCard.isConnected) return;
      let photos = 0;
      let analyzed = 0;
      let days = 0;
      let sections = 0;
      let schema = 0;
      for (const result of results) {
        const index = result.reachable ? result.data : null;
        if (!index) continue;
        schema = Math.max(schema, index.schemaVersion ?? 0);
        sections += index.sections?.length ?? 0;
        for (const month of index.months ?? []) {
          photos += month.photoCount ?? 0;
          analyzed += month.analyzedCount ?? 0;
        }
        for (const trip of index.sections ?? []) days += trip.days?.length ?? 0;
      }
      setRowValue(rows.photos, num(photos));
      setRowValue(rows.analyzed, num(analyzed));
      setRowValue(rows.days, num(days));
      setRowValue(rows.sections, num(sections));
      setRowValue(rows.schema, `v${schema}`);
    });
  };

  const update = (next: ArchiveStatus | null) => {
    const signedIn = Boolean(next?.signedIn);
    if (signedIn) {
      localRequest += 1;
      note.className = "set-note";
      note.hidden = true;
      rowsCard.hidden = false;
      for (const r of Object.values(rows)) r.hidden = false;
      setRowValue(rows.photos, num(next!.totals.photos));
      setRowValue(rows.analyzed, num(next!.totals.analyzed));
      setRowValue(rows.days, num(next!.totals.days));
      setRowValue(rows.sections, num(next!.totals.sections));
      setRowValue(rows.schema, `v${next!.schemaVersion}`);
      return;
    }
    if (localSources.length > 0) {
      // A local-only library shows its own totals instead of a misleading
      // "not signed in to OneDrive" note.
      note.className = "set-note";
      note.textContent = ui.settings.localLibraryNote(localSources.length);
      note.hidden = false;
      rowsCard.hidden = false;
      for (const r of Object.values(rows)) r.hidden = false;
      loadLocalStats();
      return;
    }
    localRequest += 1;
    note.className = "set-note";
    note.textContent = ui.settings.notSignedIn;
    note.hidden = false;
    rowsCard.hidden = true;
    for (const r of Object.values(rows)) r.hidden = true;
  };
  update(archive);
  archiveUpdaters.push(update);
  return s;
}

/**
 * Which photos folder this archive reads.
 *
 * The wizard asked once, then the field vanished: after setup there was no
 * way to point the archive at a different folder at all (the write was
 * whitelisted, the picker existed — Settings simply never mounted either).
 * This is the same panel the wizard used, so probe-before-write and the
 * path-keyed status cannot fork between the two surfaces.
 */
function photosFolderSection(): HTMLElement {
  const s = section(ui.setup.folderTitle);
  const body = s.querySelector(".set-body")!;
  body.appendChild(card(createFolderPanel("").root));
  body.appendChild(el<HTMLParagraphElement>(`<p class="set-note">${ui.settings.photosFolderNote}</p>`));
  return s;
}

/**
 * Re-indexing the library.
 *
 * Lives here rather than on Generate because it is maintenance, not
 * generation: it costs nothing, spends no tokens, and is the thing you run
 * routinely. Generate is for the passes that cost money.
 */
function scanSection(status: SyncStatus): HTMLElement {
  const s = section(ui.settings.scan);
  const body = s.querySelector(".set-body")!;

  const lastScan = row(ui.settings.lastScanned, relative(status.lastScanAt));

  const modeRow = el<HTMLDivElement>(`<div class="set-row"><span>${ui.settings.whatToScan}</span></div>`);
  const mode = el<HTMLSelectElement>(`
    <select class="set-select">
      <option value="incremental">${ui.settings.scanModes.incremental}</option>
      <option value="full">${ui.settings.scanModes.full}</option>
      <option value="range">${ui.settings.scanModes.range}</option>
    </select>
  `);
  modeRow.appendChild(mode);

  const range = el<HTMLDivElement>(`
    <div class="set-scan-range" hidden>
      <label class="set-scan-field"><span>${ui.common.from}</span><input type="month" name="from" /></label>
      <label class="set-scan-field"><span>${ui.common.to}</span><input type="month" name="to" /></label>
    </div>
  `);

  const note = el<HTMLParagraphElement>(`<p class="set-note"></p>`);
  body.appendChild(card(lastScan, modeRow, range, note));

  // Said plainly because it is the one surprise in how scanning works: a run
  // only reaps photos deleted from OneDrive inside the folders it listed, so
  // an incremental run leaves deletions in older months in place.
  const NOTES: Record<string, string> = ui.settings.scanNotes;
  const applyMode = () => {
    range.hidden = mode.value !== "range";
    note.textContent = NOTES[mode.value] ?? "";
  };
  mode.addEventListener("change", applyMode);
  applyMode();

  const progress = el<HTMLDivElement>(`<div class="set-progress" hidden></div>`);

  // Both change when a scan ends: the totals come from the index it rewrote,
  // and `lastScanAt` is what the next incremental run starts from.
  const afterScan = () => {
    void refreshArchive();
    void refreshStatus();
  };

  const run = button(
    ui.settings.scanNow,
    () => {
      const from = range.querySelector<HTMLInputElement>('input[name="from"]')!.value.trim();
      const to = range.querySelector<HTMLInputElement>('input[name="to"]')!.value.trim();
      progress.hidden = false;
      progress.textContent = ui.common.starting;
      run.disabled = true;
      void startScan({
        mode: mode.value as ScanMode,
        ...(mode.value === "range" && from ? { from } : {}),
        ...(mode.value === "range" && to ? { to } : {}),
      })
        .then((job) => followJob(job, progress, run, afterScan))
        .catch((err: Error) => {
          progress.textContent = err.message;
          run.disabled = false;
        });
    },
    "primary",
  );

  // A scan takes minutes over a whole library, so it long outlives a visit to
  // this page. Closing Settings and reopening it used to show an idle button
  // with the scan still running underneath.
  followRunningJob("scan", progress, run, afterScan);

  const actions = el<HTMLDivElement>(`<div class="set-actions"></div>`);
  actions.appendChild(run);
  body.appendChild(actions);
  body.appendChild(progress);

  updaters.push((next) => setRowValue(lastScan, relative(next.lastScanAt)));
  return s;
}

function folderName(path: string): string {
  return path.replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean).at(-1) ?? "";
}

function sourceStatusLine(): HTMLDivElement {
  const line = el<HTMLDivElement>(`<div class="set-sync-state tone-muted"></div>`);
  line.textContent = ui.settings.localSourceNotChecked;
  return line;
}

function showSourceResolution(line: HTMLElement, result: LocalSourceResolution): void {
  line.className = "set-sync-state";
  if (result.status === "online") {
    line.classList.add("tone-ok");
    line.textContent = ui.settings.localSourceOnline;
  } else if (result.status === "ambiguous") {
    line.classList.add("tone-warn");
    line.textContent = `${ui.settings.localSourceAmbiguous} (${num(result.candidates.length)})`;
  } else {
    line.classList.add("tone-warn");
    line.textContent = `${ui.settings.localSourceOffline}: ${result.detail ?? result.reason}`;
  }
}

function showSourcePresence(line: HTMLElement, status: ReturnType<typeof localSourceStatus>): void {
  line.className = "set-sync-state";
  if (status === "online") {
    line.classList.add("tone-ok");
    line.textContent = ui.settings.localSourceOnline;
  } else if (status === "offline") {
    line.classList.add("tone-warn");
    line.textContent = ui.settings.localSourceOffline;
  } else if (status === "ambiguous") {
    line.classList.add("tone-warn");
    line.textContent = ui.settings.localSourceAmbiguous;
  } else if (status === "checking") {
    line.classList.add("tone-muted");
    line.textContent = ui.settings.localSourceChecking;
  } else {
    line.classList.add("tone-muted");
    line.textContent = ui.settings.localSourceNotChecked;
  }
}

function mirrorSummary(source: LocalSourceOption): { text: string; tone: "ok" | "warn" | "muted" } {
  if (!source.mirror) return { text: ui.settings.localSourceMirrorDisabled, tone: "muted" };
  const error = source.mirrorLastError;
  if (error) {
    if (error === "offline" || error === "ambiguous") {
      return { text: ui.settings.localSourceMirrorPending, tone: "muted" };
    }
    if (error === "read-only") return { text: ui.settings.localSourceMirrorReadOnly, tone: "warn" };
    if (error === "no-space") return { text: ui.settings.localSourceMirrorNoSpace, tone: "warn" };
    return { text: ui.settings.localSourceMirrorFailed(error), tone: "warn" };
  }
  if (!source.mirrorLastWriteAt) return { text: ui.settings.localSourceMirrorNever, tone: "muted" };
  return {
    text: `${ui.settings.localSourceMirrorLast}: ${relative(source.mirrorLastWriteAt)}`,
    tone: "ok",
  };
}

function localSourceCard(
  source: LocalSourceOption,
  afterScan: () => void,
  refreshSources: () => Promise<void>,
): HTMLElement {
  const card = el<HTMLElement>(`<article class="set-card set-source-card"></article>`);
  const head = el<HTMLDivElement>(`<div class="set-source-head"></div>`);
  const title = el<HTMLHeadingElement>(`<h4 class="set-source-title"></h4>`);
  title.textContent = source.label;
  head.appendChild(title);
  card.appendChild(head);

  const progress = el<HTMLDivElement>(`<div class="set-progress" hidden></div>`);
  const renameForm = el<HTMLDivElement>(`<div class="set-source-rename-form" hidden></div>`);
  const renameInput = el<HTMLInputElement>(`<input type="text" class="set-select set-source-rename-input" autocomplete="off" />`);
  renameInput.setAttribute("aria-label", ui.settings.localSourceRenameLabel);
  const renameActions = el<HTMLDivElement>(`<div class="set-actions set-source-rename-actions"></div>`);
  let savingRename = false;
  const closeRename = () => {
    renameForm.hidden = true;
    head.hidden = false;
    renameBtn.focus();
  };
  const submitRename = () => {
    if (savingRename) return;
    const label = renameInput.value.trim();
    if (!label) {
      progress.hidden = false;
      progress.textContent = ui.settings.localSourceLabelRequired;
      renameInput.focus();
      return;
    }
    if (label === source.label) {
      closeRename();
      return;
    }
    savingRename = true;
    renameSave.disabled = true;
    progress.hidden = true;
    void renameLocalSource(source.sourceId, label)
      .then(async () => {
        await refreshSources();
        await refreshArchiveSourceOptions();
      })
      .catch((error: Error) => {
        progress.hidden = false;
        progress.textContent = error.message;
        savingRename = false;
        renameSave.disabled = false;
      });
  };
  const renameSave = button(ui.common.save, submitRename, "primary");
  const renameCancel = button(ui.common.cancel, closeRename);
  renameActions.append(renameSave, renameCancel);
  renameForm.append(renameInput, renameActions);
  renameInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      submitRename();
    } else if (event.key === "Escape") {
      event.preventDefault();
      closeRename();
    }
  });
  const renameBtn = button(ui.settings.localSourceRename, () => {
    renameInput.value = source.label;
    renameForm.hidden = false;
    head.hidden = true;
    progress.hidden = true;
    renameInput.focus();
    renameInput.select();
  });
  renameBtn.classList.add("set-source-rename");
  head.appendChild(renameBtn);
  card.appendChild(renameForm);

  const status = sourceStatusLine();
  card.appendChild(status);
  let manualCheck = false;
  const paintPresence = () => {
    if (!manualCheck) showSourcePresence(status, localSourceStatus(source.sourceId));
  };
  paintPresence();
  const stopPresence = onLocalSourceStatusChange(() => {
    if (!status.isConnected) {
      stopPresence();
      return;
    }
    paintPresence();
  });
  watchers.push(stopPresence);
  card.appendChild(row(ui.settings.localSourceLastScan, relative(source.lastFullScanAt)));
  const path = row(ui.settings.localSourceLastPath, source.lastMountPath ?? ui.settings.localSourceNotChecked);
  path.classList.add("is-path");
  card.appendChild(path);

  const mirrorBox = el<HTMLDivElement>(`
    <div class="set-source-mirror">
      <div class="set-source-mirror-head">
        <div class="set-source-mirror-copy">
          <div class="set-source-mirror-title"></div>
          <div class="set-source-mirror-note"></div>
        </div>
        <button type="button" class="set-switch" role="switch"></button>
      </div>
      <div class="set-source-mirror-status"></div>
    </div>
  `);
  mirrorBox.querySelector(".set-source-mirror-title")!.textContent = ui.settings.localSourceMirror;
  mirrorBox.querySelector(".set-source-mirror-note")!.textContent = ui.settings.localSourceMirrorNote;
  const mirrorSwitch = mirrorBox.querySelector<HTMLButtonElement>(".set-switch")!;
  mirrorSwitch.setAttribute("aria-label", ui.settings.localSourceMirrorLabel);
  mirrorSwitch.setAttribute("aria-checked", String(source.mirror));
  mirrorSwitch.classList.toggle("is-on", source.mirror);
  const mirrorStatus = mirrorBox.querySelector<HTMLElement>(".set-source-mirror-status")!;
  const paintMirror = (current: LocalSourceOption) => {
    mirrorSwitch.setAttribute("aria-checked", String(current.mirror));
    mirrorSwitch.classList.toggle("is-on", current.mirror);
    const summary = mirrorSummary(current);
    mirrorStatus.textContent = summary.text;
    mirrorStatus.className = `set-source-mirror-status tone-${summary.tone}`;
  };
  paintMirror(source);
  let savingMirror = false;
  mirrorSwitch.addEventListener("click", () => {
    if (savingMirror) return;
    savingMirror = true;
    mirrorSwitch.disabled = true;
    const next: LocalSourceOption = { ...source, mirror: !source.mirror };
    paintMirror(next);
    void setLocalSourceMirror(source.sourceId, next.mirror)
      .then(async () => {
        await refreshSources();
      })
      .catch((error: Error) => {
        savingMirror = false;
        paintMirror(source);
        mirrorSwitch.disabled = false;
        mirrorStatus.textContent = error.message;
        mirrorStatus.className = "set-source-mirror-status tone-warn";
      });
  });
  card.appendChild(mirrorBox);
  card.appendChild(progress);

  const actions = el<HTMLDivElement>(`<div class="set-actions set-source-actions"></div>`);
  const check = button(ui.settings.localSourceCheck, () => {
    manualCheck = true;
    check.disabled = true;
    status.className = "set-sync-state tone-muted";
    status.textContent = ui.settings.localSourceChecking;
    void resolveLocalSource(source.sourceId)
      .then((result) => showSourceResolution(status, result))
      .catch((error: Error) => {
        status.className = "set-sync-state tone-warn";
        status.textContent = error.message;
      })
      .finally(() => {
        check.disabled = false;
        manualCheck = false;
      });
  });
  const runScan = (mode: "incremental" | "full") => {
    progress.hidden = false;
    progress.textContent = ui.common.starting;
    scanIncremental.disabled = true;
    scanFull.disabled = true;
    void startLocalScan(source.sourceId, mode)
      .then((job) =>
        followJob(job, progress, [scanIncremental, scanFull], afterScan),
      )
      .catch((error: Error) => {
        progress.textContent = error.message;
        scanIncremental.disabled = false;
        scanFull.disabled = false;
      });
  };
  const scanIncremental = button(
    ui.settings.localSourceScanIncremental,
    () => runScan("incremental"),
    "primary",
  );
  const scanFull = button(
    ui.settings.localSourceScanFull,
    () => runScan("full"),
  );
  const remove = button(
    ui.settings.localSourceRemove,
    () => {
      confirmation.hidden = !confirmation.hidden;
    },
    "danger",
  );
  actions.append(check, scanIncremental, scanFull, remove);
  card.appendChild(actions);

  const confirmation = el<HTMLDivElement>(`<div class="set-source-confirm" hidden></div>`);
  const prompt = el<HTMLParagraphElement>(`<p class="set-note"></p>`);
  prompt.textContent = ui.settings.localSourceRemovePrompt;
  const confirmActions = el<HTMLDivElement>(`<div class="set-actions"></div>`);
  const cancel = button(ui.common.cancel, () => (confirmation.hidden = true));
  const confirm = button(
    ui.settings.localSourceRemoveConfirm,
    () => {
      confirm.disabled = true;
      void removeLocalSource(source.sourceId)
        .then(async () => {
          progress.hidden = false;
          progress.textContent = ui.settings.localSourceRemoveSuccess;
          confirmation.hidden = true;
          await refreshSources();
          await refreshArchiveSourceOptions();
        })
        .catch((error: Error) => {
          progress.hidden = false;
          progress.textContent = error.message;
        })
        .finally(() => (confirm.disabled = false));
    },
    "danger",
  );
  confirmActions.append(cancel, confirm);
  confirmation.append(prompt, confirmActions);
  card.appendChild(confirmation);
  return card;
}

function localSourcesSection(initialSources: LocalSourceOption[]): HTMLElement {
  const s = section(ui.settings.localSourceAdd);
  const body = s.querySelector(".set-body")!;
  const addPath = el<HTMLInputElement>(`
    <input type="text" class="set-select set-source-path" name="local-source-path"
      placeholder="${ui.settings.localSourcePathPlaceholder}" autocomplete="off" spellcheck="false" />
  `);
  const pathField = el<HTMLDivElement>(`<div class="set-scan-field"></div>`);
  const pathLabel = el<HTMLLabelElement>(`<label for="local-source-path"></label>`);
  pathLabel.textContent = ui.settings.localSourcePath;
  addPath.id = "local-source-path";
  const pathRow = el<HTMLDivElement>(`<div class="set-source-path-row"></div>`);
  pathRow.appendChild(addPath);
  pathField.append(pathLabel, pathRow);
  const nameInput = el<HTMLInputElement>(`<input type="text" class="set-select set-source-name" autocomplete="off" />`);
  const nameField = el<HTMLLabelElement>(`<label class="set-scan-field"></label>`);
  const nameLabel = el<HTMLSpanElement>(`<span></span>`);
  nameLabel.textContent = ui.settings.localSourceLabel;
  nameField.append(nameLabel, nameInput);

  const addNote = el<HTMLParagraphElement>(`<p class="set-note"></p>`);
  addNote.textContent = ui.settings.localSourceAddNote;
  const addStatus = el<HTMLParagraphElement>(`<p class="set-progress" hidden></p>`);
  const conflictList = el<HTMLParagraphElement>(`<p class="set-note set-source-conflict-list" hidden></p>`);

  type PendingInspection =
    | { kind: "register"; directoryPath: string; label: string }
    | { kind: "import" | "sync"; directoryPath: string; label: string; mirror: LocalUsbMirrorSummary };
  let pending: PendingInspection | null = null;
  let lastConflict: LocalSourceRequestError | null = null;
  let busy = false;

  const addActions = el<HTMLDivElement>(`<div class="set-actions set-source-actions"></div>`);
  const confirmBox = el<HTMLDivElement>(`<div class="set-source-confirm" hidden></div>`);
  const confirmActions = el<HTMLDivElement>(`<div class="set-actions set-source-confirm-actions"></div>`);
  confirmBox.appendChild(confirmActions);

  function clearPendingForEdit(): void {
    if (busy || !pending) return;
    pending = null;
    lastConflict = null;
    choose.hidden = false;
    add.hidden = false;
    add.disabled = false;
    nameField.hidden = false;
    confirmBox.hidden = true;
    conflictList.hidden = true;
    confirmActions.replaceChildren();
    addStatus.hidden = true;
  }

  function setConfirmDisabled(disabled: boolean): void {
    for (const node of confirmActions.querySelectorAll<HTMLButtonElement>("button")) node.disabled = disabled;
  }

  function cancelPending(): void {
    if (busy) return;
    clearPendingForEdit();
  }

  function usbErrorText(error: unknown): string {
    if (error instanceof LocalSourceRequestError) {
      switch (error.code) {
        case "invalid-path":
          return ui.settings.localSourceUsbInvalidPath;
        case "directory-missing":
          return ui.settings.localSourceUsbDirectoryMissing;
        case "marker-invalid":
          return ui.settings.localSourceUsbMarkerInvalid;
        case "mirror-incomplete":
          return ui.settings.localSourceUsbMirrorIncomplete;
        case "mirror-corrupt":
          return ui.settings.localSourceUsbMirrorCorrupt;
        case "mirror-unsupported":
          return ui.settings.localSourceUsbMirrorUnsupported;
        case "mirror-source-mismatch":
          return ui.settings.localSourceUsbMirrorMismatch;
        case "mirror-too-large":
          return ui.settings.localSourceUsbMirrorTooLarge;
        case "not-a-mirror":
          return ui.settings.localSourceUsbNotMirror;
        case "mirror-disabled":
          return ui.settings.localSourceUsbMirrorOff;
        default:
          return error.message;
      }
    }
    return error instanceof Error ? error.message : String(error);
  }

  function showAddError(error: unknown): void {
    addStatus.hidden = false;
    addStatus.className = "set-progress tone-warn";
    conflictList.hidden = true;
    addStatus.textContent = usbErrorText(error);
  }

  function usbResultText(result: LocalUsbImportResult): string {
    if (result.action === "imported") {
      return ui.settings.localSourceUsbImported(result.mirror.label, result.mirror.months, result.mirror.photos);
    }
    let text = ui.settings.localSourceUsbSynced(
      result.source.label,
      result.pulled,
      result.pushed,
      result.unchanged,
    );
    if (result.localOnly > 0) text += ` ${ui.settings.localSourceUsbLocalOnly(result.localOnly)}`;
    if (result.mirrorError) text += ` ${ui.settings.localSourceUsbMirrorWriteFailed(result.mirrorError)}`;
    return text;
  }

  function renderConfirmButtons(): void {
    if (!pending) return;
    const label =
      pending.kind === "import"
        ? ui.settings.localSourceUsbConfirmImport
        : pending.kind === "sync"
          ? ui.settings.localSourceUsbConfirmSync
          : ui.settings.localSourceUsbConfirmRegister;
    confirmActions.replaceChildren(
      button(label, () => void confirmPending(), "primary"),
      button(ui.common.cancel, cancelPending),
    );
    setConfirmDisabled(busy);
  }

  function renderConflictButtons(current: PendingInspection, error: LocalSourceRequestError): void {
    const nodes: HTMLButtonElement[] = [];
    if (error.canPreferLocal) {
      nodes.push(button(ui.settings.localSourceUsbUseLocal, () => void resolveConflict(current, "local"), "primary"));
    }
    nodes.push(
      button(
        ui.settings.localSourceUsbUseMirror,
        () => void resolveConflict(current, "mirror"),
        error.canPreferLocal ? "" : "primary",
      ),
    );
    nodes.push(button(ui.common.cancel, cancelPending));
    confirmActions.replaceChildren(...nodes);
    setConfirmDisabled(busy);
  }

  function renderPreview(): void {
    if (!pending) return;
    addPath.value = pending.directoryPath;
    choose.hidden = true;
    add.hidden = true;
    add.disabled = true;
    confirmBox.hidden = false;
    conflictList.hidden = true;
    lastConflict = null;
    addStatus.hidden = false;
    addStatus.className = "set-progress";
    if (pending.kind === "import" || pending.kind === "sync") {
      nameField.hidden = true;
      const mirror = pending.mirror;
      addStatus.textContent =
        pending.kind === "import"
          ? ui.settings.localSourceUsbImportPreview(mirror.label, mirror.months, mirror.photos)
          : ui.settings.localSourceUsbSyncPreview(mirror.label, mirror.months, mirror.photos);
    } else {
      nameField.hidden = false;
      addStatus.textContent = ui.settings.localSourceUsbRegisterPreview;
    }
    renderConfirmButtons();
  }

  function finishSuccess(message: string): void {
    pending = null;
    lastConflict = null;
    busy = false;
    addPath.value = "";
    nameInput.value = "";
    choose.hidden = false;
    add.hidden = false;
    add.disabled = false;
    nameField.hidden = false;
    confirmBox.hidden = true;
    conflictList.hidden = true;
    confirmActions.replaceChildren();
    addStatus.hidden = false;
    addStatus.className = "set-progress set-source-usb-result";
    addStatus.textContent = message;
    void refreshArchiveSourceOptions();
    void refreshArchive();
    void refreshStatus();
    void refreshSources();
  }

  function showConflict(current: PendingInspection, error: LocalSourceRequestError): void {
    pending = current;
    lastConflict = error;
    choose.hidden = true;
    add.hidden = true;
    add.disabled = true;
    nameField.hidden = true;
    confirmBox.hidden = false;
    addStatus.hidden = false;
    addStatus.className = "set-progress tone-warn";
    const conflicts = error.conflicts;
    addStatus.textContent = ui.settings.localSourceUsbConflictLead(conflicts.length);
    conflictList.hidden = false;
    conflictList.textContent =
      conflicts.slice(0, 6).join("\n") + (conflicts.length > 6 ? `\n+${conflicts.length - 6}` : "");
    renderConflictButtons(current, error);
  }

  async function confirmPending(): Promise<void> {
    if (busy || !pending) return;
    const current = pending;
    busy = true;
    add.disabled = true;
    setConfirmDisabled(true);
    conflictList.hidden = true;
    addStatus.hidden = false;
    addStatus.className = "set-progress";
    addStatus.textContent =
      current.kind === "import"
        ? ui.settings.localSourceUsbImporting
        : current.kind === "sync"
          ? ui.settings.localSourceUsbSyncing
          : ui.settings.localSourceUsbAdding;
    try {
      if (current.kind === "register") {
        await registerLocalSource(current.directoryPath, nameInput.value.trim() || current.label);
        finishSuccess(ui.settings.localSourceAdded);
      } else {
        const result = await importOrSyncLocalUsbMirror(current.directoryPath);
        finishSuccess(usbResultText(result));
      }
    } catch (error) {
      if (error instanceof LocalSourceRequestError && error.code === "sync-conflict") {
        showConflict(current, error);
      } else {
        showAddError(error);
        if (pending) {
          if (lastConflict) renderConflictButtons(current, lastConflict);
          else renderConfirmButtons();
        }
      }
    } finally {
      busy = false;
      if (pending) {
        add.disabled = true;
        setConfirmDisabled(false);
      } else {
        add.disabled = false;
      }
    }
  }

  async function resolveConflict(current: PendingInspection, resolution: "local" | "mirror"): Promise<void> {
    if (busy) return;
    busy = true;
    add.disabled = true;
    setConfirmDisabled(true);
    addStatus.hidden = false;
    addStatus.className = "set-progress";
    addStatus.textContent =
      resolution === "local" ? ui.settings.localSourceUsbUsingLocal : ui.settings.localSourceUsbUsingMirror;
    try {
      const result = await importOrSyncLocalUsbMirror(current.directoryPath, resolution);
      finishSuccess(usbResultText(result));
    } catch (error) {
      if (error instanceof LocalSourceRequestError && error.code === "sync-conflict") {
        showConflict(current, error);
      } else {
        showAddError(error);
        if (pending && lastConflict) renderConflictButtons(current, lastConflict);
      }
    } finally {
      busy = false;
      if (pending) {
        add.disabled = true;
        setConfirmDisabled(false);
      } else {
        add.disabled = false;
      }
    }
  }

  function beginInspect(): void {
    if (busy) return;
    const directoryPath = addPath.value.trim();
    if (!directoryPath) {
      addStatus.hidden = false;
      addStatus.className = "set-progress tone-warn";
      addStatus.textContent = ui.settings.localSourcePathRequired;
      addPath.focus();
      return;
    }
    pending = null;
    lastConflict = null;
    busy = true;
    add.disabled = true;
    confirmBox.hidden = true;
    conflictList.hidden = true;
    confirmActions.replaceChildren();
    addStatus.hidden = false;
    addStatus.className = "set-progress";
    addStatus.textContent = ui.settings.localSourceUsbChecking;
    void inspectLocalUsbMirror(directoryPath)
      .then((result) => {
        if (result.kind === "register") {
          pending = { kind: "register", directoryPath, label: nameInput.value.trim() || folderName(directoryPath) };
        } else {
          pending = {
            kind: result.kind,
            directoryPath,
            label: result.mirror.label,
            mirror: result.mirror,
          };
        }
      })
      .catch((error: unknown) => {
        pending = null;
        showAddError(error);
      })
      .finally(() => {
        busy = false;
        if (pending) renderPreview();
        else add.disabled = false;
      });
  }

  const choose = button(ui.settings.localSourceChooseFolder, () => {
    void window.electronAPI?.selectDirectory?.().then((path) => {
      if (!path) return;
      clearPendingForEdit();
      addPath.value = path;
      if (!nameInput.value.trim()) nameInput.value = folderName(path);
    });
  });
  if (window.electronAPI?.selectDirectory) pathRow.appendChild(choose);
  const add = button(ui.settings.localSourceAdd, beginInspect, "primary");
  addActions.appendChild(add);
  body.appendChild(
    card(pathField, nameField, addNote, addStatus, conflictList, addActions, confirmBox),
  );

  const list = el<HTMLDivElement>(`<div class="set-source-list"></div>`);
  body.appendChild(list);
  let sources = [...initialSources];
  const render = () => {
    list.replaceChildren();
    if (!sources.length) {
      const none = el<HTMLParagraphElement>(`<p class="set-note"></p>`);
      none.textContent = ui.settings.localSourceNone;
      list.appendChild(none);
      return;
    }
    for (const source of sources) {
      list.appendChild(localSourceCard(source, afterScan, refreshSources));
    }
  };
  const refreshSources = async (): Promise<void> => {
    const updated = await listLocalSources();
    if (!updated) return;
    sources = updated;
    render();
  };
  const afterScan = () => {
    void refreshArchive();
    void refreshStatus();
    void refreshCurrentArchive();
    void refreshSources();
  };
  addPath.addEventListener("input", () => {
    clearPendingForEdit();
    if (!nameInput.value.trim()) nameInput.value = folderName(addPath.value);
  });
  addPath.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      beginInspect();
    }
  });
  render();
  return s;
}

/**
 * Configuring generation, which used to mean being told to write a `.env` by
 * hand.
 *
 * The old missing-config dialog could not say what was already correct, and
 * pointed at a file in a directory most people would never otherwise open. It
 * only ever appeared on a packaged install, and a packaged install carries
 * every non-secret setting baked in — so the one thing genuinely missing there
 * is the AI provider's key, which is what this asks for.
 *
 * **The key is write-only.** The server reports whether one is set and never
 * returns it, so this shows "saved" rather than a value.
 */
/** A titled container the provider rows are grouped into (by `scope`). */
/** How many model requests may run at once; saved live as ANALYZE_CONCURRENCY. */
function concurrencySection(): HTMLElement {
  const s = section(ui.settings.concurrency);
  const body = s.querySelector(".set-body")!;
  const rowNode = el<HTMLDivElement>(`<div class="set-row set-concurrency-row"></div>`);
  const copy = el<HTMLDivElement>(`<div class="set-concurrency-copy"></div>`);
  const label = el<HTMLSpanElement>(`<span></span>`);
  label.textContent = ui.settings.concurrencyLabel;
  const note = el<HTMLParagraphElement>(`<p class="set-note"></p>`);
  note.textContent = ui.settings.concurrencyNote;
  copy.append(label, note);

  const stepper = el<HTMLDivElement>(`<div class="set-stepper" role="group"></div>`);
  stepper.setAttribute("aria-label", ui.settings.concurrencyLabel);
  const minus = el<HTMLButtonElement>(`<button type="button" class="set-stepper-btn">−</button>`);
  minus.setAttribute("aria-label", ui.settings.concurrencyDecrease);
  const value = el<HTMLOutputElement>(`<output class="set-stepper-value" aria-live="polite">2</output>`);
  const plus = el<HTMLButtonElement>(`<button type="button" class="set-stepper-btn">+</button>`);
  plus.setAttribute("aria-label", ui.settings.concurrencyIncrease);
  stepper.append(minus, value, plus);
  rowNode.append(copy, stepper);
  const cardNode = listCard(rowNode);
  cardNode.classList.add("set-concurrency-card");
  const hint = el<HTMLParagraphElement>(`<p class="set-note"></p>`);
  hint.textContent = ui.settings.concurrencyHint;
  const status = el<HTMLParagraphElement>(`<p class="set-progress set-concurrency-status" hidden></p>`);
  body.append(cardNode, hint, status);

  const MIN = 1;
  const MAX = 16;
  const valid = (value: unknown): value is number =>
    typeof value === "number" && Number.isInteger(value) && value >= MIN && value <= MAX;
  let current = 2;
  let ready = false;
  let saving = false;
  const paint = () => {
    value.textContent = String(current);
    minus.disabled = !ready || saving || current <= MIN;
    plus.disabled = !ready || saving || current >= MAX;
  };
  const save = async (next: number) => {
    const target = Math.min(MAX, Math.max(MIN, next));
    if (!ready || saving || target === current) return;
    const previous = current;
    current = target;
    saving = true;
    paint();
    status.hidden = false;
    status.className = "set-progress set-concurrency-status";
    status.textContent = ui.common.saving;
    try {
      const updated = await saveConfig({ ANALYZE_CONCURRENCY: String(target) });
      if (!valid(updated.analyzeConcurrency)) throw new Error(ui.settings.unavailable);
      current = updated.analyzeConcurrency;
      status.textContent = ui.settings.concurrencySaved;
    } catch (error) {
      current = previous;
      status.textContent = (error as Error).message;
      status.classList.add("tone-warn");
    } finally {
      saving = false;
      paint();
    }
  };
  minus.addEventListener("click", () => void save(current - 1));
  plus.addEventListener("click", () => void save(current + 1));
  paint();
  void getConfig().then((config) => {
    if (!config) {
      status.hidden = false;
      status.className = "set-progress set-concurrency-status tone-warn";
      status.textContent = ui.settings.unavailable;
      return;
    }
    if (!valid(config.analyzeConcurrency)) {
      status.hidden = false;
      status.className = "set-progress set-concurrency-status tone-warn";
      status.textContent = ui.settings.unavailable;
      return;
    }
    current = config.analyzeConcurrency;
    ready = true;
    paint();
  });
  return s;
}

function generationSection(): HTMLElement {
  const s = section(ui.settings.generation);
  const body = s.querySelector(".set-body")!;
  // The archive's model, chosen from every service the server knows. The
  // chooser itself is the shared one — the same rows the screenshot section
  // offers, over a smaller list — so a service cannot tell the reader two
  // different stories depending on which page asked.
  const choice = providerChoice({
    envVar: "AI_PROVIDER",
    value: (config) => config.provider,
  });
  body.appendChild(choice.el);
  return s;
}

function proxySection(): HTMLElement {
  const s = section(ui.settings.proxy);
  const body = s.querySelector(".set-body")!;

  const state = el<HTMLElement>(`<div class="set-sync-state"></div>`);
  body.appendChild(state);

  const sysRow = el<HTMLDivElement>(`
    <div class="set-row">
      <span>${ui.settings.proxySystem}</span>
      <span class="set-proxy-detected"></span>
    </div>
  `);
  const detectedLabel = sysRow.querySelector<HTMLSpanElement>(".set-proxy-detected")!;

  const aiRow = el<HTMLDivElement>(`<div class="set-row"><span>${ui.settings.proxyAi}</span></div>`);
  const aiMode = el<HTMLSelectElement>(`
    <select class="set-select">
      <option value="system">${ui.settings.proxyModes.system}</option>
      <option value="direct">${ui.settings.proxyModes.direct}</option>
      <option value="custom">${ui.settings.proxyModes.custom}</option>
    </select>
  `);
  aiRow.appendChild(aiMode);

  const aiUrlField = el<HTMLLabelElement>(`
    <label class="set-scan-field set-key-field" hidden>
      <span>URL</span>
      <input type="text" name="ai-url" placeholder="${ui.settings.proxyCustomPlaceholder}" spellcheck="false" autocomplete="off" />
    </label>
  `);
  const aiUrlInput = aiUrlField.querySelector<HTMLInputElement>('input[name="ai-url"]')!;

  const graphRow = el<HTMLDivElement>(`<div class="set-row"><span>${ui.settings.proxyGraph}</span></div>`);
  const graphMode = el<HTMLSelectElement>(`
    <select class="set-select">
      <option value="direct">${ui.settings.proxyModes.direct}</option>
      <option value="system">${ui.settings.proxyModes.system}</option>
      <option value="custom">${ui.settings.proxyModes.custom}</option>
    </select>
  `);
  graphRow.appendChild(graphMode);

  const graphUrlField = el<HTMLLabelElement>(`
    <label class="set-scan-field set-key-field" hidden>
      <span>URL</span>
      <input type="text" name="graph-url" placeholder="${ui.settings.proxyCustomPlaceholder}" spellcheck="false" autocomplete="off" />
    </label>
  `);
  const graphUrlInput = graphUrlField.querySelector<HTMLInputElement>('input[name="graph-url"]')!;

  const note = el<HTMLParagraphElement>(`<p class="set-note">${ui.settings.proxyNote}</p>`);
  body.append(card(sysRow, aiRow, aiUrlField, graphRow, graphUrlField), note);

  const status = el<HTMLDivElement>(`<div class="set-progress" hidden></div>`);

  const save = button(
    ui.common.save,
    () => {
      status.hidden = false;
      status.textContent = ui.common.saving;
      save.disabled = true;

      const patch: Record<string, string> = {
        PROXY_AI_MODE: aiMode.value,
        PROXY_AI_URL: aiUrlInput.value.trim(),
        PROXY_GRAPH_MODE: graphMode.value,
        PROXY_GRAPH_URL: graphUrlInput.value.trim(),
      };

      void saveConfig(patch)
        .then((next) => {
          status.textContent = ui.settings.proxySaved;
          apply(next);
        })
        .catch((err: Error) => (status.textContent = err.message))
        .finally(() => (save.disabled = false));
    },
    "primary",
  );

  const actions = el<HTMLDivElement>(`<div class="set-actions"></div>`);
  actions.appendChild(save);
  body.append(actions, status);

  const apply = (config: ConfigStatus | null) => {
    if (!config?.proxy) {
      state.textContent = ui.settings.unavailable;
      state.className = "set-sync-state tone-muted";
      return;
    }
    const p = config.proxy;
    detectedLabel.textContent = p.systemDetected
      ? ui.settings.proxySystemDetected(p.systemDetected)
      : ui.settings.proxySystemNone;

    aiMode.value = p.aiMode;
    aiUrlInput.value = p.aiUrl ?? "";
    aiUrlField.hidden = p.aiMode !== "custom";

    graphMode.value = p.graphMode;
    graphUrlInput.value = p.graphUrl ?? "";
    graphUrlField.hidden = p.graphMode !== "custom";

    if ((p.aiMode === "system" && p.systemDetected) || p.aiMode === "custom" || (p.graphMode === "system" && p.systemDetected) || p.graphMode === "custom") {
      state.textContent = ui.settings.ready;
      state.className = "set-sync-state tone-ok";
    } else {
      state.textContent = ui.settings.proxyModes.direct;
      state.className = "set-sync-state tone-muted";
    }
  };

  aiMode.addEventListener("change", () => {
    aiUrlField.hidden = aiMode.value !== "custom";
  });
  graphMode.addEventListener("change", () => {
    graphUrlField.hidden = graphMode.value !== "custom";
  });

  apply(null);
  void getConfig().then(apply);
  return s;
}

function syncSection(status: SyncStatus): HTMLElement {
  const s = section(ui.settings.sync);
  const body = s.querySelector(".set-body")!;

  const state = el<HTMLElement>(`<div class="set-sync-state"></div>`);
  applyState(state, status);
  body.appendChild(state);

  // A stale answer is labelled rather than silently presented as current: it is
  // the last state measured, not one just confirmed against OneDrive.
  const checking = el<HTMLParagraphElement>(`<p class="set-note">${ui.settings.checkingOneDrive}</p>`);
  checking.hidden = !status.stale;
  body.appendChild(checking);

  const checked = row(ui.settings.lastChecked, relative(status.checkedAt));
  const synced = row(ui.settings.lastSynced, relative(status.syncedAt));
  body.appendChild(listCard(checked, synced));

  const progress = el<HTMLDivElement>(`<div class="set-progress" hidden></div>`);

  const actions = el<HTMLDivElement>(`<div class="set-actions"></div>`);
  const conflictHost = el<HTMLDivElement>(`<div class="set-conflict-host"></div>`);

  // Update in place. This used to call `showSettings()`, which tore the page
  // down and paid for both status round trips again.
  const afterSync = () => void refreshStatus();

  const run = (resolve?: ConflictChoice) => {
    progress.hidden = false;
    progress.textContent = ui.common.starting;
    void startSync(resolve ? { resolve } : {})
      .then((job) => followJob(job, progress, null, afterSync))
      .catch((err: Error) => (progress.textContent = err.message));
  };

  // Same reattach as the scan section: a sync outlives a visit to this page.
  followRunningJob("sync", progress, null, afterSync);

  actions.appendChild(button(ui.settings.checkNow, () => void refreshStatus(), ""));
  const syncNow = button(ui.settings.syncNow, () => run(), "primary");
  body.appendChild(actions);
  body.appendChild(conflictHost);
  body.appendChild(progress);

  /** Everything on this section that a fresh status can change. */
  const update = (next: SyncStatus) => {
    applyState(state, next);
    checking.hidden = !next.stale;
    setRowValue(checked, relative(next.checkedAt));
    setRowValue(synced, relative(next.syncedAt));

    // "Sync now" is meaningless in a conflict — the user has to choose a side
    // first — so the resolver replaces it rather than sitting beside it.
    const conflict = next.state === "conflict";
    if (conflict && !conflictHost.firstChild) conflictHost.appendChild(conflictBlock(next, run));
    if (!conflict) conflictHost.replaceChildren();
    if (conflict) syncNow.remove();
    else if (!syncNow.isConnected) actions.appendChild(syncNow);
  };
  updaters.push(update);

  update(status);

  // When the archive is checked at all. These two lived in "kept on this
  // machine", which is where they were written, not where they belong: they are
  // about syncing, and a reader looking for the check interval opened this
  // section, not that one.
  const auto = el<HTMLLabelElement>(
    `<label class="set-check set-toggle"><input type="checkbox" role="switch"><span>${ui.settings.autoCheck}</span></label>`,
  );
  const box = auto.querySelector("input") as HTMLInputElement;
  // The stored value. It was hard-coded to checked, so unticking it looked
  // undone on the next visit; `settings` is absent from an older server.
  box.checked = status.settings?.autoSyncOnLaunch ?? true;
  box.addEventListener("change", () => void saveSyncSettings({ autoSyncOnLaunch: box.checked }));

  const every = el<HTMLDivElement>(`<div class="set-row"><span>${ui.settings.checkEvery}</span></div>`);
  const pick = document.createElement("select");
  pick.className = "set-select";
  for (const minutes of [0, 15, 60, 360]) {
    const option = document.createElement("option");
    option.value = String(minutes);
    option.textContent = ui.settings.interval(minutes);
    pick.appendChild(option);
  }
  pick.value = String(status.settings?.intervalMinutes ?? 0);
  pick.addEventListener("change", () => void saveSyncSettings({ intervalMinutes: Number(pick.value) }));
  every.appendChild(pick);
  body.appendChild(listCard(auto, every));
  return s;
}

function offlineSection(status: SyncStatus): HTMLElement {
  const s = section(ui.settings.kept);
  const body = s.querySelector(".set-body")!;
  const list = listCard();
  list.classList.add("set-pins");
  body.appendChild(list);

  const renderPins = (pins: SyncStatus["pins"]) => {
    if (pins.length === 0) {
      list.replaceChildren(el(`<p class="set-note">${ui.settings.nothingPinned}</p>`));
      return;
    }
    const rows = pins.map((pin) => {
      const r = el<HTMLDivElement>(`<div class="set-row set-pin"><span></span></div>`);
      // A pin's own record only carries the id it was made against — a trip
      // slug or a yyyy-mm month — because that is all a pin needs to function.
      // The reader never asked to see that slug, though; it's an internal
      // identifier; this resolves it back to what they actually recognize.
      const label =
        pin.kind === "trip"
          ? (getCachedIndex()?.sections.find((s) => s.id === pin.id)?.name ?? pin.id)
          : formatMonthLabel(pin.id);
      r.querySelector("span")!.textContent =
        `${pin.kind === "trip" ? ui.settings.pinTrip : ui.settings.pinMonth} · ${label}${pin.originals ? ` · ${ui.settings.withOriginals}` : ""}`;
      // The server always took `originals`; nothing in the app could set it.
      // This records the choice — the next sync fetches or drops the files.
      r.appendChild(
        button(pin.originals ? ui.settings.thumbnailsOnly : ui.settings.includeOriginals, () => {
          void setPin({ ...pin, originals: !pin.originals, pinned: true }).then((res) => renderPins(res.pins));
        }),
      );
      r.appendChild(
        button(ui.settings.unpin, () => {
          // The server answers with the new pin list, so the section can be
          // rebuilt from that alone rather than reloading the whole page.
          void setPin({ ...pin, pinned: false }).then((res) => renderPins(res.pins));
        }),
      );
      return r;
    });
    list.replaceChildren(...rows);
  };

  renderPins(status.pins);
  updaters.push((next) => renderPins(next.pins));
  return s;
}

/**
 * The files the licence asks to travel with the app.
 *
 * LGPL-3.0 (libvips, inside the packaged pipeline) requires the notice to be
 * distributed with the binary, which `desktop/scripts/bundle-pipeline.mjs`
 * does. Being inside the installer is not the same as being reachable, so this
 * is the row that opens them. Shell only — a browser has no build beside it, so
 * the section hides itself there.
 */
/**
 * The About pane: what this is, under which licences, on whose data.
 *
 * The licence texts used to leave the app for whatever editor the machine had;
 * LGPL-3.0 asks for the notices to be reachable, not for the reader to be sent
 * to Notepad. They now open in place.
 */
function aboutSection(archive: ArchiveStatus | null): HTMLElement {
  const s = section(ui.settings.aboutHeading);
  const body = s.querySelector(".set-body")!;

  const head = el<HTMLDivElement>(`<div class="set-about-head"></div>`);
  const mark = el<HTMLSpanElement>(`<span class="set-about-mark" aria-hidden="true"></span>`);
  // The About pane shows the coastal illustration. The app icon is the same
  // card at icon scale, and repeating it here would duplicate the taskbar.

  mark.innerHTML = `<img src="/brand/about-icon.svg" width="80" height="80" alt="" />`;
  const text = el<HTMLDivElement>(`<div class="set-about-text"></div>`);
  text.appendChild(el(`<h3 class="set-about-name"></h3>`) as HTMLElement).textContent = "Photo Archive";
  const chips = el<HTMLDivElement>(`<div class="set-about-chips"></div>`);
  const chip = (value: string) => {
    const node = el<HTMLSpanElement>(`<span class="set-chip"></span>`);
    node.textContent = value;
    chips.appendChild(node);
    return node;
  };
  chip(__APP_VERSION__ || "—");
  if (archive?.schemaVersion) chip(`${ui.settings.schema} v${archive.schemaVersion}`);
  const server = isLocalMachine ? chip(ui.settings.serverVersionUnknown) : null;
  const tagline = el<HTMLParagraphElement>(`<p class="set-note set-about-tagline"></p>`);
  tagline.textContent = ui.settings.aboutTagline;
  text.append(chips, tagline);
  head.append(mark, text);
  body.appendChild(card(head));

  if (server) {
    void checkHealth()
      .then((health) => {
        if (health?.version) server.textContent = `${ui.settings.serverVersion} ${health.version}`;
      })
      .catch(() => {});
  }

  const updater = window.electronAPI?.updates;
  if (updater) body.appendChild(listCard(updateRow(updater)));

  body.appendChild(el(`<h3 class="set-subhead"></h3>`) as HTMLElement).textContent = ui.settings.notices;
  body.appendChild(
    listCard(
      licenceBlock("notices", ui.settings.noticesThirdParty, ui.settings.noticesThirdPartyHint),
      licenceBlock("license", ui.settings.noticesLicense, ui.settings.noticesLicenseHint),
    ),
  );

  body.appendChild(el(`<h3 class="set-subhead"></h3>`) as HTMLElement).textContent = ui.settings.dataSources;
  // CC BY 4.0 asks for credit "as suitable for your medium", so the credit is a
  // sentence here rather than a line of grey text at the bottom of the page.
  body.appendChild(el<HTMLParagraphElement>(`<p class="set-note set-credit-line">${ui.settings.dataCredits}</p>`));
  const links = el<HTMLDivElement>(`<div class="set-about-links"></div>`);
  for (const [label, href] of [
    ["GeoNames", "https://www.geonames.org/"],
    ["Natural Earth", "https://www.naturalearthdata.com/"],
  ] as const) {
    const link = el<HTMLButtonElement>(`<button type="button" class="set-link-chip">${label} ${icon("external", 12)}</button>`);
    link.addEventListener("click", () => {
      const api = window.electronAPI;
      if (api?.openExternal) void api.openExternal(href);
      else window.open(href, "_blank", "noopener");
    });
    links.appendChild(link);
  }
  body.appendChild(links);
  return s;
}

/** One collapsed licence row: a header that reads the text the first time it opens. */
function licenceBlock(which: "notices" | "license", title: string, hint: string): HTMLElement {
  const wrap = el<HTMLDivElement>(`<div class="set-acc"></div>`);
  const head = el<HTMLButtonElement>(
    `<button type="button" class="set-acc-head" aria-expanded="false"><span class="set-acc-caret">${icon("chevron", 12)}</span><span class="set-acc-title"></span><span class="set-acc-hint"></span></button>`,
  );
  head.querySelector(".set-acc-title")!.textContent = title;
  head.querySelector(".set-acc-hint")!.textContent = hint;
  const panelWrap = el<HTMLDivElement>(`<div class="set-acc-body" hidden></div>`);
  const pre = el<HTMLPreElement>(`<pre class="set-licence"></pre>`);
  pre.textContent = ui.settings.licenceLoading;
  panelWrap.appendChild(pre);
  wrap.append(head, panelWrap);

  let loaded = false;
  head.addEventListener("click", () => {
    const open = panelWrap.hidden === true;
    panelWrap.hidden = !open;
    head.setAttribute("aria-expanded", String(open));
    head.classList.toggle("open", open);
    if (!open || loaded) return;
    loaded = true;
    // Compiled in: no IPC, no fetch, and therefore no way to fall through to
    // the SPA's index.html the way a runtime file read did.
    pre.textContent = legalText[which];
  });
  return wrap;
}

function appearanceSection(): HTMLElement {
  const s = section(ui.settings.appearance);
  const body = s.querySelector(".set-body")!;

  const theme = el<HTMLDivElement>(`<div class="set-row"><span>${ui.theme.label}</span></div>`);
  theme.appendChild(renderThemeControl());

  const density = el<HTMLDivElement>(`<div class="set-row"><span>${ui.album.gridDensity}</span></div>`);
  density.appendChild(renderDensityControl());

  // One setting for the interface and the archive's own text — captions, day
  // pages, trips. That text needs translating from Generate first; anything
  // without a translation shows as written.
  //
  // Offered to every reader, remote ones included: the language is per device,
  // copied once from the archive when this browser has none of its own, so a
  // guest picking here is not writing to anybody else's archive — it is
  // settling this browser's answer.
  const language = el<HTMLDivElement>(`<div class="set-row"><span>${ui.language.label}</span></div>`);
  language.appendChild(renderContentLanguageControl(ui.language.label));

  const sidebar = el<HTMLDivElement>(`<div class="set-row"><span>${ui.settings.sidebarWidth}</span></div>`);
  sidebar.appendChild(button(ui.common.reset, resetSidebarWidth));
  body.appendChild(listCard(theme, density, language, sidebar));
  return s;
}

/**
 * Starting the job server at sign-in.
 *
 * The whole reason this switch exists is one machine: the server every reader
 * depends on currently exists only while the desktop window does, so closing
 * the window takes the archive away from the phone and from everyone on the
 * home network, with nothing on screen to say why. Registered at sign-in, the
 * server outlives the window — and the window becomes just another client of
 * it, because `startPipelineServer` adopts a healthy server rather than
 * starting a second copy.
 *
 * In the writable block for the same reason as every other switch here: it
 * writes a Run key and two files under the archive home, and the server
 * refuses that from anything but this machine regardless.
 *
 * Fetched rather than known, because the answer is a fact about the server's
 * machine — and unknown until it says. Until then the row stays hidden, so a
 * control that cannot work is never drawn (the same rule as `canWrite`).
 */
/**
 * Desktop notifications — two switches and one button that proves them.
 *
 * Two rows rather than one three-state mode, because "finished" and "broke"
 * are different appetites for interruption: the quiet a reader wants while a
 * long batch runs is exactly when they still want to hear that something
 * failed, and folding both into one switch is how a failure goes unannounced
 * for a week. The banner choice is deliberately absent (see notify.ts — the
 * switch exists, it just has not earned a row in the form yet).
 *
 * The button is what makes the rest trustworthy. A toast can be blocked per
 * machine, in more ways than this page could detect, so the only honest
 * answer is one real notification — and when Windows refuses, the reason comes
 * back verbatim rather than a shrug.
 */
function notifySection(): HTMLElement {
  const s = section(ui.settings.notify);
  const body = s.querySelector(".set-body")!;
  body.appendChild(el<HTMLParagraphElement>(`<p class="set-note">${ui.settings.notifyNote}</p>`));

  const makeSwitch = (label: string) => {
    const wrap = el<HTMLLabelElement>(
      `<label class="set-check set-toggle" hidden><input type="checkbox" role="switch"><span></span></label>`,
    );
    wrap.querySelector("span")!.textContent = label;
    return { wrap, box: wrap.querySelector("input") as HTMLInputElement };
  };
  const success = makeSwitch(ui.settings.notifySuccess);
  const failures = makeSwitch(ui.settings.notifyFailures);

  const problem = el<HTMLParagraphElement>(`<p class="set-note tone-warn" hidden></p>`);
  const testNote = el<HTMLParagraphElement>(`<p class="set-note" hidden></p>`);
  const testActions = el<HTMLDivElement>(`<div class="set-actions"></div>`);
  const test = button(ui.settings.notifyTest, () => void runTest());
  testActions.appendChild(test);

  const switches = listCard(success.wrap, failures.wrap);
  switches.hidden = true;
  body.append(switches, testActions, testNote, problem);

  // Fetched rather than known: these switches are facts about the server, and
  // a row drawn before it answers is a control that cannot work (the rule
  // `canWrite` and autostart already follow).
  let saved: ConfigStatus | null = null;
  const apply = (next: ConfigStatus) => {
    saved = next;
    switches.hidden = false;
    success.wrap.hidden = failures.wrap.hidden = false;
    success.box.checked = next.notify.success;
    failures.box.checked = next.notify.failures;
  };

  const save = async (key: "NOTIFY_SUCCESS" | "NOTIFY_FAILURES", on: boolean, box: HTMLInputElement) => {
    problem.hidden = true;
    try {
      apply(await saveConfig({ [key]: on ? "1" : "0" }));
    } catch (err) {
      // Snap back: a switch that stays where it was pushed after a refused
      // save is worse than one that returns to what the server is doing.
      box.checked = !on;
      problem.textContent = (err as Error).message;
      problem.hidden = false;
    }
  };
  success.box.addEventListener("change", () => void save("NOTIFY_SUCCESS", success.box.checked, success.box));
  failures.box.addEventListener("change", () => void save("NOTIFY_FAILURES", failures.box.checked, failures.box));

  const runTest = async () => {
    problem.hidden = testNote.hidden = true;
    test.disabled = true;
    try {
      await testNotification();
      testNote.textContent = ui.settings.notifyTested;
      testNote.hidden = false;
    } catch (err) {
      problem.textContent = `${ui.settings.notifyTestFailed} ${(err as Error).message}`;
      problem.hidden = false;
    } finally {
      test.disabled = false;
    }
  };

  void getConfig().then((next) => {
    if (next) apply(next);
  });
  return s;
}

/**
 * Copies a URL without assuming a secure context.
 *
 * The address this exists to hand over is `http://192.168.x.y:17923`, which is
 * not a secure context: `navigator.clipboard` is absent there, and that is
 * exactly the phone case the copy button is for. `execCommand("copy")` is
 * deprecated but still the one thing that works on an insecure origin, so it
 * is the fallback rather than the whole story. False means neither worked, and
 * the button says so instead of pretending.
 */
async function copyToClipboard(text: string): Promise<boolean> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Permission or an insecure context: try the old path.
    }
  }
  const area = document.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "");
  area.style.position = "fixed";
  area.style.top = "0";
  area.style.opacity = "0";
  document.body.appendChild(area);
  area.select();
  try {
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    area.remove();
  }
}

/**
 * A QR code for one URL, as SVG.
 *
 * Offline and client-side: `qrcode-generator` only turns the string into
 * modules, so the address never leaves the machine and the phone does not have
 * to be told anything by a third party. Error correction M survives a phone
 * camera at a modest size; `scalable` lets the stylesheet choose the pixels.
 */
function qrSvg(url: string): string {
  const qr = qrcode(0, "M");
  qr.addData(url);
  qr.make();
  // The white background is part of the SVG, so a dark theme cannot invert the
  // modules and leave a code no camera will read.
  return qr.createSvgTag({ cellSize: 3, margin: 1, scalable: true });
}

/** Four squares and a corner: reads as "QR" at 16px without a label. */
const QR_ICON = icon("qr", 15);

/** The shield Windows puts on anything that will ask for administrator consent. */
const UAC_SHIELD = icon("shield", 13);

/**
 * The QR code, on request.
 *
 * An address list is read; a wall of codes is looked at. The code is one press
 * away per address rather than always on screen, and it opens as a dialog so
 * the phone can be held up to it without the settings page scrolling away.
 */
function openQrDialog(url: string): void {
  const dialog = el<HTMLDialogElement>(
    `<dialog class="qr-dialog"><div class="qr-card"><h4></h4><div class="qr-code"></div><code class="qr-url"></code><button type="button" class="set-btn"></button></div></dialog>`,
  );
  dialog.querySelector("h4")!.textContent = ui.settings.remoteQrTitle;
  dialog.querySelector(".qr-code")!.innerHTML = qrSvg(url);
  dialog.querySelector(".qr-url")!.textContent = url;
  const close = dialog.querySelector("button")!;
  close.textContent = ui.settings.remoteQrClose;
  close.addEventListener("click", () => dialog.close());
  dialog.addEventListener("close", () => dialog.remove());
  // Clicking the backdrop closes it, the way a dialog is expected to behave;
  // the card itself stops the event by being the target's child.
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) dialog.close();
  });
  document.body.appendChild(dialog);
  dialog.showModal();
}

/**
 * Who may reach the job server — and the button that restarts it.
 *
 * Two values are shown at once, deliberately: what the server is doing *now*
 * (makeAccess and server.listen took their answers from `.env` at startup) and
 * what is saved for next time, with `restartNeeded` between them. Showing only
 * the saved value would claim a change that has not happened; showing only the
 * running one would make a successful save look like a refusal.
 *
 * Restart belongs here rather than behind a second "apply" button: this is the
 * section whose changes need it, and a server that simply wants restarting is
 * the same button.
 */
function remoteSection(): HTMLElement {
  const s = section(ui.settings.remote);
  const body = s.querySelector(".set-body")!;
  body.appendChild(el<HTMLParagraphElement>(`<p class="set-note">${ui.settings.remoteNote}</p>`));

  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

  /**
   * The thing the section is for: what another device types.
   *
   * The URLs are built only from what the server reported (its own bind, its
   * own ports), never from `location` — the settings page may be open on the
   * server's own loopback whereas the phone needs the LAN address. When the
   * bind is loopback there is no such address, and the block says so with the
   * action that changes it instead of printing a URL that cannot work.
   */
  const reach = el<HTMLDivElement>(`<div class="set-reach"></div>`);
  const reachLead = el<HTMLParagraphElement>(`<p class="set-reach-lead"></p>`);
  const urlList = el<HTMLUListElement>(`<ul class="set-urls"></ul>`);
  reach.append(reachLead, urlList);
  const exposeFromHere = button(ui.settings.remoteExpose, () => {
    exposed.checked = true;
    void save({ exposed: true });
  });
  const reachActions = el<HTMLDivElement>(`<div class="set-actions"></div>`);
  reachActions.appendChild(exposeFromHere);
  reach.appendChild(reachActions);

  const urlRow = (url: string): HTMLLIElement => {
    const item = el<HTMLLIElement>(`<li class="set-url"></li>`);
    const line = el<HTMLDivElement>(`<div class="set-url-text"><code></code></div>`);
    line.querySelector("code")!.textContent = url;
    const copy = button(ui.settings.remoteCopy, () => {
      void copyToClipboard(url).then((ok) => {
        copy.textContent = ok ? ui.settings.remoteCopied : ui.settings.remoteCopyFailed;
        window.setTimeout(() => {
          copy.textContent = ui.settings.remoteCopy;
        }, 1500);
      });
    });
    // One code per address, behind its own icon: with more than one interface
    // there is no honest way to pick "the" address for a single code.
    //
    // The code carries the **phone** address, `/mobile/`, while the row and the
    // copy button carry the plain one: the QR exists to be scanned by a phone,
    // and a desktop that types the address gets the desktop layout.
    const phoneUrl = `${url}/mobile/`;
    const qr = el<HTMLButtonElement>(`<button type="button" class="set-icon-btn">${QR_ICON}</button>`);
    qr.title = ui.settings.remoteQr;
    qr.setAttribute("aria-label", `${ui.settings.remoteQr} — ${phoneUrl}`);
    qr.addEventListener("click", () => openQrDialog(phoneUrl));
    line.append(copy, qr);
    item.appendChild(line);
    return item;
  };

  const hostRow = row(ui.settings.remoteHost, "—");
  const passRow = row(ui.settings.remotePassword, "—");
  // The file, not its contents: a failed restart says "look in data\serve.log"
  // and this is the path worth copying. Hidden until the server sends one —
  // it sends null to anyone but the machine running it.
  const logRow = row(ui.settings.remoteLogFile, "");
  logRow.hidden = true;
  const openWarn = el<HTMLParagraphElement>(`<p class="set-note tone-warn" hidden>${ui.settings.remoteOpen}</p>`);
  const savedWarn = el<HTMLParagraphElement>(`<p class="set-note tone-warn" hidden>${ui.settings.remoteSaved}</p>`);
  const infoCard = listCard(hostRow, passRow, logRow);
  body.append(reach, infoCard, openWarn, savedWarn);

  const exposedLabel = el<HTMLLabelElement>(
    `<label class="set-check set-toggle" hidden><input type="checkbox" role="switch"><span>${ui.settings.remoteExpose}</span></label>`,
  );
  const exposed = exposedLabel.querySelector("input") as HTMLInputElement;

  const keyField = labelledInput(
    ui.settings.remoteNewPassword,
    `<input type="password" name="remote-password" autocomplete="new-password" spellcheck="false" />`,
  );
  const keyInput = keyField.querySelector("input") as HTMLInputElement;

  const keyActions = el<HTMLDivElement>(`<div class="set-actions"></div>`);
  const saveKey = button(ui.settings.remoteSetPassword, () => void save({ password: keyInput.value }));
  const clearKey = button(ui.settings.remoteClearPassword, () => void save({ password: null }));
  keyActions.append(saveKey, clearKey);

  /**
   * Windows Firewall — never touched silently, but not a lecture either.
   *
   * Two states, because there are two: the ports are allowed, or they are not
   * and the reader has to act. The rule and ports the button adds live in its
   * tooltip and in the UAC prompt that press raises — the places someone
   * approving a firewall change actually looks.
   *
   * It is a row beside the log file, not a card of its own: it is one more
   * fact about the running server, and a box made it read as a separate task.
   */
  const firewallRow = row(ui.settings.firewallLabel, "");
  firewallRow.classList.add("set-row-action");
  firewallRow.hidden = true;
  const firewallValue = firewallRow.querySelector("b")!;
  const firewallAllow = button("", () => void addFirewall());
  firewallAllow.hidden = true;
  firewallAllow.innerHTML = `${UAC_SHIELD}<span></span>`;
  const allowLabel = firewallAllow.querySelector("span")!;
  allowLabel.textContent = ui.settings.firewallAllow;
  firewallRow.appendChild(firewallAllow);
  const firewallProblem = el<HTMLParagraphElement>(`<p class="set-note tone-warn" hidden></p>`);
  // Raw, not a summary: a refused elevation and a netsh error are fixed by
  // different things, and only the original words say which one happened.
  const firewallOutput = el<HTMLPreElement>(`<pre class="set-output" hidden></pre>`);

  const applyFirewall = (status: FirewallStatus | null) => {
    // No answer from an older server, or not Windows: there is nothing honest
    // to draw, so the row stays out of the way rather than guessing.
    if (!status || !status.supported) {
      firewallRow.hidden = true;
      firewallProblem.hidden = true;
      firewallOutput.hidden = true;
      return;
    }
    firewallRow.hidden = false;
    const wanted = ui.settings.remotePorts(status.ports);
    if (status.readable && status.allows) {
      firewallValue.textContent = ui.settings.firewallAllowed;
      firewallAllow.hidden = true;
      firewallProblem.hidden = true;
      firewallOutput.hidden = true;
      // Which rule did it is worth knowing on hover, not worth a sentence:
      // either this page's rule, or the one Windows wrote when its own prompt
      // was allowed. Both mean the phone can connect.
      firewallRow.title =
        status.via === "program" && status.programRule
          ? ui.settings.firewallViaProgram(status.programRule)
          : ui.settings.firewallViaNamed(status.rule, wanted);
      return;
    }
    // A private-only rule cannot help while Windows has the network on
    // Public, so the action is the network setting, not the UAC button.
    const publicOnly = Boolean(status.networkProfile) && !status.networkPrivate;
    firewallValue.textContent = publicOnly
      ? ui.settings.firewallPublicNetwork(status.networkProfile ?? "Public")
      : ui.settings.firewallNeeds;
    firewallRow.removeAttribute("title");
    firewallAllow.hidden = publicOnly;
    allowLabel.textContent = ui.settings.firewallAllow;
    if (!publicOnly) {
      firewallAllow.title = ui.settings.firewallRuleDetail(wanted, status.rule);
      firewallAllow.setAttribute("aria-label", `${ui.settings.firewallAllow} — ${firewallAllow.title}`);
    }
    if (!status.readable) {
      firewallProblem.textContent = ui.settings.firewallUnreadable;
      firewallProblem.hidden = false;
      if (status.detail) {
        firewallOutput.textContent = status.detail;
        firewallOutput.hidden = false;
      }
    }
  };

  const addFirewall = async () => {
    firewallProblem.hidden = true;
    firewallOutput.hidden = true;
    firewallAllow.disabled = true;
    allowLabel.textContent = ui.settings.firewallWaiting;
    try {
      const attempt = await allowThroughFirewall();
      applyFirewall(attempt.status);
      if (!attempt.ok) {
        firewallProblem.textContent = attempt.error ?? ui.settings.firewallFailed;
        firewallProblem.hidden = false;
        if (attempt.output) {
          firewallOutput.textContent = attempt.output;
          firewallOutput.hidden = false;
        }
      }
    } catch (err) {
      // The request itself failed (server stopped, proxy timed out): the raw
      // message is all there is, and it is more useful than "failed".
      firewallProblem.textContent = (err as Error).message;
      firewallProblem.hidden = false;
    } finally {
      firewallAllow.disabled = false;
      // Re-label from the latest status when it arrived; otherwise restore the
      // wording that was there before the attempt.
      const latest = await getFirewallStatus().catch(() => null);
      if (latest) applyFirewall(latest);
      else allowLabel.textContent = ui.settings.firewallAllow;
    }
  };

  // The firewall row joins the same list as the log file, not a card of its
  // own: same component, same group, directly under the file path.
  infoCard.appendChild(firewallRow);
  body.insertBefore(firewallProblem, openWarn);
  body.insertBefore(firewallOutput, openWarn);

  const showReach = (status: RemoteAccessStatus) => {
    // The plain address, as typed into another computer's browser. The phone
    // layout lives at `/mobile/`, but only the QR code points there: a laptop
    // that scans nothing should get the layout it has a screen for.
    const urls = status.addresses.map((ip) => `http://${ip}:${status.port}`);
    urlList.replaceChildren();
    if (!status.exposed) {
      // There is no address to type while the bind is loopback. Saying that,
      // with the action that changes it, is more useful than printing
      // `127.0.0.1` — which on the phone means the phone itself.
      reach.classList.add("is-local");
      reachLead.textContent = ui.settings.remoteLocalOnly;
      exposeFromHere.hidden = status.savedExposed;
      return;
    }
    reach.classList.remove("is-local");
    exposeFromHere.hidden = true;
    if (!status.pageServed) {
      // The API may be up while the page is not. A URL that refuses the
      // connection is worse than saying so, because the phone has no console
      // to explain it.
      reachLead.textContent = ui.settings.remoteNoPage;
      return;
    }
    reachLead.textContent = urls.length ? ui.settings.remoteOpenHere : ui.settings.remoteNoAddress;
    for (const url of urls) urlList.appendChild(urlRow(url));
  };

  const restartActions = el<HTMLDivElement>(`<div class="set-actions"></div>`);
  const restart = button(ui.settings.restart, () => void restartNow(), "primary");
  restartActions.appendChild(restart);

  const progress = el<HTMLParagraphElement>(`<p class="set-note" hidden></p>`);
  const problem = el<HTMLParagraphElement>(`<p class="set-note tone-warn" hidden></p>`);
  body.append(card(exposedLabel, keyField), keyActions, restartActions, progress, problem);

  let current: RemoteAccessStatus | null = null;

  const apply = (status: RemoteAccessStatus | null) => {
    if (!status) return;
    current = status;
    showReach(status);
    setRowValue(hostRow, status.host);
    setRowValue(passRow, status.hasPassword ? ui.settings.remotePasswordSet : ui.settings.remotePasswordUnset);
    logRow.hidden = !status.logFile;
    if (status.logFile) setPathValue(logRow, status.logFile);
    // The checkbox shows what is *saved*, because that is what ticking it
    // changes; the running answer is the row above, and `restartNeeded` is the
    // line between them.
    exposedLabel.hidden = false;
    exposed.checked = status.savedExposed;
    const runningOpen = status.exposed && !status.hasPassword;
    const savedOpen = status.savedExposed && !status.savedHasPassword;
    openWarn.hidden = !(runningOpen || savedOpen);
    openWarn.textContent = runningOpen ? ui.settings.remoteOpen : ui.settings.remoteRefused;
    // A saved open-without-password state is refused at start and needs a
    // password before a restart can apply it, so "restart to apply" would be
    // the wrong instruction there.
    savedWarn.hidden = !status.restartNeeded || (savedOpen && !status.exposed);
    if (status.restartNeeded) {
      // Name what differs instead of "saved": a divergence can be inherited
      // from an earlier session (or the harness pinning the environment), and
      // "Saved" reads like something the reader just did.
      const changes: string[] = [];
      if (status.savedExposed !== status.exposed) {
        changes.push(`${status.host} → ${status.savedExposed ? "0.0.0.0" : "127.0.0.1"}`);
      }
      if (status.savedHasPassword !== status.hasPassword) {
        changes.push(
          `${ui.settings.remotePassword} → ${status.savedHasPassword ? ui.settings.remotePasswordSet : ui.settings.remotePasswordUnset}`,
        );
      }
      savedWarn.textContent = ui.settings.remoteSaved(changes.join("；"));
    }
    clearKey.hidden = !(status.hasPassword || status.savedHasPassword);
  };

  const save = async (patch: { exposed?: boolean; password?: string | null }) => {
    problem.hidden = true;
    // Fail closed in the form too, with the same words in the reader's
    // language: the server enforces the rule as well and answers 400.
    if (patch.exposed === true && !patch.password && current && !current.savedHasPassword) {
      exposed.checked = current.savedExposed;
      problem.textContent = ui.settings.remotePasswordRequired;
      problem.hidden = false;
      return;
    }
    if (patch.password === null && current?.savedExposed && patch.exposed !== false) {
      problem.textContent = ui.settings.remotePasswordClearBlocked;
      problem.hidden = false;
      return;
    }
    try {
      apply(await setRemoteAccess(patch));
      keyInput.value = "";
    } catch (err) {
      // The server's own wording: "not a host this server can bind" is the
      // useful half of an invalid answer, and it is not this side's to improve.
      problem.textContent = (err as Error).message;
      problem.hidden = false;
      void remoteAccessStatus().then(apply);
    }
  };

  exposed.addEventListener("change", () => void save({ exposed: exposed.checked }));

  /** Waits for a server that has been asked to replace itself. */
  const waitForServer = async (): Promise<boolean> => {
    for (let attempt = 0; attempt < 60; attempt++) {
      if (await checkHealth()) return true;
      await sleep(500);
    }
    return false;
  };

  const restartNow = async () => {
    problem.hidden = true;
    restart.disabled = true;
    progress.textContent = ui.settings.restarting;
    progress.hidden = false;
    try {
      await restartServer();
      // The handover starts ~300ms after this answer and closes the listener;
      // asking sooner would reach the server that is on its way out and reload
      // straight into the gap it leaves.
      await sleep(1500);
      if (await waitForServer()) {
        location.reload();
        return;
      }
      progress.textContent = ui.settings.restartFailed;
    } catch (err) {
      // Most likely a running job, which the server refuses on purpose.
      progress.hidden = true;
      problem.textContent = (err as Error).message;
      problem.hidden = false;
    } finally {
      restart.disabled = false;
    }
  };

  void remoteAccessStatus().then(apply);
  void getFirewallStatus().then(applyFirewall);
  return s;
}

function backgroundSection(): HTMLElement {
  const s = section(ui.settings.background);
  const body = s.querySelector(".set-body")!;

  const note = el<HTMLParagraphElement>(`<p class="set-note">${ui.settings.backgroundNote}</p>`);
  const control = el<HTMLLabelElement>(
    `<label class="set-check set-toggle" hidden><input type="checkbox" role="switch"><span>${ui.settings.backgroundOn}</span></label>`,
  );
  const box = control.querySelector("input") as HTMLInputElement;
  // What the Run key holds, carried by the checkbox's own hint rather than a
  // row of its own: a registered command is a fact about the switch, not a
  // setting — and with the box off, that line is the reason why.
  const where = el<HTMLParagraphElement>(`<p class="set-note" hidden></p>`);
  const problem = el<HTMLParagraphElement>(`<p class="set-note tone-warn" hidden></p>`);
  // The one control that must exist when the server cannot answer: every row
  // beside it asks the server something, and this one is for when there is
  // nobody to ask. Shell-only (IPC), so it exists exactly where a window does.
  const startBtn = el<HTMLButtonElement>(`<button type="button" class="set-btn" hidden>${ui.settings.startServer}</button>`);
  body.append(note, control, where, problem, startBtn);

  startBtn.addEventListener("click", () => {
    const api = window.electronAPI;
    if (!api?.startPipeline) return;
    problem.hidden = true;
    startBtn.disabled = true;
    startBtn.textContent = ui.settings.startServerBusy;
    void api
      .startPipeline()
      .then((r) => {
        if (r.ok) {
          // Settings draws from the server; reload so every row fills in from
          // the one that just came up.
          location.reload();
          return;
        }
        problem.textContent = r.error || ui.settings.startServerFailed;
        problem.hidden = false;
      })
      .catch(() => {
        problem.textContent = ui.settings.startServerFailed;
        problem.hidden = false;
      })
      .finally(() => {
        startBtn.disabled = false;
        startBtn.textContent = ui.settings.startServer;
      });
  });

  const apply = (status: AutostartStatus | null) => {
    // No answer at all: keep the explanation, and offer the way out — the
    // start button — instead of drawing a checkbox that would fail on click.
    if (!status) {
      note.textContent = ui.settings.backgroundNote;
      control.hidden = true;
      where.hidden = true;
      startBtn.hidden = false;
      return;
    }
    if (!status.supported) {
      note.textContent = ui.settings.backgroundUnsupported;
      control.hidden = true;
      where.hidden = true;
      return;
    }
    note.textContent = ui.settings.backgroundNote;
    control.hidden = false;
    box.checked = status.enabled;
    // The registered command is the switch's own footnote: what it will start
    // when ticked, or — with the box off — whose archive that Run key belongs
    // to, which is the whole reason a checked box can mean someone else's home.
    where.hidden = !status.command;
    if (status.command) {
      where.textContent = status.enabled
        ? ui.settings.backgroundWhere(status.command)
        : ui.settings.backgroundForeign(status.command);
      where.classList.toggle("tone-warn", !status.enabled);
    }
  };

  box.addEventListener("change", () => {
    const want = box.checked;
    problem.hidden = true;
    box.disabled = true;
    void setAutostart(want)
      .then(apply)
      .catch((err: Error) => {
        // Back to what the server says it is, not what the click hoped for.
        box.checked = !want;
        problem.textContent = err.message;
        problem.hidden = false;
      })
      .finally(() => {
        box.disabled = false;
      });
  });

  void autostartStatus().then(apply);
  return s;
}

function storageSection(status: SyncStatus): HTMLElement {
  const s = section(ui.settings.storage);
  const body = s.querySelector(".set-body")!;

  const files = ui.settings.files;
  const metadata = row(ui.settings.metadata, "");
  const thumbs = row(ui.settings.thumbnails, "");
  const originals = row(ui.settings.originals, "");
  const total = row(ui.settings.total, "");
  body.append(metadata, thumbs, originals, total);

  const update = (next: SyncStatus) => {
    const st = next.storage;
    setRowValue(metadata, mb(st.metadataBytes));
    setRowValue(thumbs, `${files(st.thumbnails.count)} · ${mb(st.thumbnails.bytes)}`);
    setRowValue(originals, `${files(st.originals.count)} · ${mb(st.originals.bytes)}`);
    setRowValue(total, mb(st.metadataBytes + st.thumbnails.bytes + st.originals.bytes));
  };
  update(status);
  updaters.push(update);

  const actions = el<HTMLDivElement>(`<div class="set-actions"></div>`);
  // Pinned files survive: clearing a cache must not silently undo "keep this".
  for (const [label, category] of [
    [ui.settings.clearThumbnails, "thumbnails"],
    [ui.settings.clearOriginals, "originals"],
  ] as const) {
    actions.appendChild(
      button(label, () => {
        void clearCache(category).then(() => refreshStatus());
      }),
    );
  }
  body.appendChild(actions);
  body.appendChild(
    el(`<p class="set-note">${ui.settings.storageNote}</p>`),
  );
  return s;
}
