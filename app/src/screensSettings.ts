/**
 * The Privacy settings that answer the two screenshot-description questions:
 * can this device open existing descriptions, and can this computer write new
 * ones?
 *
 * Reading is a state of this device; writing is a capability of the computer
 * running the server. They share one passphrase, so the reading card links to
 * the writing card's single change form instead of opening a second one.
 */
import type { ConfigStatus } from "@travel-archive/shared";
import { ui } from "./i18n";
import { el } from "./photoUi";
import {
  getConfig,
  screensStatus,
  setScreensPassphrase,
  type ScreensSetResult,
  type ScreensStatus,
} from "./backend";
import { providerChoice } from "./providerChoice";
import { button, labelledInput, listCard, row, section, setRowValue } from "./settingsUi";
import {
  forgetScreenCaptions,
  lockScreenCaptions,
  onScreenCaptions,
  screenCaptionsCount,
  screenCaptionsOutdatedKey,
  screenCaptionsState,
  screenErrorText,
  unlockScreenCaptions,
} from "./screenCaptions";
import { recallScreenKey, screenKeyCanPersist } from "./screenKey";
import { isPhoneSurface } from "./mobile/screenKeyStore";
import {
  deriveReadingPresentation,
  deriveScreensWriteState,
  localServiceSelectedFromConfig,
  type PassphraseRowValue,
  type ScreensWriteState,
  type WriteReadiness,
} from "./privacyState";

/**
 * Shared `screensStatus()` answer for the two screenshot cards, so the reading
 * card's change link and the writing card's single Change passphrase button
 * always agree about this computer's key store.
 */
export interface ScreensServerHub {
  refresh(): Promise<ScreensStatus | null>;
  subscribe(listener: () => void): () => void;
  server(): ScreensStatus | null;
  loaded(): boolean;
  canChange(): boolean;
  activateChange: (() => void) | null;
}

export function createScreensServerHub(): ScreensServerHub {
  let server: ScreensStatus | null = null;
  let loaded = false;
  let inflight: Promise<ScreensStatus | null> | null = null;
  const listeners = new Set<() => void>();
  const notify = (): void => {
    for (const listener of [...listeners]) listener();
  };
  const hub: ScreensServerHub = {
    activateChange: null,
    server: () => server,
    loaded: () => loaded,
    canChange: () => !!server && server.hasKey && server.canStore,
    subscribe(listener) {
      listeners.add(listener);
      listener();
      return () => {
        listeners.delete(listener);
      };
    },
    refresh() {
      if (inflight) return inflight;
      inflight = screensStatus()
        .then((next) => {
          server = next;
          loaded = true;
          notify();
          return next;
        })
        .catch(() => {
          server = null;
          loaded = true;
          notify();
          return null;
        })
        .finally(() => {
          inflight = null;
        });
      return inflight;
    },
  };
  return hub;
}

function readinessText(value: WriteReadiness): string {
  switch (value) {
    case "ready":
      return ui.privacy.describing.readiness.ready;
    case "noLocalService":
      return ui.privacy.describing.readiness.noLocalService;
    case "setPassphrase":
      return ui.privacy.describing.readiness.setPassphrase;
    case "deviceOnly":
      return ui.privacy.describing.readiness.deviceOnly;
    case "cannotStore":
      return ui.privacy.describing.readiness.cannotStore;
    case "unavailable":
      return ui.privacy.describing.readiness.unavailable;
    case "loading":
    default:
      return ui.privacy.describing.readiness.loading;
  }
}

function passphraseValueText(value: PassphraseRowValue): string {
  switch (value) {
    case "saved":
      return ui.privacy.describing.passphraseValue.saved;
    case "deviceOnly":
      return ui.privacy.describing.passphraseValue.deviceOnly;
    case "notSet":
      return ui.privacy.describing.passphraseValue.notSet;
    case "notAvailable":
      return ui.privacy.describing.passphraseValue.notAvailable;
    case "unavailable":
      return ui.privacy.describing.passphraseValue.unavailable;
    case "loading":
    default:
      return ui.privacy.describing.passphraseValue.loading;
  }
}

