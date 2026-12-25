import { mountSearch } from "../search";
import { el } from "../photoUi";
import { renderThemeControl } from "../theme";
import { renderContentLanguageControl } from "../contentLang";
import { getActiveAccount } from "../msAuth";
import { cacheStats } from "../thumbCache";
import { keptStats } from "./cache";
import { allMonths, autoCacheEnabled, cacheAllNow, setAutoCacheEnabled } from "./offline";
import { ui } from "../i18n";
import { openDate } from "./day";
import { go } from "./router";
import { openViewer } from "./viewer";
import { cacheButtonState } from "./cacheButton";
import { ICONS, note, pageBar, screen } from "./ui";
import { isNative } from "./native";
import { allowDevicePhotos, deviceLibrarySize, deviceStatus } from "./devicePhotos";
import {
  lockScreenCaptions,
  onScreenCaptions,
  screenCaptionsCount,
  screenCaptionsOutdatedKey,
  screenCaptionsState,
  screenErrorText,
  unlockScreenCaptions,
} from "../screenCaptions";
import { screenKeyCanPersist } from "../screenKey";
import { deriveReadingPresentation } from "../privacyState";

/**
 * Search and Settings — the two screens that are mostly someone else's
 * controls in a phone-shaped frame.
 */

export function renderSearch(): HTMLElement {
  const page = screen("m-search");
  const head = el<HTMLElement>(`<header class="m-large-head"><h1></h1></header>`);
  head.querySelector("h1")!.textContent = ui.mobile.tabs.search;
  page.appendChild(head);
  // Lazy: search.json is 6.5MB, and a reader who opens the tab and leaves
  // should not pay for it. It is fetched when the field is first focused.
  // As on the desktop: a thumbnail opens that photo, with its day's others to
  // swipe through; the day's title opens the day.
  const search = mountSearch({
    lazy: true,
    onOpenDay: (date) => openDate(date),
    onOpenPhoto: (photo, siblings) => openViewer(siblings, Math.max(0, siblings.indexOf(photo))),
    onOpenTrip: (id) => go(`#/trip/${encodeURIComponent(id)}`),
  });
  search.classList.add("m-search-host");
  page.appendChild(search);
  return page;
}

function group(title: string): { section: HTMLElement; body: HTMLElement } {
  const section = el<HTMLElement>(`<section class="m-section"><h2 class="m-section-title"></h2><div class="m-group m-settings-group"></div></section>`);
  section.querySelector("h2")!.textContent = title;
  return { section, body: section.querySelector<HTMLElement>(".m-group")! };
}

function row(label: string, control: HTMLElement | string): HTMLElement {
  const item = el<HTMLElement>(`<div class="m-setting"><span class="m-setting-label"></span></div>`);
  item.querySelector("span")!.textContent = label;
  if (typeof control === "string") item.appendChild(Object.assign(document.createElement("span"), { className: "m-setting-value", textContent: control }));
  else item.appendChild(control);
  return item;
}

/**
 * Photographs from this phone rather than from OneDrive (devicePhotos.ts).
 *
 * Off until asked for, and asked for from here: Android's permission dialog
 * says nothing about why an archive reader wants the camera folder, so the
 * sentence above the button has to.
 */
function devicePhotosRow(): HTMLElement {
  const section = el<HTMLElement>(`<div class="m-device-photos"></div>`);
  const draw = (granted: boolean) => {
    section.replaceChildren();
    if (granted) {
      const held = deviceLibrarySize();
      section.appendChild(row(ui.mobile.devicePhotos, held === null ? ui.mobile.devicePhotosOn : ui.mobile.devicePhotosCount(held)));
    } else {
      const allow = el<HTMLButtonElement>(`<button type="button" class="m-primary m-device-allow"></button>`);
      allow.textContent = ui.mobile.devicePhotosAllow;
      allow.addEventListener("click", async () => {
        allow.disabled = true;
        const on = await allowDevicePhotos();
        allow.disabled = false;
        if (on) draw(true);
        else section.appendChild(note(ui.mobile.devicePhotosRefused));
      });
      section.appendChild(row(ui.mobile.devicePhotos, ui.mobile.devicePhotosOff));
      section.appendChild(allow);
    }
    section.appendChild(note(ui.mobile.devicePhotosWhy));
  };
  void deviceStatus().then(({ granted }) => draw(granted));
  return section;
}

