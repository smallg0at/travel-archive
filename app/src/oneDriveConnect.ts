/**
 * Settings → OneDrive when this machine is using a local-only library.
 *
 * Reuses the server's device-code sign-in and folder probe without entering
 * the first-run wizard. Signing in only connects the account; copying an
 * existing archive or starting a first scan stays an explicit button press.
 */
import { el } from "./photoUi";
import { ui } from "./i18n";
import { oobeSignIn, oobeState, startScan, startSync, watchJob, type OobeState } from "./backend";
import { createFolderPanel, type FolderPanel } from "./photoFolder";
import { button, listCard, row, section } from "./settingsUi";
import { refreshArchiveSourceOptions } from "./sourceSelector";

type Phase = "idle" | "signing" | "waiting" | "existing" | "folder" | "working" | "done";

export interface OneDriveConnectHooks {
  /** Called once the existing archive is synced or the first scan finishes. */
  onConnected: () => void;
  /** Register a teardown for timers and job streams when Settings leaves. */
  cleanup: (stop: () => void) => void;
}

export function oneDriveConnectSection(hooks: OneDriveConnectHooks): HTMLElement {
  const s = section(ui.settings.oneDriveConnection);
  const body = s.querySelector(".set-body")!;
  const statusRow = row(ui.settings.oneDriveConnection, ui.settings.oneDriveNotConnected);
  const statusValue = statusRow.querySelector("b") as HTMLElement;
  const statusCard = listCard(statusRow);
  body.appendChild(statusCard);

  const note = el<HTMLParagraphElement>(`<p class="set-note"></p>`);
  note.textContent = ui.settings.oneDriveConnectNote;
  body.appendChild(note);

  const codeBox = el<HTMLDivElement>(`<div class="setup-code" hidden></div>`);
  body.appendChild(codeBox);

  const actions = el<HTMLDivElement>(`<div class="set-actions"></div>`);
  body.appendChild(actions);

  const folderHost = el<HTMLDivElement>(`<div class="set-connect-folder" hidden></div>`);
  body.appendChild(folderHost);

  const progress = el<HTMLDivElement>(`<div class="set-progress" hidden></div>`);
  body.appendChild(progress);

  let phase: Phase = "idle";
  let state: OobeState | null = null;
  let error = "";
  let workingText = "";
  let folder: FolderPanel | null = null;
  let pollTimer: number | null = null;
  let stopWatch: (() => void) | null = null;
  let destroyed = false;

  const stopPoll = (): void => {
    if (pollTimer !== null) {
      window.clearInterval(pollTimer);
      pollTimer = null;
    }
  };
  hooks.cleanup(() => {
    destroyed = true;
    stopPoll();
    stopWatch?.();
    stopWatch = null;
  });

  const setStatus = (text: string, tone: "muted" | "ok" | "warn" | "bad" = "muted"): void => {
    statusValue.textContent = text;
    statusValue.className = tone === "muted" ? "" : `tone-${tone}`;
  };

  const paint = (): void => {
    if (destroyed) return;
    // The code box only exists while the browser sign-in is pending.
    const code = state?.deviceCode;
    codeBox.hidden = !(code && (phase === "signing" || phase === "waiting"));
    if (!codeBox.hidden && code) {
      codeBox.replaceChildren();
      codeBox.appendChild(el(`<p>${ui.settings.oneDriveWaitingNote}</p>`));
      const link = el<HTMLAnchorElement>(`<a href="${code.url}" target="_blank" rel="noreferrer"></a>`);
      link.textContent = code.url;
      codeBox.appendChild(link);
      codeBox.appendChild(el(`<code>${code.code}</code>`));
    }

    actions.replaceChildren();
    folderHost.hidden = phase !== "folder";
    progress.hidden = true;
    progress.className = "set-progress";

    if (phase === "idle") {
      setStatus(ui.settings.oneDriveNotConnected, "muted");
      note.textContent = error ? error : ui.settings.oneDriveConnectNote;
      note.classList.toggle("tone-warn", !!error);
      actions.appendChild(button(ui.settings.oneDriveConnectBtn, () => void beginSignIn(), "primary"));
    } else if (phase === "signing" || phase === "waiting") {
      setStatus(ui.settings.oneDriveWaiting, "warn");
      note.textContent = ui.settings.oneDriveConnectNote;
      note.classList.remove("tone-warn");
      progress.hidden = false;
      progress.textContent = phase === "signing" ? ui.settings.oneDriveConnecting : ui.settings.oneDriveWaiting;
    } else if (phase === "existing") {
      setStatus(ui.setup.signedIn, "ok");
      note.textContent = ui.settings.oneDriveExistingNote;
      note.classList.remove("tone-warn");
      actions.appendChild(button(ui.settings.oneDriveSyncExistingBtn, () => void syncExisting(), "primary"));
      if (error) {
        progress.hidden = false;
        progress.classList.add("tone-warn");
        progress.textContent = error;
      }
    } else if (phase === "folder") {
      setStatus(ui.setup.signedIn, "ok");
      note.textContent = ui.settings.oneDriveFolderNote;
      note.classList.remove("tone-warn");
      actions.appendChild(button(ui.settings.oneDriveStartScanBtn, () => void startFirstScan(), "primary"));
      if (error) {
        progress.hidden = false;
        progress.classList.add("tone-warn");
        progress.textContent = error;
      }
    } else if (phase === "working") {
      setStatus(ui.setup.signedIn, "ok");
      note.textContent = ui.settings.oneDriveConnectNote;
      note.classList.remove("tone-warn");
      progress.hidden = false;
      progress.textContent = workingText;
    } else if (phase === "done") {
      setStatus(ui.setup.signedIn, "ok");
      note.textContent = ui.settings.oneDriveDone;
      note.classList.remove("tone-warn");
    }
  };

  const ensureFolder = (serverPath: string): FolderPanel => {
    if (folder) return folder;
    folder = createFolderPanel(serverPath);
    folder.onChange(() => {
      if (!destroyed && phase === "folder" && error === ui.settings.oneDriveNoFolder) {
        error = "";
        paint();
      }
    });
    folderHost.replaceChildren(folder.root);
    return folder;
  };

  const handleSignedIn = (next: OobeState): void => {
    state = next;
    note.classList.remove("tone-warn");
    error = "";
    // OneDrive becomes a selectable source as soon as the account is connected;
    // the active source stays where it was (local by default).
    void refreshArchiveSourceOptions();
    if (next.archiveExists) {
      phase = "existing";
      folderHost.hidden = true;
    } else {
      phase = "folder";
      const panel = ensureFolder(next.photosFolder);
      panel.setServerPath(next.photosFolder);
      void panel.probe();
    }
    paint();
  };

  const poll = async (): Promise<void> => {
    const next = await oobeState();
    if (destroyed || !next) return;
    state = next;
    if (next.signedIn) {
      stopPoll();
      handleSignedIn(next);
      return;
    }
    if (next.deviceCode) {
      phase = "waiting";
      paint();
    }
  };

  const startPoll = (): void => {
    if (pollTimer !== null) return;
    pollTimer = window.setInterval(() => void poll(), 2000);
  };

  const finishJob = (): void => {
    stopWatch = null;
    phase = "done";
    paint();
    hooks.onConnected();
  };

  const follow = (jobId: string, existing: boolean): void => {
    stopWatch = watchJob(jobId, (update) => {
      if (destroyed) return;
      if (update.status === "done") {
        finishJob();
      } else if (update.status === "failed" || update.status === "cancelled") {
        stopWatch = null;
        phase = existing ? "existing" : "folder";
        error = update.error ?? ui.settings.oneDriveJobFailed;
        paint();
      }
    });
  };

  const syncExisting = async (): Promise<void> => {
    error = "";
    phase = "working";
    workingText = ui.settings.oneDriveWorkingSync;
    paint();
    try {
      const job = await startSync({});
      follow(job.id, true);
    } catch (err) {
      phase = "existing";
      error = (err as Error).message;
      paint();
    }
  };

  const startFirstScan = async (): Promise<void> => {
    const panel = folder;
    if (!panel || !panel.ok()) {
      await panel?.probe();
      if (!panel?.ok()) {
        error = ui.settings.oneDriveNoFolder;
        paint();
        return;
      }
    }
    error = "";
    workingText = ui.settings.oneDriveWorkingScan;
    paint();
    const stamped = await panel.stamp();
    if (!stamped) {
      phase = "folder";
      error = ui.settings.oneDriveNoFolder;
      paint();
      return;
    }
    phase = "working";
    paint();
    try {
      const job = await startScan({ mode: "incremental" });
      follow(job.id, false);
    } catch (err) {
      phase = "folder";
      error = (err as Error).message;
      paint();
    }
  };

  const beginSignIn = async (): Promise<void> => {
    error = "";
    phase = "signing";
    paint();
    try {
      const result = await oobeSignIn();
      if (destroyed) return;
      if (result.signedIn) {
        const next = await oobeState();
        if (next && !destroyed) handleSignedIn(next);
        return;
      }
      // The endpoint returns at once with `pending`; the code arrives through
      // the same state read the poll already uses.
      startPoll();
      await poll();
    } catch (err) {
      phase = "idle";
      error = `${ui.settings.oneDriveSignInFailed}: ${(err as Error).message}`;
      paint();
    }
  };

  paint();
  // The caller only mounts this when the initial state said "not signed in",
  // but read once so a stale Settings render can still reflect the truth.
  void oobeState().then((next) => {
    if (destroyed || !next) return;
    state = next;
    if (next.signedIn) handleSignedIn(next);
    else if (next.deviceCode) {
      phase = "waiting";
      paint();
      startPoll();
    }
  });

  return s;
}
