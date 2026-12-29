/**
 * First-run setup — the four-page wizard, now source-first.
 *
 * A local-only library never needs Microsoft sign-in: page 1 chooses between
 * OneDrive and a folder on this computer, and the local branch registers (or
 * imports a mirror from) that folder and scans it. OneDrive stays an optional
 * addition from Settings later; this wizard does not force it as the first
 * source. The server still decides whether setup is needed (`setupNeeded`) and
 * a completed local setup writes its own record in `oobe.json` rather than
 * borrowing OneDrive's scan timestamp.
 */
import { el } from "./photoUi";
import { icon } from "./icons";
import type { ConfigStatus, JobRecord } from "@travel-archive/shared";
import { contentLanguage, setContentLanguage } from "./contentLang";
import { jobPhase, ui } from "./i18n";
import {
  archiveStatus,
  canWrite,
  checkHealth,
  completeSetup,
  getConfig,
  importOrSyncLocalUsbMirror,
  inspectLocalUsbMirror,
  LocalSourceRequestError,
  oobeSignIn,
  oobeState,
  registerLocalSource,
  saveConfig,
  startLocalScan,
  startScan,
  startSync,
  validateGeneration,
  watchJob,
  type LocalSourceOption,
  type LocalUsbMirrorSummary,
  type OobeState,
} from "./backend";
import { createFolderPanel, type FolderPanel } from "./photoFolder";
import { refreshArchiveSourceOptions } from "./sourceSelector";

type SetupPath = "onedrive" | "local";

interface ScanState {
  job: JobRecord | null;
  stop: (() => void) | null;
  error: string | null;
  photos: number | null;
  months: number | null;
}

type LocalPending =
  | { kind: "register"; directoryPath: string; label: string }
  | { kind: "import" | "sync"; directoryPath: string; label: string; mirror: LocalUsbMirrorSummary };

interface LocalDraft {
  path: string;
  name: string;
  pending: LocalPending | null;
  busy: boolean;
  status: string;
  statusTone: "" | "warn";
  conflict: LocalSourceRequestError | null;
  sourceId: string | null;
}

interface State {
  step: 1 | 2 | 3 | 4;
  path: SetupPath | null;
  signedIn: boolean;
  deviceCode: OobeState["deviceCode"];
  signingIn: boolean;
  /** Seed for the folder panel; after construction the panel owns the path. */
  photosFolder: string;
  config: ConfigStatus | null;
  keyDraft: string;
  /** The provider picked in the wizard, held across re-renders until saved. */
  providerDraft: string;
  /** The last validation of that pick: a failed one blocks Continue. */
  validateFailed: boolean;
  saveError: string | null;
  scan: ScanState | null;
  /**
   * The signed-in account already has an archive in OneDrive, so page 4 copies
   * its metadata here instead of running a first scan.
   */
  existing: boolean;
  local: LocalDraft;
  /** Explicit local setup completion; a local scan writes this before exit. */
  setupCompleted: boolean;
  completing: boolean;
  completionError: string | null;
}

let state: State = fresh();
let poll: number | null = null;
let active = false;

function fresh(): State {
  return {
    step: 1,
    path: null,
    signedIn: false,
    deviceCode: null,
    signingIn: false,
    photosFolder: "",
    config: null,
    keyDraft: "",
    providerDraft: "",
    validateFailed: false,
    saveError: null,
    scan: null,
    existing: false,
    local: {
      path: "",
      name: "",
      pending: null,
      busy: false,
      status: "",
      statusTone: "",
      conflict: null,
      sourceId: null,
    },
    setupCompleted: false,
    completing: false,
    completionError: null,
  };
}

/**
 * Where the wizard was in this tab, so a refresh during setup resumes instead
 * of dropping the reader into a half-built archive.
 */
const STEP_KEY = "setup.step";
const PATH_KEY = "setup.path";
const LOCAL_SOURCE_KEY = "setup.localSource";

const resumedStep = (): 1 | 2 | 3 | 4 | null => {
  const n = Number(sessionStorage.getItem(STEP_KEY));
  return n >= 1 && n <= 4 ? (n as 1 | 2 | 3 | 4) : null;
};

const resumedPath = (): SetupPath | null => {
  const value = sessionStorage.getItem(PATH_KEY);
  return value === "onedrive" || value === "local" ? value : null;
};

const goto = (step: 1 | 2 | 3 | 4): void => {
  state.step = step;
  sessionStorage.setItem(STEP_KEY, String(step));
};

function rememberPath(path: SetupPath): void {
  state.path = path;
  sessionStorage.setItem(PATH_KEY, path);
}

function folderName(path: string): string {
  return path.replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean).at(-1) ?? "";
}

/** Whether this machine is still owed the wizard. */
export async function setupNeeded(): Promise<boolean> {
  try {
    if (!canWrite()) return false;
    const s = await oobeState();
    if (!s) return false;
    // Completed local setup has no OneDrive scan timestamp, so `oobe.json` is
    // the authority. It also overrides a stale tab that still remembers step 4.
    if (s.setupComplete === true) return false;
    return (s.neverScanned && !s.archiveExists) || resumedStep() !== null;
  } catch {
    return false;
  }
}