/**
 * The encrypted screenshot descriptions.
 *
 * The phone reads them from OneDrive and opens them **here**, in the app — the
 * same code the desktop uses (`app/src/screenCaptions.ts`), so the plaintext
 * never crosses the network and the two surfaces cannot drift apart. Where the
 * phone has its Keystore bridge, the passphrase can be kept there (opt in) and
 * survives a force-stop; otherwise it is asked for and kept for this session.
 */
function screenCaptionsGroup(): HTMLElement {
  const section = group(ui.mobile.screens);
  const badge = el<HTMLSpanElement>(`<span class="m-setting-badge is-locked"></span>`);
  const state = row(ui.generate.screensOnDevice, badge);
  section.body.appendChild(state);
  const countLine = Object.assign(document.createElement("p"), { className: "m-note m-screen-count" });
  countLine.hidden = true;
  section.body.appendChild(countLine);
  section.body.appendChild(Object.assign(document.createElement("p"), { className: "m-note", textContent: ui.mobile.screensWhy }));

  const actions = el<HTMLDivElement>(`<div class="m-unlock-actions"></div>`);
  const unlock = el<HTMLButtonElement>(`<button type="button" class="m-primary"></button>`);
  unlock.textContent = ui.generate.screensUnlock;
  const forget = el<HTMLButtonElement>(`<button type="button" class="m-secondary"></button>`);
  forget.textContent = ui.generate.screensForget;
  forget.hidden = true;
  actions.append(unlock, forget);
  section.body.appendChild(actions);

  const box = el<HTMLDivElement>(`<div class="m-unlock"></div>`);
  box.hidden = true;
  // A password field, so the reader's own password manager may keep it if they
  // want to — the archive's passphrase is theirs to place. The manager files it
  // under the page's origin, which on the phone is the app's own (see
  // docs/environment.md); what is *not* wanted here is a manager offering to
  // save the cloud API key under the same name.
  const input = el<HTMLInputElement>(`<input type="password" autocomplete="current-password" spellcheck="false" />`);
  input.placeholder = ui.generate.screensPassEnter;
  const rememberRow = el<HTMLLabelElement>(`<label class="m-remember set-check set-toggle" hidden></label>`);
  const remember = el<HTMLInputElement>(`<input type="checkbox" />`);
  rememberRow.append(remember, document.createTextNode(` ${ui.generate.screensRememberPhone}`));
  const go = el<HTMLButtonElement>(`<button type="button" class="m-primary"></button>`);
  go.textContent = ui.generate.screensUnlock;
  const cancel = el<HTMLButtonElement>(`<button type="button" class="m-secondary"></button>`);
  cancel.textContent = ui.common.cancel;
  const result = Object.assign(document.createElement("p"), { className: "m-note" });
  const recoveryHelp = Object.assign(document.createElement("p"), {
    className: "m-note m-screen-recovery-help",
    textContent: ui.privacy.screens.changedFormHelp,
  });
  recoveryHelp.hidden = true;
  const formActions = el<HTMLDivElement>(`<div class="m-unlock-actions"></div>`);
  formActions.append(cancel, go);
  box.append(input, rememberRow, recoveryHelp, result, formActions);
  section.body.appendChild(box);

  const forgetBox = el<HTMLDivElement>(`<div class="m-unlock"></div>`);
  forgetBox.hidden = true;
  const forgetNote = Object.assign(document.createElement("p"), { className: "m-note", textContent: ui.privacy.screens.forgetConfirm });
  const forgetActions = el<HTMLDivElement>(`<div class="m-unlock-actions"></div>`);
  const forgetCancel = el<HTMLButtonElement>(`<button type="button" class="m-secondary"></button>`);
  forgetCancel.textContent = ui.common.cancel;
  const forgetYes = el<HTMLButtonElement>(`<button type="button" class="m-danger"></button>`);
  forgetYes.textContent = ui.privacy.screens.forgetOnDevice;
  forgetActions.append(forgetCancel, forgetYes);
  forgetBox.append(forgetNote, forgetActions);
  section.body.appendChild(forgetBox);

  // A read-only phone cannot rotate the archive passphrase. Its outdated card
  // offers recovery and Forget only, and says where changing happens.
  const readOnlyNote = Object.assign(document.createElement("p"), {
    className: "m-note m-screen-readonly",
    textContent: ui.privacy.screens.readOnlyPhone,
  });
  readOnlyNote.hidden = true;
  section.body.appendChild(readOnlyNote);

  const value = badge;
  /** The form is open; its own button is the only one, so the row's is hidden. */
  let asking = false;
  /** The open form is outdated-key recovery rather than normal Unlock. */
  let recovering = false;
  /** The inline Forget confirmation is open. */
  let confirming = false;
  const paint = (): void => {
    const presentation = deriveReadingPresentation({
      state: screenCaptionsState(),
      count: screenCaptionsCount(),
      outdatedKey: screenCaptionsOutdatedKey(),
    });
    value.className = "m-setting-badge";
    countLine.hidden = true;
    readOnlyNote.hidden = true;
    recoveryHelp.hidden = !recovering;
    if (presentation.kind === "unlocked") {
      value.textContent = ui.generate.screensUnlockedBadge;
      value.classList.add("is-unlocked");
      countLine.textContent = ui.generate.screensOnDeviceCount(presentation.count);
      countLine.hidden = false;
    } else if (presentation.kind === "unavailable") {
      value.textContent = ui.privacy.screens.unavailable;
      value.className = "m-setting-value";
    } else if (presentation.kind === "outdated") {
      value.textContent = ui.privacy.screens.passphraseChanged;
      value.classList.add("is-locked");
      countLine.textContent = ui.privacy.screens.changedExplanation;
      countLine.hidden = false;
      readOnlyNote.hidden = false;
    } else if (presentation.kind === "error") {
      value.textContent = screenErrorText({
        error: presentation.error.message,
        code: presentation.error.code,
        params: presentation.error.params,
      });
      value.className = "m-setting-value";
    } else if (presentation.kind === "loading") {
      value.textContent = ui.privacy.screens.loading;
      value.classList.add("is-locked");
    } else {
      value.textContent = ui.generate.screensLockedBadge;
      value.classList.add("is-locked");
    }
    const ready = presentation.kind === "unlocked";
    const outdated = presentation.kind === "outdated";
    unlock.textContent = outdated ? ui.privacy.screens.enterNewPassphrase : ui.generate.screensUnlock;
    unlock.hidden = asking || ready || presentation.kind === "unavailable";
    forget.textContent = ui.privacy.screens.forgetOnDevice;
    forget.hidden = !(ready || outdated) || confirming;
    actions.hidden = unlock.hidden && forget.hidden;
    forgetBox.hidden = !confirming;
  };
  onScreenCaptions(paint);
  paint();

  unlock.addEventListener("click", () => {
    const outdated = deriveReadingPresentation({
      state: screenCaptionsState(),
      count: screenCaptionsCount(),
      outdatedKey: screenCaptionsOutdatedKey(),
    }).kind === "outdated";
    asking = true;
    recovering = outdated;
    box.hidden = false;
    result.textContent = "";
    result.classList.remove("tone-warn");
    input.value = "";
    input.placeholder = outdated ? ui.privacy.screens.enterNewPassphrase : ui.generate.screensPassEnter;
    // The checkbox is a promise only a surface with a key store can keep.
    // Remember starts off every time and only turns on when the reader ticks it.
    remember.checked = false;
    rememberRow.hidden = true;
    recoveryHelp.hidden = !outdated;
    void screenKeyCanPersist().then((can) => {
      rememberRow.hidden = outdated || !can;
      remember.checked = false;
    });
    paint();
    input.focus();
  });
  const closeBox = (): void => {
    asking = false;
    recovering = false;
    box.hidden = true;
    input.value = "";
    remember.checked = false;
    rememberRow.hidden = true;
    recoveryHelp.hidden = true;
    result.textContent = "";
    result.classList.remove("tone-warn");
    paint();
  };
  cancel.addEventListener("click", closeBox);
  const tryUnlock = async (): Promise<void> => {
    if (!input.value) return;
    go.disabled = true;
    result.classList.remove("tone-warn");
    result.textContent = ui.generate.screensOpening;
    const persist = recovering ? await screenKeyCanPersist() : !rememberRow.hidden && remember.checked;
    const opened = await unlockScreenCaptions(input.value, persist);
    go.disabled = false;
    if (opened.status === "ready") {
      closeBox();
      return;
    }
    if (opened.status === "failed") {
      result.textContent = screenErrorText({
        error: opened.error.message,
        code: opened.error.code,
        params: opened.error.params,
      });
      result.classList.add("tone-warn");
    }
  };
  go.addEventListener("click", () => void tryUnlock());
  input.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    void tryUnlock();
  });

  forget.addEventListener("click", () => {
    if (asking) closeBox();
    confirming = true;
    paint();
    forgetCancel.focus();
  });
  forgetCancel.addEventListener("click", () => {
    confirming = false;
    paint();
  });
  forgetYes.addEventListener("click", () => {
    forgetYes.disabled = true;
    void lockScreenCaptions().finally(() => {
      forgetYes.disabled = false;
      confirming = false;
      closeBox();
      paint();
    });
  });
  return section.section;
}

