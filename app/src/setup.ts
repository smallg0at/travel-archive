/**
 * First-run setup — the four-page wizard from docs/oobe.md.
 *
 * The server decides whether this appears (`setupNeeded`), and it only ever
 * does on this machine, before the archive has been scanned: at that point
 * there is nothing to show — no index exists until the wizard's last page
 * runs the first scan — so the wizard *is* the first screen rather than a
 * dialog over an empty one.
 *
 * Deliberately not a View kind: it is not reachable from the nav, adds no
 * history entry, and hides the sidebar and search while it is up (there is
 * nothing in them yet). It hands control back through the callbacks it was
 * given, and leaves no state behind when it is dismissed — the design's
 * "skipping records nothing" — so a reload re-enters it.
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
  getConfig,
  oobeSignIn,
  oobeState,
  registerLocalSource,
  saveConfig,
  startScan,
  startSync,
  validateGeneration,
  watchJob,
  type OobeState,
} from "./backend";
import { createFolderPanel, type FolderPanel } from "./photoFolder";
import { refreshArchiveSourceOptions } from "./sourceSelector";

interface ScanState {
  job: JobRecord | null;
  stop: (() => void) | null;
  error: string | null;
  photos: number | null;
  months: number | null;
}

interface State {
  step: 1 | 2 | 3 | 4;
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
   * The account turned out to already have an archive in OneDrive, so the last
   * page copies it here instead of running a first scan. Decided from
   * `/oobe`'s `archiveExists`, and re-decided when a step is resumed.
   */
  existing: boolean;
}

let state: State = fresh();
let poll: number | null = null;
let active = false;

function fresh(): State {
  return {
    step: 1,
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
  };
}

/**
 * Where the wizard was **in this tab**.
 *
 * `neverScanned` alone is not enough: the folder stamp (what releases the
 * first scan) used to gate this function too, so pressing Continue on page 2
 * and reloading dropped the reader into the app with no way back — and the
 * auto scan would quietly finish the wizard behind them. A step this tab
 * recorded means "still in progress" and keeps the wizard alive across a
 * refresh, even if the background scan completed while it was open; the
 * key dies with the tab, so a fresh visit later sees the normal app.
 */
const STEP_KEY = "setup.step";
const resumedStep = (): 1 | 2 | 3 | 4 | null => {
  const n = Number(sessionStorage.getItem(STEP_KEY));
  return n >= 1 && n <= 4 ? (n as 1 | 2 | 3 | 4) : null;
};

/** Move pages, leaving a trail this tab's refresh can follow. */
const goto = (step: 1 | 2 | 3 | 4): void => {
  state.step = step;
  sessionStorage.setItem(STEP_KEY, String(step));
};

/**
 * Whether this machine is still owed the wizard.
 *
 * A fresh archive (server-computed `neverScanned`) **or** an unfinished step
 * in this tab (see `resumedStep`) — but never when the signed-in account
 * already has an archive in OneDrive (`archiveExists`): the wizard's premise is
 * then false, and its last page would re-scan a library that is already
 * complete. Gated on write capability — a remote reader has no route to any of
 * this — and absent-on-error: a reader that cannot ask should get the app it
 * already knows, not a wizard nobody can complete.
 */
export async function setupNeeded(): Promise<boolean> {
  try {
    if (!canWrite()) return false;
    const s = await oobeState();
    return !!s && ((s.neverScanned && !s.archiveExists) || resumedStep() !== null);
  } catch {
    return false;
  }
}

/**
 * Runs the wizard. `onDone` lands back in the normal app; there is no
 * skip-back-door — with nothing built yet there is nothing to peek at, and
 * the state it would skip past (agreed folder) is exactly what has to happen.
 */