/** Section 1: can this device open existing descriptions? */
export function screenshotDescriptionsSection(hub: ScreensServerHub): HTMLElement {
  const s = section(ui.settings.screens);
  const body = s.querySelector(".set-body")!;

  const statusRow = row(ui.privacy.screens.onDevice, ui.privacy.screens.loading);
  const detailRow = el<HTMLDivElement>(`<div class="set-row set-reading-detail"><span></span></div>`);
  const detailText = detailRow.querySelector("span")!;
  const detailActions = el<HTMLDivElement>(`<div class="set-actions set-reading-actions"></div>`);
  detailRow.appendChild(detailActions);

  const unlock = button(ui.privacy.screens.unlock, () => openUnlock(), "primary");
  const enter = button(ui.privacy.screens.enterNewPassphrase, () => openRecovery(), "primary");
  const forget = button(ui.privacy.screens.forgetOnDevice, () => openForget());
  detailActions.append(unlock, enter, forget);

  const changeRow = el<HTMLDivElement>(
    `<div class="set-row set-reading-change" hidden><button type="button" class="set-link"></button></div>`,
  );
  const changeLink = changeRow.querySelector<HTMLButtonElement>("button")!;
  changeLink.textContent = ui.privacy.screens.changeLink;
  changeLink.addEventListener("click", () => {
    // A pointer to the one writing-card form, never a request of its own.
    hub.activateChange?.();
  });

  // The normal Unlock box: a checkbox is offered only where a store can keep
  // the passphrase, and recovery never asks again because it replaces a copy
  // that is already there.
  const unlockBox = el<HTMLDivElement>(`<div class="set-box" hidden></div>`);
  const unlockForm = el<HTMLDivElement>(`<div class="set-box-form"></div>`);
  const unlockField = labelledInput(
    ui.privacy.screens.passphraseLabel,
    `<input type="password" name="unlock-passphrase" autocomplete="current-password" spellcheck="false" />`,
  );
  const unlockPass = unlockField.querySelector<HTMLInputElement>("input")!;
  const rememberRow = el<HTMLLabelElement>(`<label class="set-remember" hidden></label>`);
  const remember = el<HTMLInputElement>(`<input type="checkbox" name="remember" />`);
  const rememberLabel = isPhoneSurface ? ui.generate.screensRememberPhone : ui.generate.screensRemember;
  rememberRow.append(remember, document.createTextNode(` ${rememberLabel}`));
  const unlockActions = el<HTMLDivElement>(`<div class="set-actions"></div>`);
  const unlockCancel = button(ui.common.cancel, () => closeUnlock(true));
  const unlockSave = button(ui.privacy.screens.unlock, () => void saveUnlock(), "primary");
  unlockActions.append(unlockCancel, unlockSave);
  unlockForm.append(unlockField, rememberRow, unlockActions);
  const unlockResult = el<HTMLParagraphElement>(`<p class="set-progress" hidden></p>`);
  unlockBox.append(unlockForm, unlockResult);

  // Outdated saved-key recovery: one empty password field, existing unlock
  // validation and persistence order, no remembered checkbox.
  const recoveryBox = el<HTMLDivElement>(`<div class="set-box" hidden></div>`);
  const recoveryForm = el<HTMLDivElement>(`<div class="set-box-form"></div>`);
  const recoveryField = labelledInput(
    ui.privacy.screens.enterNewPassphrase,
    `<input type="password" name="new-passphrase" autocomplete="current-password" spellcheck="false" />`,
  );
  const recoveryPass = recoveryField.querySelector<HTMLInputElement>("input")!;
  const recoveryHelp = el<HTMLParagraphElement>(`<p class="set-note"></p>`);
  recoveryHelp.textContent = ui.privacy.screens.changedFormHelp;
  const recoveryActions = el<HTMLDivElement>(`<div class="set-actions"></div>`);
  const recoveryCancel = button(ui.common.cancel, () => closeRecovery(true));
  const recoverySave = button(ui.privacy.screens.unlock, () => void saveRecovery(), "primary");
  recoveryActions.append(recoveryCancel, recoverySave);
  recoveryForm.append(recoveryField, recoveryHelp, recoveryActions);
  const recoveryResult = el<HTMLParagraphElement>(`<p class="set-progress" hidden></p>`);
  recoveryBox.append(recoveryForm, recoveryResult);

  const forgetBox = el<HTMLDivElement>(`<div class="set-box" hidden></div>`);
  const forgetNote = el<HTMLParagraphElement>(`<p class="set-note"></p>`);
  forgetNote.textContent = ui.privacy.screens.forgetConfirm;
  const forgetActions = el<HTMLDivElement>(`<div class="set-actions"></div>`);
  const forgetCancel = button(ui.common.cancel, () => closeForget(true));
  const forgetYes = button(ui.privacy.screens.forgetOnDevice, () => void doForget(), "danger");
  forgetActions.append(forgetCancel, forgetYes);
  forgetBox.append(forgetNote, forgetActions);

  const footerNote = el<HTMLParagraphElement>(`<p class="set-note"></p>`);
  const cardNode = listCard(statusRow, detailRow, changeRow, unlockBox, recoveryBox, forgetBox, footerNote);
  body.appendChild(cardNode);

  const paint = (): void => {
    const presentation = deriveReadingPresentation({
      state: screenCaptionsState(),
      count: screenCaptionsCount(),
      outdatedKey: screenCaptionsOutdatedKey(),
    });
    statusRow.classList.remove("tone-warn");
    let status = "";
    let detail = "";
    let canUnlock = false;
    let canForget = false;
    let canEnter = false;
    switch (presentation.kind) {
      case "loading":
        status = ui.privacy.screens.loading;
        break;
      case "locked":
        status = ui.privacy.screens.locked;
        detail = ui.privacy.screens.count(0);
        canUnlock = true;
        break;
      case "unlocked":
        status = ui.privacy.screens.unlocked;
        detail = ui.privacy.screens.count(presentation.count);
        canForget = true;
        break;
      case "outdated":
        status = ui.privacy.screens.passphraseChanged;
        detail = ui.privacy.screens.changedExplanation;
        canForget = true;
        canEnter = true;
        break;
      case "unavailable":
        status = ui.privacy.screens.unavailable;
        detail = ui.generate.screensNoCrypto;
        break;
      case "error":
        status = screenErrorText({
          error: presentation.error.message,
          code: presentation.error.code,
          params: presentation.error.params,
        });
        canUnlock = true;
        statusRow.classList.add("tone-warn");
        break;
    }
    setRowValue(statusRow, status);
    detailText.textContent = detail;
    detailRow.hidden = !detail && !canUnlock && !canForget && !canEnter;
    unlock.hidden = !canUnlock || !unlockBox.hidden;
    enter.hidden = !canEnter || !recoveryBox.hidden;
    forget.hidden = !canForget || !forgetBox.hidden;
    changeRow.hidden = !(hub.loaded() && hub.canChange());
    if (presentation.kind === "outdated") {
      footerNote.textContent =
        hub.loaded() && !hub.canChange()
          ? isPhoneSurface
            ? ui.privacy.screens.readOnlyPhone
            : ui.privacy.screens.readOnlyOther
          : ui.privacy.screens.changedCardHelp;
    } else {
      footerNote.textContent = ui.privacy.screens.readNote;
    }
  };

  const resetUnlock = (): void => {
    unlockBox.hidden = true;
    unlockPass.value = "";
    unlockResult.textContent = "";
    unlockResult.hidden = true;
    unlockResult.classList.remove("tone-warn");
    unlockSave.disabled = false;
    rememberRow.hidden = true;
    remember.checked = false;
  };

  const closeUnlock = (returnFocus: boolean): void => {
    resetUnlock();
    paint();
    if (returnFocus) {
      if (!unlock.hidden) unlock.focus();
      else if (!enter.hidden) enter.focus();
    }
  };

  function openUnlock(): void {
    resetRecovery();
    hideForget();
    unlockBox.hidden = false;
    unlockPass.value = "";
    unlockResult.textContent = "";
    unlockResult.hidden = true;
    unlockResult.classList.remove("tone-warn");
    unlockSave.disabled = false;
    rememberRow.hidden = true;
    remember.checked = false;
    paint();
    void screenKeyCanPersist().then((can) => {
      if (unlockBox.hidden) return;
      rememberRow.hidden = !can;
      remember.checked = false;
    });
    unlockPass.focus();
  }

  async function saveUnlock(): Promise<void> {
    const passphrase = unlockPass.value;
    if (!passphrase) return;
    unlockSave.disabled = true;
    unlockResult.hidden = false;
    unlockResult.classList.remove("tone-warn");
    unlockResult.textContent = ui.privacy.screens.opening;
    try {
      const result = await unlockScreenCaptions(passphrase, remember.checked);
      if (result.status === "ready") {
        closeUnlock(false);
        if (!forget.hidden) forget.focus();
        return;
      }
      if (result.status === "failed") {
        unlockResult.textContent = screenErrorText({
          error: result.error.message,
          code: result.error.code,
          params: result.error.params,
        });
        unlockResult.classList.add("tone-warn");
      } else if (result.status === "unavailable") {
        unlockResult.textContent = ui.privacy.screens.unavailable;
        unlockResult.classList.add("tone-warn");
      }
    } catch (err) {
      unlockResult.textContent = (err as Error).message;
      unlockResult.classList.add("tone-warn");
    } finally {
      unlockSave.disabled = false;
    }
  }

  const resetRecovery = (): void => {
    recoveryBox.hidden = true;
    recoveryPass.value = "";
    recoveryResult.textContent = "";
    recoveryResult.hidden = true;
    recoveryResult.classList.remove("tone-warn");
    recoverySave.disabled = false;
  };

  const closeRecovery = (returnFocus: boolean): void => {
    resetRecovery();
    paint();
    if (returnFocus) {
      if (!enter.hidden) enter.focus();
      else if (!unlock.hidden) unlock.focus();
    }
  };

  function openRecovery(): void {
    resetUnlock();
    hideForget();
    recoveryBox.hidden = false;
    recoveryPass.value = "";
    recoveryResult.textContent = "";
    recoveryResult.hidden = true;
    recoveryResult.classList.remove("tone-warn");
    recoverySave.disabled = false;
    paint();
    recoveryPass.focus();
  }

  async function saveRecovery(): Promise<void> {
    const passphrase = recoveryPass.value;
    if (!passphrase) return;
    recoverySave.disabled = true;
    recoveryResult.hidden = false;
    recoveryResult.classList.remove("tone-warn");
    recoveryResult.textContent = ui.privacy.screens.opening;
    try {
      const persist = await screenKeyCanPersist();
      const result = await unlockScreenCaptions(passphrase, persist);
      if (result.status === "ready") {
        closeRecovery(false);
        if (!forget.hidden) forget.focus();
        return;
      }
      if (result.status === "failed") {
        recoveryResult.textContent = screenErrorText({
          error: result.error.message,
          code: result.error.code,
          params: result.error.params,
        });
        recoveryResult.classList.add("tone-warn");
      } else if (result.status === "unavailable") {
        recoveryResult.textContent = ui.privacy.screens.unavailable;
        recoveryResult.classList.add("tone-warn");
      }
    } catch (err) {
      recoveryResult.textContent = (err as Error).message;
      recoveryResult.classList.add("tone-warn");
    } finally {
      recoverySave.disabled = false;
    }
  }

  const hideForget = (): void => {
    forgetBox.hidden = true;
    forgetYes.disabled = false;
  };

  const closeForget = (returnFocus: boolean): void => {
    hideForget();
    paint();
    if (returnFocus) {
      if (!forget.hidden) forget.focus();
      else if (!enter.hidden) enter.focus();
      else if (!unlock.hidden) unlock.focus();
    }
  };

  function openForget(): void {
    resetUnlock();
    resetRecovery();
    forgetBox.hidden = false;
    forgetYes.disabled = false;
    paint();
    forgetCancel.focus();
  }

  async function doForget(): Promise<void> {
    forgetYes.disabled = true;
    try {
      await lockScreenCaptions();
    } finally {
      forgetYes.disabled = false;
    }
    hideForget();
    resetUnlock();
    resetRecovery();
    paint();
    if (!unlock.hidden) unlock.focus();
  }

  unlock.addEventListener("click", openUnlock);
  enter.addEventListener("click", openRecovery);
  forget.addEventListener("click", openForget);
  unlockCancel.addEventListener("click", () => closeUnlock(true));
  unlockSave.addEventListener("click", () => void saveUnlock());
  unlockPass.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      if (!unlockSave.disabled) void saveUnlock();
    }
  });
  unlockBox.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    closeUnlock(true);
  });

  recoveryCancel.addEventListener("click", () => closeRecovery(true));
  recoverySave.addEventListener("click", () => void saveRecovery());
  recoveryPass.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      if (!recoverySave.disabled) void saveRecovery();
    }
  });
  recoveryBox.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    closeRecovery(true);
  });

  forgetCancel.addEventListener("click", () => closeForget(true));
  forgetBox.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    closeForget(true);
  });

  onScreenCaptions(() => paint());
  hub.subscribe(() => paint());
  paint();
  void hub.refresh();
  return s;
}