export function showSetup(opts: { onDone: () => void }): void {
  if (active) return;
  active = true;
  state = fresh();
  state.step = resumedStep() ?? 1;
  state.path = resumedPath();
  const rememberedSource = sessionStorage.getItem(LOCAL_SOURCE_KEY);
  if (rememberedSource) state.local.sourceId = rememberedSource;
  if (state.step > 1 && !state.path) state.step = 1;
  if (state.step === 4 && state.path === "local" && !state.local.sourceId) state.step = 2;
  document.body.classList.add("setup-active");

  const content = document.getElementById("content")!;
  content.replaceChildren(el(`<div class="loading">${ui.setup.loading}</div>`));

  const exit = (next: () => void): void => {
    stopPoll();
    state.scan?.stop?.();
    active = false;
    sessionStorage.removeItem(STEP_KEY);
    sessionStorage.removeItem(PATH_KEY);
    sessionStorage.removeItem(LOCAL_SOURCE_KEY);
    document.body.classList.remove("setup-active");
    next();
  };

  const render = (): void => {
    content.replaceChildren(renderPage());
    wirePage();
  };

  const stopPoll = (): void => {
    if (poll !== null) {
      window.clearInterval(poll);
      poll = null;
    }
  };

  const refreshOobe = async (): Promise<void> => {
    const s = await oobeState();
    if (!s || !active) return;
    // Existing OneDrive archive: copy metadata instead of re-scanning. Only on
    // the OneDrive branch: a local-only setup that happens to have a signed-in
    // token from before should still finish as a local library.
    if (state.path === "onedrive" && s.signedIn && s.archiveExists) {
      state.existing = true;
      state.signedIn = true;
      state.deviceCode = null;
      goto(4);
      stopPoll();
      render();
      void startExistingSync();
      return;
    }
    const before = `${state.signedIn}${state.deviceCode?.code ?? ""}`;
    state.signedIn = s.signedIn;
    state.deviceCode = s.deviceCode;
    if (s.photosFolder !== state.photosFolder) {
      state.photosFolder = s.photosFolder;
      folderPanel?.setServerPath(s.photosFolder);
    }
    const after = `${state.signedIn}${state.deviceCode?.code ?? ""}`;
    if (before !== after) render();
    if (s.signedIn) stopPoll();
  };

  const startPoll = (): void => {
    if (poll !== null) return;
    poll = window.setInterval(() => void refreshOobe(), 2000);
  };

  // --- OneDrive folder panel, shared with Settings (photoFolder.ts) ---------
  let folderPanel: FolderPanel | null = null;
  let paintFooter2: (() => void) | null = null;
  const panelOf = (): FolderPanel => {
    if (!folderPanel) {
      folderPanel = createFolderPanel(state.photosFolder);
      folderPanel.onChange(() => paintFooter2?.());
    }
    return folderPanel;
  };

  // --- AI page shared by both branches --------------------------------------
  const loadConfig = async (): Promise<void> => {
    if (state.config) return;
    state.config = await getConfig();
    if (!state.providerDraft) state.providerDraft = state.config?.provider ?? "";
    render();
  };

  const saveGeneration = async (): Promise<void> => {
    state.saveError = null;
    state.validateFailed = false;
    try {
      const cfg = state.config;
      const select = document.getElementById("setup-provider") as HTMLSelectElement | null;
      const provider = select?.value || state.providerDraft || cfg?.provider;
      if (provider) {
        const verdict = await validateGeneration(provider, state.keyDraft);
        if (!verdict.ok) {
          state.validateFailed = true;
          state.saveError =
            verdict.kind === "auth" ? ui.setup.keyRejected(verdict.detail) : ui.setup.cannotReach(verdict.detail);
          render();
          return;
        }
      }
      const patch: Record<string, string> = {};
      if (provider) patch.AI_PROVIDER = provider;
      const key = state.keyDraft.trim();
      if (key && provider) patch[`${provider.toUpperCase()}_API_KEY`] = key;
      if (Object.keys(patch).length) await saveConfig(patch);
      state.keyDraft = "";
      enterStep4();
    } catch (err) {
      state.saveError = (err as Error).message;
      render();
    }
  };

  // --- local folder branch ---------------------------------------------------
  const usbErrorText = (error: unknown): string => {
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
  };

  const resetLocalFeedback = (): void => {
    state.local.pending = null;
    state.local.conflict = null;
    state.local.status = "";
    state.local.statusTone = "";
  };

  const inspectLocal = async (): Promise<void> => {
    if (state.local.busy) return;
    const directoryPath = state.local.path.trim();
    if (!directoryPath) {
      state.local.status = ui.settings.localSourcePathRequired;
      state.local.statusTone = "warn";
      render();
      document.getElementById("setup-local-path")?.focus();
      return;
    }
    state.local.busy = true;
    state.local.pending = null;
    state.local.conflict = null;
    state.local.status = ui.settings.localSourceUsbChecking;
    state.local.statusTone = "";
    render();
    try {
      const result = await inspectLocalUsbMirror(directoryPath);
      if (result.kind === "register") {
        state.local.pending = {
          kind: "register",
          directoryPath,
          label: state.local.name.trim() || folderName(directoryPath),
        };
        state.local.status = ui.settings.localSourceUsbRegisterPreview;
      } else {
        state.local.pending = {
          kind: result.kind,
          directoryPath,
          label: result.mirror.label,
          mirror: result.mirror,
        };
        state.local.status =
          result.kind === "import"
            ? ui.settings.localSourceUsbImportPreview(result.mirror.label, result.mirror.months, result.mirror.photos)
            : ui.settings.localSourceUsbSyncPreview(result.mirror.label, result.mirror.months, result.mirror.photos);
      }
    } catch (error) {
      state.local.pending = null;
      state.local.status = usbErrorText(error);
      state.local.statusTone = "warn";
    } finally {
      state.local.busy = false;
      render();
    }
  };

  const finishLocalSource = async (sourceId: string): Promise<void> => {
    state.local.sourceId = sourceId;
    sessionStorage.setItem(LOCAL_SOURCE_KEY, sourceId);
    state.local.busy = false;
    state.local.pending = null;
    state.local.conflict = null;
    await refreshArchiveSourceOptions();
    goto(3);
    render();
    void loadConfig();
  };

  const confirmLocal = async (): Promise<void> => {
    const current = state.local.pending;
    if (state.local.busy || !current) return;
    state.local.busy = true;
    state.local.status =
      current.kind === "import"
        ? ui.settings.localSourceUsbImporting
        : current.kind === "sync"
          ? ui.settings.localSourceUsbSyncing
          : ui.settings.localSourceUsbAdding;
    state.local.statusTone = "";
    render();
    try {
      if (current.kind === "register") {
        const source: LocalSourceOption = await registerLocalSource(
          current.directoryPath,
          state.local.name.trim() || current.label,
        );
        await finishLocalSource(source.sourceId);
      } else {
        const result = await importOrSyncLocalUsbMirror(current.directoryPath);
        await finishLocalSource(result.source.sourceId);
      }
    } catch (error) {
      state.local.busy = false;
      if (error instanceof LocalSourceRequestError && error.code === "sync-conflict") {
        state.local.conflict = error;
        state.local.status = ui.settings.localSourceUsbConflictLead(error.conflicts.length);
        state.local.statusTone = "warn";
      } else {
        state.local.status = usbErrorText(error);
        state.local.statusTone = "warn";
      }
      render();
    }
  };

  const resolveLocalConflict = async (resolution: "local" | "mirror"): Promise<void> => {
    const current = state.local.pending;
    if (state.local.busy || !current || current.kind === "register") return;
    state.local.busy = true;
    state.local.status =
      resolution === "local" ? ui.settings.localSourceUsbUsingLocal : ui.settings.localSourceUsbUsingMirror;
    state.local.statusTone = "";
    render();
    try {
      const result = await importOrSyncLocalUsbMirror(current.directoryPath, resolution);
      await finishLocalSource(result.source.sourceId);
    } catch (error) {
      state.local.busy = false;
      if (error instanceof LocalSourceRequestError && error.code === "sync-conflict") {
        state.local.conflict = error;
        state.local.status = ui.settings.localSourceUsbConflictLead(error.conflicts.length);
      } else {
        state.local.conflict = null;
        state.local.status = usbErrorText(error);
      }
      state.local.statusTone = "warn";
      render();
    }
  };

  // --- page 4 runs -----------------------------------------------------------
  const markLocalComplete = async (): Promise<void> => {
    if (state.setupCompleted || state.completing) return;
    state.completing = true;
    state.completionError = null;
    render();
    try {
      await completeSetup("local");
      state.setupCompleted = true;
      await refreshArchiveSourceOptions();
    } catch (error) {
      state.completionError = (error as Error).message;
    } finally {
      state.completing = false;
      render();
    }
  };

  const startLocalScanFirst = async (): Promise<void> => {
    if (!state.local.sourceId) {
      goto(2);
      render();
      return;
    }
    state.saveError = null;
    state.completionError = null;
    state.scan = { job: null, stop: null, error: null, photos: null, months: null };
    render();
    const follow = (job: JobRecord): void => {
      state.scan!.job = job;
      render();
      state.scan!.stop = watchJob(job.id, (update) => {
        if (!state.scan) return;
        state.scan.job = update;
        if (update.status === "done" || update.status === "failed") {
          state.scan.stop?.();
          state.scan.stop = null;
          if (update.status === "failed") {
            state.scan.error =
              update.error?.startsWith("Local scan incomplete")
                ? ui.setup.localScanIncomplete
                : (update.error ?? ui.setup.localScanFailed);
          } else {
            const result = update.result ?? {};
            state.scan.photos = typeof result.indexed === "number" ? result.indexed : 0;
            state.scan.months = typeof result.months === "number" ? result.months : 0;
            void markLocalComplete();
          }
        }
        render();
      });
    };
    try {
      follow(await startLocalScan(state.local.sourceId, "incremental"));
    } catch (err) {
      const health = await checkHealth().catch(() => null);
      if (health?.running?.kind === "scan") {
        follow(health.running);
        return;
      }
      state.scan.error = (err as Error).message;
      render();
    }
  };

  const startFirstScan = async (): Promise<void> => {
    state.saveError = null;
    state.scan = { job: null, stop: null, error: null, photos: null, months: null };
    render();
    const follow = (job: JobRecord): void => {
      state.scan!.job = job;
      render();
      state.scan!.stop = watchJob(job.id, (update) => {
        if (!state.scan) return;
        state.scan.job = update;
        if (update.status === "done" || update.status === "failed") {
          state.scan.stop?.();
          state.scan.stop = null;
          if (update.status === "failed") state.scan.error = update.error ?? ui.setup.scanFailed;
          else {
            void completeSetup("onedrive")
              .then(() => {
                state.setupCompleted = true;
              })
              .catch(() => undefined);
            void archiveStatus().then((s) => {
              if (!state.scan) return;
              state.scan.photos = s?.totals.photos ?? null;
              state.scan.months = s?.months.length ?? null;
              render();
            });
          }
        }
        render();
      });
    };
    try {
      follow(await startScan({ mode: "incremental" }));
    } catch (err) {
      const health = await checkHealth().catch(() => null);
      if (health?.running) {
        follow(health.running);
        return;
      }
      state.scan.error = (err as Error).message;
      render();
    }
  };

  const startExistingSync = async (): Promise<void> => {
    state.saveError = null;
    state.scan = { job: null, stop: null, error: null, photos: null, months: null };
    render();
    const follow = (job: JobRecord): void => {
      state.scan!.job = job;
      render();
      state.scan!.stop = watchJob(job.id, (update) => {
        if (!state.scan) return;
        state.scan.job = update;
        if (update.status === "done" || update.status === "failed") {
          state.scan.stop?.();
          state.scan.stop = null;
          if (update.status === "failed") state.scan.error = update.error ?? ui.setup.existingFailed;
          else {
            void completeSetup("onedrive")
              .then(() => {
                state.setupCompleted = true;
              })
              .catch(() => undefined);
            void archiveStatus().then((s) => {
              if (!state.scan) return;
              state.scan.photos = s?.totals.photos ?? 0;
              state.scan.months = s?.months.length ?? null;
              render();
            });
          }
        }
        render();
      });
    };
    try {
      follow(await startSync({}));
    } catch (err) {
      const health = await checkHealth().catch(() => null);
      if (health?.running) {
        follow(health.running);
        return;
      }
      state.scan.error = (err as Error).message;
      render();
    }
  };

  const enterStep4 = (): void => {
    goto(4);
    render();
    if (state.path === "local") void startLocalScanFirst();
  };

  // --- rendering ------------------------------------------------------------
  const renderPage = (): HTMLElement => {
    const page = el<HTMLDivElement>(`<div class="setup-page"></div>`);
    page.append(
      el(`<div class="setup-head"><h1>${ui.setup.title}</h1><span class="setup-count">${state.step} / 4</span></div>`),
    );
    const card = el(`<div class="setup-card"></div>`);
    page.appendChild(card);
    const foot = el(`<div class="setup-foot"></div>`);
    page.appendChild(foot);

    const primary = (label: string, onClick: () => void, blocked = false): HTMLButtonElement | null => {
      if (blocked) return null;
      const b = el<HTMLButtonElement>(`<button type="button" class="set-btn primary setup-primary"></button>`);
      b.textContent = label;
      b.addEventListener("click", onClick);
      foot.appendChild(b);
      return b;
    };
    const secondary = (label: string, onClick: () => void): HTMLButtonElement => {
      const b = el<HTMLButtonElement>(`<button type="button" class="set-btn setup-secondary"></button>`);
      b.textContent = label;
      b.addEventListener("click", onClick);
      foot.appendChild(b);
      return b;
    };

    if (state.step === 1) {
      card.appendChild(el(`<h2>${ui.setup.langTitle}</h2>`));
      const lang = el(`<div class="setup-lang"></div>`);
      for (const [value, label] of [
        ["zh-Hans", "中文"],
        ["en", "English"],
      ] as const) {
        const b = el<HTMLButtonElement>(`<button type="button" class="set-btn"></button>`);
        b.textContent = label;
        if (contentLanguage() === value) b.classList.add("on");
        b.addEventListener("click", () => {
          setContentLanguage(value);
          render();
        });
        lang.appendChild(b);
      }
      card.appendChild(lang);

      card.appendChild(el(`<h2>${ui.setup.sourceTitle}</h2>`));
      card.appendChild(el(`<p class="set-note">${ui.setup.sourceNote}</p>`));
      const choices = el(`<div class="setup-sources" role="radiogroup" aria-label="${ui.setup.sourceTitle}"></div>`);
      for (const value of ["onedrive", "local"] as const) {
        const b = el<HTMLButtonElement>(`<button type="button" class="setup-source-option" role="radio"></button>`);
        b.dataset.path = value;
        const on = state.path === value;
        b.classList.toggle("on", on);
        b.setAttribute("aria-checked", String(on));
        b.appendChild(el(`<span class="setup-source-name"></span>`)).textContent =
          value === "onedrive" ? ui.setup.sourceOneDrive : ui.setup.sourceLocal;
        b.appendChild(el(`<span class="setup-source-hint"></span>`)).textContent =
          value === "onedrive" ? ui.setup.sourceOneDriveHint : ui.setup.sourceLocalHint;
        b.addEventListener("click", () => {
          rememberPath(value);
          state.saveError = null;
          render();
        });
        choices.appendChild(b);
      }
      card.appendChild(choices);
      if (!state.path) foot.appendChild(el(`<span class="setup-blocked">${ui.setup.needSource}</span>`));
      primary(
        ui.setup.continue,
        () => {
          goto(2);
          render();
          if (state.path === "onedrive") void refreshOobe();
        },
        !state.path,
      );
    } else if (state.step === 2 && state.path === "local") {
      card.appendChild(el(`<h2>${ui.setup.localFolderTitle}</h2>`));
      card.appendChild(el(`<p class="set-note">${ui.setup.localFolderNote}</p>`));
      const pathField = el(`<label class="set-scan-field"><span>${ui.settings.localSourcePath}</span></label>`);
      const pathInput = el<HTMLInputElement>(`
        <input id="setup-local-path" type="text" class="set-select" placeholder="${ui.settings.localSourcePathPlaceholder}"
          autocomplete="off" spellcheck="false" />
      `);
      pathInput.value = state.local.path;
      const pathRow = el(`<div class="set-source-path-row"></div>`);
      pathRow.appendChild(pathInput);
      if (window.electronAPI?.selectDirectory) {
        const choose = el<HTMLButtonElement>(`<button type="button" class="set-btn"></button>`);
        choose.textContent = ui.settings.localSourceChooseFolder;
        choose.addEventListener("click", () => {
          void window.electronAPI?.selectDirectory?.().then((selected) => {
            if (!selected) return;
            state.local.path = selected;
            pathInput.value = selected;
            if (!state.local.name.trim()) {
              state.local.name = folderName(selected);
              nameInput.value = state.local.name;
            }
            resetLocalFeedback();
            render();
          });
        });
        pathRow.appendChild(choose);
      }
      pathField.appendChild(pathRow);
      card.appendChild(pathField);

      const nameField = el<HTMLLabelElement>(`<label class="set-scan-field"><span>${ui.settings.localSourceLabel}</span><input type="text" class="set-select" autocomplete="off" /></label>`);
      const nameInput = nameField.querySelector<HTMLInputElement>("input")!;
      nameInput.value = state.local.name;
      nameInput.placeholder = folderName(state.local.path);
      if (state.local.pending && state.local.pending.kind !== "register") nameField.hidden = true;
      card.appendChild(nameField);

      const conflictList = el<HTMLParagraphElement>(`<p class="set-note set-source-conflict-list"></p>`);
      conflictList.textContent = state.local.conflict
        ? state.local.conflict.conflicts.slice(0, 6).join("\n") +
          (state.local.conflict.conflicts.length > 6 ? `\n+${state.local.conflict.conflicts.length - 6}` : "")
        : "";
      conflictList.hidden = !state.local.conflict;
      const statusNode = el<HTMLParagraphElement>(`<p class="set-progress"></p>`);
      statusNode.textContent = state.local.status;
      statusNode.hidden = !state.local.status;
      if (state.local.statusTone === "warn") statusNode.classList.add("tone-warn");
      card.append(statusNode, conflictList);

      let localFooter: (() => void) | null = null;
      const clearForEdit = (): void => {
        if (state.local.busy) return;
        resetLocalFeedback();
        conflictList.hidden = true;
        statusNode.hidden = true;
        statusNode.textContent = "";
        nameField.hidden = false;
        localFooter?.();
      };
      pathInput.addEventListener("input", () => {
        state.local.path = pathInput.value;
        clearForEdit();
      });
      nameInput.addEventListener("input", () => {
        state.local.name = nameInput.value;
        if (state.local.pending && state.local.pending.kind === "register") {
          state.local.pending = { ...state.local.pending, label: nameInput.value.trim() || folderName(state.local.path) };
        }
      });
      pathInput.addEventListener("keydown", (event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          if (!state.local.busy && !state.local.pending) void inspectLocal();
        }
      });

      localFooter = (): void => {
        foot.replaceChildren();
        secondary(ui.setup.back, () => {
          resetLocalFeedback();
          goto(1);
          render();
        });
        if (state.local.busy) return;
        if (state.local.conflict) {
          const conflict = state.local.conflict;
          if (conflict.canPreferLocal) {
            primary(ui.settings.localSourceUsbUseLocal, () => void resolveLocalConflict("local"));
          }
          const mirror = secondary(ui.settings.localSourceUsbUseMirror, () => void resolveLocalConflict("mirror"));
          if (!conflict.canPreferLocal) mirror.classList.add("primary");
          secondary(ui.common.cancel, () => {
            resetLocalFeedback();
            render();
          });
          return;
        }
        const pending = state.local.pending;
        const missing = !state.local.path.trim();
        if (missing) foot.appendChild(el(`<span class="setup-blocked">${ui.settings.localSourcePathRequired}</span>`));
        const label = pending
          ? pending.kind === "import"
            ? ui.settings.localSourceUsbConfirmImport
            : pending.kind === "sync"
              ? ui.settings.localSourceUsbConfirmSync
              : ui.settings.localSourceUsbConfirmRegister
          : ui.setup.localCheck;
        primary(
          label,
          () => {
            if (state.local.pending) void confirmLocal();
            else void inspectLocal();
          },
          missing,
        );
      };
      localFooter();
    } else if (state.step === 2) {
      // OneDrive branch: sign in on this page, then confirm the folder.
      if (!state.signedIn) {
        card.appendChild(el(`<h2>${ui.setup.signTitle}</h2>`));
        card.appendChild(el(`<p class="set-note">${ui.setup.signNote}</p>`));
        const b = el<HTMLButtonElement>(`<button type="button" class="set-btn"></button>`);
        b.textContent = state.signingIn ? ui.setup.signingIn : ui.setup.signInBtn;
        b.addEventListener("click", () => {
          state.signingIn = true;
          state.saveError = null;
          render();
          void oobeSignIn()
            .then(() => startPoll())
            .catch((err: Error) => {
              console.error("[setup] sign-in request failed:", err);
              state.signingIn = false;
              state.saveError = err.message;
              render();
            })
            .then(() => refreshOobe());
        });
        card.appendChild(b);
        if (state.saveError) card.appendChild(el(`<p class="set-note tone-warn">${state.saveError}</p>`));
        if (state.deviceCode) {
          const code = el(`<div class="setup-code"></div>`);
          code.appendChild(el(`<p>${ui.setup.codeHint}</p>`));
          const link = el<HTMLAnchorElement>(`<a href="${state.deviceCode.url}" target="_blank" rel="noreferrer"></a>`);
          link.textContent = state.deviceCode.url;
          code.appendChild(link);
          code.appendChild(el(`<code>${state.deviceCode.code}</code>`));
          card.appendChild(code);
        }
        secondary(ui.setup.back, () => {
          stopPoll();
          goto(1);
          render();
        });
        foot.appendChild(el(`<span class="setup-blocked">${ui.setup.needSignIn}</span>`));
      } else {
        card.appendChild(el(`<h2>${ui.setup.folderTitle}</h2>`));
        card.appendChild(panelOf().root);
        paintFooter2 = (): void => {
          foot.replaceChildren();
          secondary(ui.setup.back, () => {
            stopPoll();
            goto(1);
            render();
          });
          const good = panelOf().ok();
          if (!good) foot.appendChild(el(`<span class="setup-blocked">${ui.setup.needFolder}</span>`));
          primary(
            ui.setup.continue,
            () => {
              void (async () => {
                if (await panelOf().stamp()) {
                  goto(3);
                  render();
                  void loadConfig();
                }
              })();
            },
            !good,
          );
        };
        paintFooter2();
      }
    } else if (state.step === 3) {
      card.appendChild(el(`<h2>${ui.setup.aiTitle}</h2>`));
      card.appendChild(el(`<p class="set-note">${ui.setup.aiNote}</p>`));
      card.appendChild(el(`<p class="set-note">${ui.setup.aiSend}</p>`));
      const row = el(`<div class="setup-ai"></div>`);
      const select = el<HTMLSelectElement>(`<select id="setup-provider" class="setup-input"></select>`);
      const selected = (): string => state.providerDraft || state.config?.provider || "";
      for (const p of state.config?.providers ?? []) {
        const opt = el<HTMLOptionElement>(`<option value="${p.id}"></option>`);
        opt.textContent = p.label;
        if (p.id === selected()) opt.selected = true;
        select.appendChild(opt);
      }
      select.addEventListener("change", () => {
        state.providerDraft = select.value;
        state.keyDraft = "";
        state.validateFailed = false;
        render();
      });
      row.appendChild(select);
      const picked = (state.config?.providers ?? []).find((p) => p.id === select.value);
      const needsKey = picked?.scope !== "local" || picked?.requiresKey === true;
      const keyMissingNow = (): boolean =>
        !!state.config &&
        needsKey &&
        picked?.editable.apiKey !== false &&
        !Boolean(picked?.hasKey) &&
        state.keyDraft.trim() === "";
      const keyStateNode = (): HTMLElement => {
        if (picked?.hasKey) return el(`<p class="set-note">${icon("check", 14)} ${ui.setup.keySet}</p>`);
        if (state.keyDraft.trim()) return el(`<p class="set-note">${ui.setup.keyTyped}</p>`);
        return el(`<p class="set-note tone-warn">${ui.setup.keyMissing}</p>`);
      };
      if (needsKey) {
        const key = el<HTMLInputElement>(`<input type="password" class="setup-input" autocomplete="off"></input>`);
        key.placeholder = ui.setup.aiKeyHint;
        key.value = state.keyDraft;
        key.addEventListener("input", () => {
          state.keyDraft = key.value;
          document.getElementById("setup-keystate")?.replaceChildren(keyStateNode());
          paintFooter3();
        });
        row.appendChild(key);
      }
      card.appendChild(row);
      if (needsKey && state.config) {
        const keyState = el(`<div id="setup-keystate"></div>`);
        keyState.appendChild(keyStateNode());
        card.appendChild(keyState);
        if (picked?.platformUrl) {
          const link = el<HTMLAnchorElement>(`<a class="setup-link" target="_blank" rel="noreferrer"></a>`);
          link.href = picked.platformUrl;
          link.textContent = ui.setup.platformLink;
          link.insertAdjacentHTML("beforeend", icon("external", 12));
          card.appendChild(link);
        }
      }
      card.appendChild(el(`<p class="set-note">${ui.setup.aiSkipNote}</p>`));
      if (state.saveError) card.appendChild(el(`<p class="set-note tone-warn">${state.saveError}</p>`));
      const backToFolder = (): void => {
        if (state.path === "local") {
          state.local.pending = null;
          state.local.conflict = null;
          state.local.status = "";
          state.local.statusTone = "";
        }
        goto(2);
        render();
      };
      const paintFooter3 = (): void => {
        foot.replaceChildren();
        secondary(ui.setup.back, backToFolder);
        if (keyMissingNow() || state.validateFailed) {
          secondary(ui.setup.skip, () => {
            state.keyDraft = "";
            state.providerDraft = state.config?.provider ?? "";
            state.validateFailed = false;
            enterStep4();
          });
        }
        if (keyMissingNow()) foot.appendChild(el(`<span class="setup-blocked">${ui.setup.needKey}</span>`));
        primary(ui.setup.continue, () => void saveGeneration(), !state.config || keyMissingNow());
      };
      paintFooter3();
    } else {
      // Page 4 has three faces: a local first scan, a OneDrive first scan, or
      // copying an existing OneDrive archive's metadata.
      const local = state.path === "local";
      const existing = !local && state.existing;
      const scan = state.scan;
      const title = local ? ui.setup.localScanTitle : existing ? ui.setup.existingTitle : ui.setup.scanTitle;
      card.appendChild(el(`<h2>${title}</h2>`));
      if (!scan) {
        if (local) card.appendChild(el(`<p class="set-note">${ui.setup.localScanStarting}</p>`));
        else {
          card.appendChild(el(`<p class="set-note">${existing ? ui.setup.existingSyncing : ui.setup.scanNote}</p>`));
          if (!existing) primary(ui.setup.startScan, () => void startFirstScan());
        }
      } else if (scan.error) {
        card.appendChild(el(`<p class="set-note tone-warn">${scan.error}</p>`));
        primary(ui.setup.retry, () =>
          void (local ? startLocalScanFirst() : existing ? startExistingSync() : startFirstScan()),
        );
      } else if (scan.photos !== null) {
        const done = local
          ? ui.setup.localScanDone(scan.photos, scan.months ?? 0)
          : existing
            ? ui.setup.existingDone(scan.months)
            : ui.setup.scanDone(scan.photos, scan.months ?? 0);
        card.appendChild(el(`<p class="setup-done">${done}</p>`));
        if (local) {
          if (state.completionError) {
            card.appendChild(
              el(`<p class="set-note tone-warn">${ui.setup.localCompletionFailed(state.completionError)}</p>`),
            );
          }
          const open = primary(ui.setup.openArchive, () => {
            void (async () => {
              if (!state.setupCompleted) await markLocalComplete();
              if (state.setupCompleted && active) exit(opts.onDone);
            })();
          });
          if (open && (state.completing || state.completionError)) {
            open.disabled = state.completing;
          }
        } else {
          // Optional add-local-source panel is kept on the OneDrive path.
          const localSection = el<HTMLElement>(`<section class="setup-local-source"></section>`);
          localSection.appendChild(el(`<h3>${ui.settings.localSources}</h3>`));
          const optional = el<HTMLParagraphElement>(`<p class="set-note"></p>`);
          optional.textContent = ui.settings.localSourceOptionalNote;
          localSection.appendChild(optional);
          const note = el<HTMLParagraphElement>(`<p class="set-note"></p>`);
          note.textContent = ui.settings.localSourceAddNote;
          localSection.appendChild(note);

          const path = el<HTMLInputElement>(`
            <input type="text" class="set-select" placeholder="${ui.settings.localSourcePathPlaceholder}"
              autocomplete="off" spellcheck="false" />
          `);
          path.id = "setup-local-source-path";
          const pathField = el<HTMLDivElement>(`<div class="set-scan-field"></div>`);
          const pathLabel = el<HTMLLabelElement>(`<label for="setup-local-source-path"></label>`);
          pathLabel.textContent = ui.settings.localSourcePath;
          const pathRow = el<HTMLDivElement>(`<div class="set-source-path-row"></div>`);
          pathRow.appendChild(path);
          pathField.append(pathLabel, pathRow);
          localSection.appendChild(pathField);

          const name = el<HTMLInputElement>(`<input type="text" class="set-select" autocomplete="off" />`);
          const nameField = el<HTMLLabelElement>(`<label class="set-scan-field"></label>`);
          const nameLabel = el<HTMLSpanElement>(`<span></span>`);
          nameLabel.textContent = ui.settings.localSourceLabel;
          nameField.append(nameLabel, name);
          localSection.appendChild(nameField);

          const status = el<HTMLParagraphElement>(`<p class="set-progress" hidden></p>`);
          localSection.appendChild(status);
          const actions = el<HTMLDivElement>(`<div class="set-actions"></div>`);
          const choose = el<HTMLButtonElement>(`<button type="button" class="set-btn"></button>`);
          choose.textContent = ui.settings.localSourceChooseFolder;
          if (window.electronAPI?.selectDirectory) {
            choose.addEventListener("click", () => {
              void window.electronAPI?.selectDirectory?.().then((selected) => {
                if (!selected) return;
                path.value = selected;
                if (!name.value.trim()) name.value = folderName(selected);
              });
            });
            pathRow.appendChild(choose);
          }
          const add = el<HTMLButtonElement>(`<button type="button" class="set-btn primary"></button>`);
          add.textContent = ui.settings.localSourceAdd;
          add.addEventListener("click", () => {
            const directoryPath = path.value.trim();
            const label = name.value.trim() || folderName(directoryPath);
            if (!directoryPath) {
              status.hidden = false;
              status.textContent = ui.settings.localSourcePathRequired;
              path.focus();
              return;
            }
            add.disabled = true;
            status.hidden = false;
            status.textContent = ui.common.starting;
            void registerLocalSource(directoryPath, label)
              .then(async () => {
                path.value = "";
                name.value = "";
                status.textContent = ui.settings.localSourceAdded;
                await refreshArchiveSourceOptions();
              })
              .catch((error: Error) => (status.textContent = error.message))
              .finally(() => (add.disabled = false));
          });
          actions.appendChild(add);
          localSection.appendChild(actions);
          path.addEventListener("input", () => {
            if (!name.value.trim()) name.value = folderName(path.value);
          });
          card.appendChild(localSection);
          primary(ui.setup.openArchive, () => exit(opts.onDone));
        }
      } else {
        if (existing) card.appendChild(el(`<p class="set-note">${ui.setup.existingNote}</p>`));
        const job = scan.job;
        const big = el(`<div class="setup-scan"></div>`);
        const phase = jobPhase(job?.progress.phase ?? "starting");
        const { done, total } = job?.progress ?? { done: 0, total: 0 };
        big.appendChild(el(`<div class="setup-scan-phase"></div>`)).textContent = `${phase}`;
        const bar = el(`<div class="job-bar"><div class="job-bar-fill"></div></div>`);
        bar.querySelector<HTMLElement>(".job-bar-fill")!.style.width =
          total > 0 ? `${Math.round((done / total) * 100)}%` : "0%";
        big.appendChild(bar);
        big.appendChild(el(`<div class="setup-scan-count"></div>`)).textContent =
          total > 0 ? `${done} / ${total}` : "";
        const tail = (job?.log ?? []).slice(-3).join("\n");
        if (tail) big.appendChild(el(`<pre class="setup-log"></pre>`)).textContent = tail;
        card.appendChild(big);
      }
      // Back is for undoing a choice, not abandoning a running run. A failed
      // scan can still step back; a running one owns the page.
      if (!scan || scan.error) {
        if (local) {
          if (scan?.error)
            secondary(ui.setup.back, () => {
              goto(3);
              render();
            });
        } else if (!existing) {
          secondary(ui.setup.back, () => {
            goto(3);
            render();
          });
        }
      }
    }
    return page;
  };

  const wirePage = (): void => {
    if (state.step === 3 && !state.config) void loadConfig();
    if (state.step === 2 && state.path === "onedrive" && !state.signedIn && state.deviceCode) startPoll();
  };

  const boot = async (): Promise<void> => {
    const s = await oobeState();
    if (!active) return;
    if (s) {
      state.signedIn = s.signedIn;
      state.deviceCode = s.deviceCode;
      state.photosFolder = s.photosFolder;
    }
    if (state.path === "onedrive") await refreshOobe();
    if (!active) return;
    render();
    if (state.step === 4 && state.path === "local" && state.local.sourceId && !state.scan) {
      void startLocalScanFirst();
    }
  };
  void boot();
}