export function showSetup(opts: { onDone: () => void }): void {
  if (active) return;
  active = true;
  state = fresh();
  state.step = resumedStep() ?? 1;
  document.body.classList.add("setup-active");

  // A resumed step can be step 4, and step 4 is two different runs: the first
  // scan for a fresh archive, the copy of an existing one otherwise. Guessing
  // wrong is not cosmetic — the scan page's button is the one control that
  // would run a full scan over a complete library — so ask which this is.
  void oobeState().then((s) => {
    if (!active || state.step !== 4 || !s?.archiveExists || state.existing) return;
    state.existing = true;
    void startExistingSync();
  });

  const content = document.getElementById("content")!;
  content.replaceChildren(el(`<div class="loading">${ui.setup.loading}</div>`));

  const exit = (next: () => void) => {
    stopPoll();
    state.scan?.stop?.();
    active = false;
    sessionStorage.removeItem(STEP_KEY);
    document.body.classList.remove("setup-active");
    next();
  };

  const render = (): void => {
    content.replaceChildren(renderPage());
    wirePage();
  };

  // --- polling: page 1 watches the server's own sign-in state -------------
  const stopPoll = (): void => {
    if (poll !== null) {
      window.clearInterval(poll);
      poll = null;
    }
  };
  const refreshOobe = async (): Promise<void> => {
    const s = await oobeState();
    if (!s || !active) return;
    // Signing in is also the moment this account's own archive can first be
    // seen: a reinstall, a second PC, a new Windows profile — the local state
    // is fresh, OneDrive is not. The wizard exists because there is no data
    // yet, so this is the moment to fetch it: the last page copies the
    // archive's metadata to this machine and waits for it, rather than either
    // carrying on to a first scan (which would rewrite a complete library) or
    // dropping the reader into an app with nothing local to paint.
    if (s.signedIn && s.archiveExists) {
      state.existing = true;
      goto(4);
      stopPoll();
      void startExistingSync();
      return;
    }
    const before = `${state.signedIn}${state.deviceCode?.code ?? ""}`;
    state.signedIn = s.signedIn;
    state.deviceCode = s.deviceCode;
    if (s.photosFolder !== state.photosFolder) {
      state.photosFolder = s.photosFolder;
      folderPanel?.setServerPath(s.photosFolder); // set elsewhere: not measured here
    }
    const after = `${state.signedIn}${state.deviceCode?.code ?? ""}`;
    if (before !== after) render();
    if (s.signedIn) stopPoll();
  };
  const startPoll = (): void => {
    if (poll !== null) return;
    poll = window.setInterval(() => void refreshOobe(), 2000);
  };

  // --- page 2: the folder panel — shared with Settings (photoFolder.ts) ---
  let folderPanel: FolderPanel | null = null;
  let paintFooter2: (() => void) | null = null;
  const panelOf = (): FolderPanel => {
    if (!folderPanel) {
      folderPanel = createFolderPanel(state.photosFolder);
      // Anything that can flip the Continue gate repaints the footer alone —
      // the card must not rebuild while the caret is in the panel's input.
      folderPanel.onChange(() => paintFooter2?.());
    }
    return folderPanel;
  };

  // --- page 3 -------------------------------------------------------------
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
      // A key is believed only after the provider believes it: this form used
      // to write any text into `.env` and continue, with the typo surfacing
      // minutes later as a failed job. Local services are checked too — an
      // LM Studio that is not running says so here instead of at scan time.
      if (provider) {
        const verdict = await validateGeneration(provider, state.keyDraft);
        if (!verdict.ok) {
          state.validateFailed = true;
          // The reason alone ("key rejected (401)") read as a raw fragment;
          // say which of the two failures this is first.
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
      goto(4);
      render();
    } catch (err) {
      state.saveError = (err as Error).message;
      render();
    }
  };

  // --- page 4 -------------------------------------------------------------
  const startFirstScan = async (): Promise<void> => {
    state.saveError = null;
    state.scan = { job: null, stop: null, error: null, photos: null, months: null };
    render();

    // Both this button and the 60-second scan timer can want the first scan;
    // one job runs and the other gets "already running" (noted in
    // docs/oobe.md). Attaching to the job that won is the honest recovery:
    // the reader is watching the same scan either way.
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
          else
            void archiveStatus().then((s) => {
              if (!state.scan) return;
              state.scan.photos = s?.totals.photos ?? null;
              state.scan.months = s?.months.length ?? null;
              render();
            });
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

  // --- page 4, the other run: an archive that already exists ---------------
  /**
   * Copies an archive that already exists in OneDrive onto this machine.
   *
   * The wizard is here at all because the account turned out to have a library
   * — the local state is fresh, the cloud is not — so the work is a metadata
   * sync, not a scan: a scan re-lists every month folder and rewrites
   * `index.json` over a complete archive, on a design that assumes one writer.
   * The page waits for the sync because until the mirror lands there is
   * nothing local to paint.
   */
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
          else
            void archiveStatus().then((s) => {
              if (!state.scan) return;
              // Only the months matter here: an existing archive already has
              // its photo count, and 0 is this page's "done, count unknown".
              state.scan.photos = s?.totals.photos ?? 0;
              state.scan.months = s?.months.length ?? null;
              render();
            });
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

  // --- rendering ----------------------------------------------------------
  const renderPage = (): HTMLElement => {
    const page = el<HTMLDivElement>(`<div class="setup-page"></div>`);
    page.append(
      el(`<div class="setup-head"><h1>${ui.setup.title}</h1><span class="setup-count">${state.step} / 4</span></div>`),
    );
    const card = el(`<div class="setup-card"></div>`);
    page.appendChild(card);
    const foot = el(`<div class="setup-foot"></div>`);
    page.appendChild(foot);

    // The way forward appears only when its condition holds: a greyed button
    // with fine print read as "press me and something will explain", which
    // is what it was. The hint span takes its place until then (laid out
    // left, the button right), and when it does show it is the one
    // highlighted control here — `.set-btn.primary`, the settings page's own
    // accent button.
    const primary = (label: string, onClick: () => void, blocked = false): void => {
      if (blocked) return;
      const b = el<HTMLButtonElement>(`<button type="button" class="set-btn primary setup-primary"></button>`);
      b.textContent = label;
      b.addEventListener("click", onClick);
      foot.appendChild(b);
    };
    const secondary = (label: string, onClick: () => void): void => {
      const b = el<HTMLButtonElement>(`<button type="button" class="set-btn setup-secondary"></button>`);
      b.textContent = label;
      b.addEventListener("click", onClick);
      foot.appendChild(b);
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

      card.appendChild(el(`<h2>${ui.setup.signTitle}</h2>`));
      card.appendChild(el(`<p class="set-note">${ui.setup.signNote}</p>`));
      if (state.signedIn) {
        card.appendChild(el(`<p class="setup-ok">✓ ${ui.setup.signedIn}</p>`));
      } else {
        const b = el<HTMLButtonElement>(`<button type="button" class="set-btn"></button>`);
        b.textContent = state.signingIn ? ui.setup.signingIn : ui.setup.signInBtn;
        b.addEventListener("click", () => {
          state.signingIn = true;
          state.saveError = null;
          render();
          void oobeSignIn()
            .then(() => startPoll())
            .catch((err: Error) => {
              // Never a bare swallow: a sign-in that cannot even be requested
              // is the one failure with no other surface (the code only ever
              // appears if the request went through).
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
      }
      if (!state.signedIn) foot.appendChild(el(`<span class="setup-blocked">${ui.setup.needSignIn}</span>`));
      primary(
        ui.setup.continue,
        () => {
          goto(2);
          stopPoll();
          render();
        },
        !state.signedIn,
      );
    } else if (state.step === 2) {
      card.appendChild(el(`<h2>${ui.setup.folderTitle}</h2>`));
      card.appendChild(panelOf().root);
      // The footer keys off the panel's verdict; repaint it alone when the
      // panel reports a change (typing inside must not rebuild the card).
      paintFooter2 = (): void => {
        foot.replaceChildren();
        secondary(ui.setup.back, () => {
          goto(1);
          render();
        });
        const good = panelOf().ok();
        if (!good) foot.appendChild(el(`<span class="setup-blocked">${ui.setup.needFolder}</span>`));
        primary(
          ui.setup.continue,
          () => {
            void (async () => {
              // Green on screen is not agreement: the server re-probes and
              // stamps here — the record that a human agreed to this path.
              // It releases no scan; the first scan runs from page 4.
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
    } else if (state.step === 3) {
      card.appendChild(el(`<h2>${ui.setup.aiTitle}</h2>`));
      // Why this page exists, before any control: what setting a provider
      // buys (search, the timeline's prose and the album text all read the
      // generated captions and summaries) and what keeps working without it.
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
        // Hold the pick across the re-render the key row needs: the option
        // mark used to point only at the saved provider, so the select
        // snapped back the moment you chose another one.
        state.providerDraft = select.value;
        state.keyDraft = "";
        state.validateFailed = false;
        render();
      });
      row.appendChild(select);
      const picked = (state.config?.providers ?? []).find((p) => p.id === select.value);
      // Local services normally need no key, except ones whose own API
      // requires it (Unsloth Desktop), so they still show the key field.
      const needsKey = picked?.scope !== "local" || picked?.requiresKey === true;
      // "Missing" counts a typed key too, and it is a **function**: the
      // footer repaints per keystroke, and a render-time const would hand it
      // the value from before the first character (which is exactly how the
      // reviewer's garbage key still changed nothing on screen).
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
          // The state line follows the box as it fills — in place, so the
          // caret survives (the folder field works the same way).
          document.getElementById("setup-keystate")?.replaceChildren(keyStateNode());
          paintFooter3();
        });
        row.appendChild(key);
      }
      card.appendChild(row);
      // Whether the choice already works — the one thing an empty box cannot
      // tell you (the saved key lives in .env and is never shown).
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
      // The footer depends on what is in the key box, and typing must not
      // re-render the card — that is where the caret lives. So the footer
      // paints itself and the input calls it: the same in-place rule the
      // folder field's status line follows. (Until it did, Continue's
      // visibility never recalculated and a typed key changed nothing
      // on screen.)
      const paintFooter3 = (): void => {
        foot.replaceChildren();
        secondary(ui.setup.back, () => {
          goto(2);
          render();
        });
        // Skip appears when Continue cannot succeed as-is: nothing has been
        // supplied (its hint says so) or the last attempt was rejected (the
        // red line says why). It is the way out of either — and only then.
        if (keyMissingNow() || state.validateFailed) {
          secondary(ui.setup.skip, () => {
            state.keyDraft = "";
            state.providerDraft = state.config?.provider ?? "";
            state.validateFailed = false;
            goto(4);
            render();
          });
        }
        if (keyMissingNow()) foot.appendChild(el(`<span class="setup-blocked">${ui.setup.needKey}</span>`));
        primary(
          ui.setup.continue,
          () => void saveGeneration(),
          !state.config || keyMissingNow(),
        );
      };
      paintFooter3();
    } else {
      // Page 4 — the last page, and one of two runs. A fresh archive starts its
      // first scan here; an account that already has one copies that archive's
      // metadata to this machine and waits, because until it lands there is
      // nothing local to paint and the alternative — a first scan — would
      // rewrite a complete library. Both own the screen; the words differ.
      const existing = state.existing;
      const scan = state.scan;
      card.appendChild(el(`<h2>${existing ? ui.setup.existingTitle : ui.setup.scanTitle}</h2>`));
      if (!scan) {
        card.appendChild(el(`<p class="set-note">${existing ? ui.setup.existingSyncing : ui.setup.scanNote}</p>`));
        if (!existing) primary(ui.setup.startScan, () => void startFirstScan());
      } else if (scan.error) {
        card.appendChild(el(`<p class="set-note tone-warn">${scan.error}</p>`));
        primary(ui.setup.retry, () => void (existing ? startExistingSync() : startFirstScan()));
      } else if (scan.photos !== null) {
        const done = existing
          ? ui.setup.existingDone(scan.months)
          : ui.setup.scanDone(scan.photos, scan.months ?? 0);
        card.appendChild(el(`<p class="setup-done">${done}</p>`));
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
              if (!name.value.trim()) name.value = selected.replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean).at(-1) ?? "";
            });
          });
          pathRow.appendChild(choose);
        }
        const add = el<HTMLButtonElement>(`<button type="button" class="set-btn primary"></button>`);
        add.textContent = ui.settings.localSourceAdd;
        add.addEventListener("click", () => {
          const directoryPath = path.value.trim();
          const label =
            name.value.trim() || directoryPath.replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean).at(-1) || "";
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
          if (!name.value.trim()) name.value = path.value.replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean).at(-1) ?? "";
        });
        card.appendChild(localSection);
        primary(ui.setup.openArchive, () => exit(opts.onDone));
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
      // Back is for undoing a choice, not for abandoning a run: once the scan
      // is going, the page belongs to it — stepping back would reopen the
      // folder decision while photos are being written into months. A failure
      // is the one case where the folder is worth a second look.
      // No way back from the copy: pages 2 and 3 were never part of this path,
      // and stepping into them would reopen a folder decision that has nothing
      // to do with an archive that already exists.
      if (!existing && (!scan || scan.error)) {
        secondary(ui.setup.back, () => {
          goto(3);
          render();
        });
      }
    }
    return page;
  };

  const wirePage = (): void => {
    if (state.step === 3 && !state.config) void loadConfig();
  };

  // Boot: one state read paints pages 1–2 correctly (folder value included).
  void refreshOobe().then(() => {
    if (active) render();
  });
}