/** Section 2: can this computer write new descriptions, and with which service? */
export function describingScreensSection(hub: ScreensServerHub): HTMLElement {
  const s = section(ui.privacy.describing.title);
  const body = s.querySelector(".set-body")!;

  const readinessRow = row(ui.privacy.describing.thisComputer, ui.privacy.describing.readiness.loading);
  const keyRow = row(ui.privacy.describing.passphraseRow, ui.privacy.describing.passphraseValue.loading);
  keyRow.classList.add("set-row-action");
  const setKey = button(ui.privacy.describing.setPassphrase, () => {
    const server = hub.server();
    if (!server) return;
    const state = currentWriteState();
    if (state.action === "adopt") {
      void adoptFromDevice();
      return;
    }
    if (state.action === "none") return;
    if (!keyBox.hidden) {
      pass.focus();
      return;
    }
    openKeyBox(state.action === "change");
  });
  keyRow.appendChild(setKey);

  const keyBox = el<HTMLDivElement>(`<div class="set-box" hidden></div>`);
  const keyTitle = el<HTMLParagraphElement>(`<p class="set-box-title"></p>`);
  const keyForm = el<HTMLDivElement>(`<div class="set-box-form"></div>`);
  const newField = labelledInput(
    ui.privacy.describing.newPassphrase,
    `<input type="password" name="passphrase" autocomplete="new-password" spellcheck="false" />`,
  );
  const pass = newField.querySelector<HTMLInputElement>("input")!;
  const repeatField = labelledInput(
    ui.privacy.describing.repeatPassphrase,
    `<input type="password" name="passphrase2" autocomplete="new-password" spellcheck="false" />`,
  );
  const pass2 = repeatField.querySelector<HTMLInputElement>("input")!;
  const keyWarning = el<HTMLParagraphElement>(`<p class="set-note"></p>`);
  const mismatch = el<HTMLParagraphElement>(`<p class="set-note tone-warn" hidden></p>`);
  mismatch.textContent = ui.generate.screensPassMismatch;
  const keyActions = el<HTMLDivElement>(`<div class="set-actions"></div>`);
  const keyCancel = button(ui.common.cancel, () => closeKeyBox(true));
  const keySave = button(ui.generate.screensPassSave, () => void saveKey(), "primary");
  keyActions.append(keyCancel, keySave);
  keyForm.append(newField, repeatField, keyWarning, mismatch, keyActions);
  const keyResult = el<HTMLParagraphElement>(`<p class="set-progress" hidden></p>`);
  keyBox.append(keyTitle, keyForm, keyResult);

  const cardHelp = el<HTMLParagraphElement>(`<p class="set-note"></p>`);
  cardHelp.textContent = ui.privacy.describing.cardHelp;
  const keyNote = el<HTMLParagraphElement>(`<p class="set-progress" hidden></p>`);

  const choice = providerChoice({
    envVar: "SCREENSHOT_PROVIDER",
    scope: "local",
    value: (config) => config.screenshotProvider,
    note: ui.privacy.describing.serviceNote,
    unknownService: ui.generate.screensServiceUnset,
    onSaved: (next) => {
      if (!next) return;
      config = next;
      configLoaded = true;
      paintWrite();
    },
  });

  body.append(listCard(readinessRow, keyRow, keyBox, cardHelp), keyNote, choice.el);

  let config: ConfigStatus | null = null;
  let configLoaded = false;
  let adopting = false;
  let savingKey = false;

  const currentWriteState = (): ScreensWriteState => {
    const loaded = hub.loaded() && configLoaded;
    const server = loaded ? hub.server() : null;
    return deriveScreensWriteState({
      server,
      loaded,
      localServiceSelected: localServiceSelectedFromConfig(config),
      deviceKeyReady: screenCaptionsState().status === "ready",
    });
  };

  const keyMatch = (): { first: string; ok: boolean } => {
    const first = pass.value.trim();
    const second = pass2.value.trim();
    const both = first.length > 0 && second.length > 0;
    return { first, ok: both && first === second };
  };

  const refreshKeySave = (): void => {
    const { ok } = keyMatch();
    keySave.disabled = savingKey || !ok;
    mismatch.hidden = !pass.value || !pass2.value || ok;
  };

  const doneText = (result: ScreensSetResult): string =>
    result.mode === "rotated"
      ? ui.generate.screensPassDone(result.described, result.fingerprint)
      : result.mode === "adopted"
        ? ui.generate.screensPassDoneAdopted(result.described, result.fingerprint)
        : ui.generate.screensPassDoneSet;

  const paintWrite = (): void => {
    const state = currentWriteState();
    setRowValue(readinessRow, readinessText(state.readiness));
    setRowValue(keyRow, passphraseValueText(state.passphrase));
    setKey.hidden = state.action === "none";
    keyRow.classList.toggle("tone-warn", state.readiness === "unavailable");
    if (state.action === "change") setKey.textContent = ui.privacy.describing.changePassphrase;
    else if (state.action === "adopt") setKey.textContent = ui.privacy.describing.adoptPassphrase;
    else if (state.action === "set") setKey.textContent = ui.privacy.describing.setPassphrase;
    setKey.disabled = adopting;
    if (state.action === "change") {
      hub.activateChange = () => {
        setKey.scrollIntoView?.({ block: "center" });
        setKey.focus();
        setKey.click();
      };
    } else {
      hub.activateChange = null;
    }
  };

  const openKeyBox = (hasKey: boolean): void => {
    keyBox.hidden = false;
    keyTitle.textContent = hasKey ? ui.privacy.describing.changeTitle : ui.privacy.describing.setTitle;
    keyWarning.textContent = hasKey ? ui.privacy.describing.changeWarning : ui.generate.screensPassWarningSet;
    pass.value = "";
    pass2.value = "";
    mismatch.hidden = true;
    keyResult.hidden = true;
    keyResult.textContent = "";
    keyResult.classList.remove("tone-warn");
    keyNote.hidden = true;
    keyNote.textContent = "";
    keyNote.classList.remove("tone-warn");
    refreshKeySave();
    pass.focus();
  };

  const closeKeyBox = (returnFocus: boolean): void => {
    keyBox.hidden = true;
    pass.value = "";
    pass2.value = "";
    mismatch.hidden = true;
    keyResult.hidden = true;
    keyResult.textContent = "";
    keyResult.classList.remove("tone-warn");
    savingKey = false;
    refreshKeySave();
    if (returnFocus && !setKey.hidden) setKey.focus();
  };

  const resetKeyNote = (): void => {
    keyNote.hidden = false;
    keyNote.classList.remove("tone-warn");
  };

  async function adoptFromDevice(): Promise<void> {
    const key = await recallScreenKey();
    if (!key) {
      await hub.refresh();
      return;
    }
    adopting = true;
    setKey.disabled = true;
    resetKeyNote();
    keyNote.textContent = ui.common.saving;
    try {
      const result = await setScreensPassphrase(key);
      if ("error" in result) {
        keyNote.textContent = screenErrorText(result);
        keyNote.classList.add("tone-warn");
        return;
      }
      keyNote.textContent = doneText(result);
      await hub.refresh();
    } catch (err) {
      keyNote.textContent = (err as Error).message;
      keyNote.classList.add("tone-warn");
    } finally {
      adopting = false;
      setKey.disabled = false;
      paintWrite();
    }
  }

  async function saveKey(): Promise<void> {
    const { first, ok } = keyMatch();
    if (!ok || savingKey || keySave.disabled) return;
    savingKey = true;
    keySave.disabled = true;
    keyResult.hidden = false;
    keyResult.classList.remove("tone-warn");
    keyResult.textContent = ui.common.saving;
    try {
      const result = await setScreensPassphrase(first);
      if ("error" in result) {
        keyResult.textContent = screenErrorText(result);
        keyResult.classList.add("tone-warn");
        return;
      }
      closeKeyBox(false);
      resetKeyNote();
      keyNote.textContent = doneText(result);

      // The server accepted and rewrote the file (or adopted it). Reopen it
      // here with the new passphrase so this computer's reading store follows.
      forgetScreenCaptions();
      const opened = await unlockScreenCaptions(first, true);
      if (opened.status === "failed") {
        keyNote.textContent = screenErrorText({
          error: opened.error.message,
          code: opened.error.code,
          params: opened.error.params,
        });
        keyNote.classList.add("tone-warn");
      } else if (opened.status === "unavailable") {
        keyNote.textContent = ui.privacy.screens.unavailable;
        keyNote.classList.add("tone-warn");
      }
      await hub.refresh();
    } catch (err) {
      keyResult.hidden = false;
      keyResult.textContent = (err as Error).message;
      keyResult.classList.add("tone-warn");
      savingKey = false;
      refreshKeySave();
    } finally {
      savingKey = false;
      refreshKeySave();
    }
  }

  for (const field of [pass, pass2]) {
    field.addEventListener("input", refreshKeySave);
    field.addEventListener("keydown", (event) => {
      if (event.key !== "Enter") return;
      event.preventDefault();
      if (!keySave.disabled) void saveKey();
    });
  }
  keyBox.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    if (!savingKey) closeKeyBox(true);
  });

  hub.subscribe(() => paintWrite());
  onScreenCaptions(() => paintWrite());
  paintWrite();
  void hub.refresh();
  void getConfig().then((next) => {
    if (configLoaded && config) return;
    config = next;
    configLoaded = true;
    paintWrite();
  });

  return s;
}