export function renderSettings(): HTMLElement {
  const page = screen("m-settings");
  page.appendChild(pageBar(ui.nav.settings, "", { alwaysTitled: true }));

  const look = group(ui.theme.label);
  look.body.appendChild(renderThemeControl());
  page.appendChild(look.section);

  const language = group(ui.language.label);
  language.body.appendChild(renderContentLanguageControl(ui.language.label));
  page.appendChild(language.section);

  const account = group(ui.mobile.account);
  const who = row(ui.mobile.microsoftAccount, ui.settings.notSignedIn);
  account.body.appendChild(who);
  page.appendChild(account.section);
  void getActiveAccount().then((a) => {
    if (a) who.querySelector(".m-setting-value")!.textContent = a.name || a.username;
  });

  const storage = group(ui.mobile.cache);
  if (isNative) storage.body.appendChild(devicePhotosRow());
  const size = row(ui.mobile.thumbnails, "…");
  storage.body.appendChild(size);
  storage.body.appendChild(Object.assign(document.createElement("p"), { className: "m-note", textContent: ui.mobile.source }));
  page.appendChild(storage.section);
  void cacheStats()
    .then(({ count, bytes }) => {
      size.querySelector(".m-setting-value")!.textContent = ui.mobile.cacheSize(count, (bytes / 1e6).toFixed(1));
    })
    .catch(() => size.remove());

  // Keeping months offline, and seeing how much of the library is already
  // here. The auto pass runs at launch (offline.ts); this is where the reader
  // can watch it, stop it by turning it off, or force it now.
  const offline = group(ui.mobile.offlineGroup);
  const total = allMonths().length;
  const kept = row(ui.mobile.offlineKept, "…");
  offline.body.appendChild(kept);
  let keptMonths = -1;
  let caching = false;
  const download = el<HTMLButtonElement>(`<button type="button" class="m-primary m-offline-cache"></button>`);
  const paintDownload = () => {
    const state = cacheButtonState(keptMonths, total, caching);
    download.classList.toggle("m-primary", !state.secondary);
    download.classList.toggle("m-secondary", state.secondary);
    download.disabled = state.disabled;
    if (state.complete) {
      download.innerHTML = ICONS.check;
      download.appendChild(document.createTextNode(ui.mobile.cacheAllDone));
    } else {
      download.textContent = ui.mobile.cacheNow;
    }
  };
  const refreshKept = () =>
    keptStats()
      .then(({ months, bytes }) => {
        keptMonths = months;
        const sizeText = bytes ? ` · ${ui.mobile.cacheBytes((bytes / 1e6).toFixed(1))}` : "";
        kept.querySelector(".m-setting-value")!.textContent = ui.mobile.cacheMonths(months, total) + sizeText;
        paintDownload();
      })
      .catch(() => {});
  paintDownload();
  void refreshKept();

  const autoRow = el<HTMLLabelElement>(`<label class="m-setting m-setting-switch set-check set-toggle"></label>`);
  const auto = document.createElement("input");
  auto.type = "checkbox";
  auto.checked = autoCacheEnabled();
  auto.addEventListener("change", () => setAutoCacheEnabled(auto.checked));
  const autoLabel = Object.assign(document.createElement("span"), { textContent: ui.mobile.autoCache });
  autoRow.append(auto, autoLabel);
  offline.body.appendChild(autoRow);

  download.addEventListener("click", () => {
    caching = true;
    paintDownload();
    void cacheAllNow(allMonths())
      .then(() => refreshKept())
      .catch(() => {})
      .finally(() => {
        caching = false;
        paintDownload();
      });
  });
  offline.body.appendChild(download);
  offline.body.appendChild(Object.assign(document.createElement("p"), { className: "m-note", textContent: ui.mobile.autoCacheWhy }));
  page.appendChild(offline.section);

  // The screenshot descriptions are sealed; this is where they are opened.
  page.appendChild(screenCaptionsGroup());

  return page;
}
