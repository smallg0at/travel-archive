/**
 * The Privacy group's four sections.
 *
 * Order is part of the design: one screenshot descriptions card, the apps
 * allowlist, redaction rules, then what shared readers see. Every section
 * loads and saves on its own; nothing here replaces the whole pane on a save.
 */
import type { RedactionPresetId, RedactionRuleKind } from "@travel-archive/shared";
import { num, ui } from "./i18n";
import { el } from "./photoUi";
import {
  addRedactionTerm,
  privacyStatus,
  removeRedactionTerm,
  replaceRedactionTerms,
  resetScreenshotApps,
  screenshotAppsStatus,
  setRedactionPreset,
  setRemotePrivacy,
  setScreenshotApp,
  type MaskedTerm,
  type ObservedApp,
  type PrivacyRemoteStatus,
  type RedactionTermsStatus,
  type ScreenshotAppsStatus,
} from "./backend";
import { button, card, labelledInput, listCard, section } from "./settingsUi";
import { createScreensServerHub, screenshotDescriptionsSection } from "./screensSettings";
import {
  appStateKind,
  inactivePresets,
  redactionRowParts,
  validateRegexInput,
  validateTermInput,
} from "./privacyState";

export function privacySections(): (HTMLElement | null)[] {
  const hub = createScreensServerHub();
  return [
    screenshotDescriptionsSection(hub),
    screenshotAppsSection(),
    redactionTermsSection(),
    sharedReadersSection(),
  ];
}

function appStateText(app: ObservedApp): string {
  switch (appStateKind(app)) {
    case "blocked":
      return ui.privacy.apps.blocked;
    case "excluded":
      return ui.privacy.apps.excluded;
    case "included":
      return ui.privacy.apps.included;
    case "shipped":
      return ui.privacy.apps.shipped;
    case "notApproved":
      return ui.privacy.apps.notApproved;
  }
}

/** Section 3: observed apps and whether AI captioning may describe them. */
function screenshotAppsSection(): HTMLElement {
  const s = section(ui.privacy.apps.title);
  const body = s.querySelector(".set-body")!;

  const intro = el<HTMLParagraphElement>(`<p class="set-note"></p>`);
  intro.textContent = ui.privacy.apps.intro;
  const loading = el<HTMLParagraphElement>(`<p class="set-progress" hidden></p>`);
  loading.textContent = ui.privacy.loading;

  const filterBlock = el<HTMLDivElement>(`<div class="set-apps-filter" hidden></div>`);
  const filterField = labelledInput(
    ui.privacy.apps.filterLabel,
    `<input type="search" name="app-filter" autocomplete="off" spellcheck="false" />`,
  );
  const filterInput = filterField.querySelector<HTMLInputElement>("input")!;
  filterInput.placeholder = ui.privacy.apps.filterPlaceholder;
  const showingNote = el<HTMLParagraphElement>(`<p class="set-note set-apps-count" hidden></p>`);
  filterBlock.append(filterField, showingNote);

  const warningCard = card();
  warningCard.hidden = true;
  const warningNote = el<HTMLParagraphElement>(`<p class="set-note tone-warn"></p>`);
  warningNote.textContent = ui.privacy.apps.malformed;
  const replaceButton = button(ui.privacy.apps.replace, () => openResetConfirm());
  const warningActions = el<HTMLDivElement>(`<div class="set-actions"></div>`);
  warningActions.appendChild(replaceButton);
  const resetBox = el<HTMLDivElement>(`<div class="set-box" hidden></div>`);
  const resetNote = el<HTMLParagraphElement>(`<p class="set-note"></p>`);
  resetNote.textContent = ui.privacy.apps.replaceConfirm;
  const resetActions = el<HTMLDivElement>(`<div class="set-actions"></div>`);
  const resetCancel = button(ui.common.cancel, () => closeResetConfirm(true));
  const resetConfirm = button(ui.privacy.apps.replace, () => void doReset(), "danger");
  resetActions.append(resetCancel, resetConfirm);
  resetBox.append(resetNote, resetActions);
  warningCard.append(warningNote, warningActions, resetBox);

  const listNode = listCard();
  listNode.hidden = true;
  const emptyNote = el<HTMLParagraphElement>(`<p class="set-note"></p>`);
  emptyNote.textContent = ui.privacy.apps.empty;
  emptyNote.hidden = true;
  const noMatchNote = el<HTMLParagraphElement>(`<p class="set-note"></p>`);
  noMatchNote.textContent = ui.privacy.apps.noMatch;
  noMatchNote.hidden = true;
  const unlabelled = el<HTMLParagraphElement>(`<p class="set-note set-app-unlabelled"></p>`);
  const footerNote = el<HTMLParagraphElement>(`<p class="set-note"></p>`);
  footerNote.textContent = ui.privacy.apps.footer;
  listNode.append(emptyNote, noMatchNote, unlabelled, footerNote);

  const moreActions = el<HTMLDivElement>(`<div class="set-actions set-apps-more" hidden></div>`);
  const moreButton = button("", () => {
    expanded = !expanded;
    if (!expanded) pinnedPackage = null;
    updateVisible();
  });
  moreActions.appendChild(moreButton);

  const statusLine = el<HTMLParagraphElement>(`<p class="set-progress" aria-live="polite" hidden></p>`);

  body.append(intro, loading, filterBlock, warningCard, listNode, moreActions, statusLine);

  interface RowEntry {
    app: ObservedApp;
    package: string;
    row: HTMLLabelElement;
    input: HTMLInputElement;
    sub: HTMLSpanElement;
    count: HTMLSpanElement;
  }

  const PREVIEW_COUNT = 12;
  const rowEntries: RowEntry[] = [];
  let status: ScreenshotAppsStatus | null = null;
  let saving: string | null = null;
  let resetting = false;
  let confirmingReset = false;
  let expanded = false;
  let filterText = "";
  let pinnedPackage: string | null = null;

  const paintEntry = (entry: RowEntry, app: ObservedApp, disabled: boolean): void => {
    entry.app = app;
    entry.input.checked = app.allowed;
    entry.input.disabled = disabled;
    entry.input.setAttribute("aria-label", `${app.package} · ${appStateText(app)}`);
    entry.count.textContent = num(app.count);
    entry.sub.textContent = appStateText(app);
    if (app.blockedBy) entry.sub.title = app.blockedBy;
    else entry.sub.removeAttribute("title");
  };

  const appRow = (app: ObservedApp, disabled: boolean): RowEntry => {
    const rowNode = el<HTMLLabelElement>(`<label class="set-check set-toggle set-app-row"></label>`);
    const input = el<HTMLInputElement>(`<input type="checkbox" role="switch" />`);
    input.dataset.package = app.package;
    const copy = el<HTMLSpanElement>(`<span class="set-app-copy"></span>`);
    const line = el<HTMLSpanElement>(`<span class="set-app-line"></span>`);
    const pkg = el<HTMLSpanElement>(`<span class="set-app-name"></span>`);
    pkg.textContent = app.package;
    pkg.title = app.package;
    const count = el<HTMLSpanElement>(`<span class="set-app-count"></span>`);
    line.append(pkg, count);
    const sub = el<HTMLSpanElement>(`<span class="set-app-sub"></span>`);
    copy.append(line, sub);
    rowNode.append(input, copy);
    const entry: RowEntry = { app, package: app.package, row: rowNode, input, sub, count };
    paintEntry(entry, app, disabled);
    input.addEventListener("change", () => {
      if (!status || status.overlay === "malformed" || saving !== null || resetting) {
        input.checked = entry.app.allowed;
        return;
      }
      void toggleApp(entry, input);
    });
    return entry;
  };

  const updateVisible = (): void => {
    if (!status) return;
    const apps = status.apps;
    const matches = filterText
      ? apps.filter((app) => app.package.toLowerCase().includes(filterText))
      : apps;
    const limit = filterText || expanded ? matches.length : Math.min(PREVIEW_COUNT, matches.length);
    const shown = new Set(matches.slice(0, limit).map((app) => app.package));
    // A row the reader just toggled stays visible until the next load/filter
    // even when the server's allowed-first order would move it out of the
    // preview. That keeps focus on the switch they just used.
    if (pinnedPackage && matches.some((app) => app.package === pinnedPackage)) shown.add(pinnedPackage);
    for (const entry of rowEntries) entry.row.hidden = !shown.has(entry.package);
    emptyNote.hidden = apps.length > 0;
    noMatchNote.hidden = !(apps.length > 0 && matches.length === 0);
    showingNote.hidden = apps.length === 0;
    showingNote.textContent = ui.privacy.apps.showing(shown.size, apps.length);
    moreActions.hidden = Boolean(filterText) || apps.length <= PREVIEW_COUNT;
    moreButton.textContent = expanded ? ui.privacy.apps.showFewer : ui.privacy.apps.showAll(apps.length);
    moreButton.disabled = saving !== null || resetting || status.overlay === "malformed";
  };


  const syncRows = (apps: ObservedApp[]): void => {
    const disabled = status?.overlay === "malformed" || saving !== null || resetting;
    const existing = new Map(rowEntries.map((entry) => [entry.package, entry]));
    const sameSet = rowEntries.length === apps.length && apps.every((app) => existing.has(app.package));
    if (!sameSet) {
      for (const entry of rowEntries.splice(0)) entry.row.remove();
      for (const app of apps) {
        const entry = appRow(app, disabled);
        rowEntries.push(entry);
        listNode.insertBefore(entry.row, emptyNote);
      }
    } else {
      for (const app of apps) {
        const entry = existing.get(app.package)!;
        paintEntry(entry, app, disabled);
      }
    }
    updateVisible();
  };

  const applyStatus = (next: ScreenshotAppsStatus): void => {
    status = next;
    loading.hidden = true;
    warningCard.hidden = next.overlay !== "malformed";
    if (next.overlay !== "malformed") {
      resetBox.hidden = true;
      confirmingReset = false;
    }
    resetConfirm.disabled = false;
    filterBlock.hidden = false;
    listNode.hidden = false;
    unlabelled.textContent = ui.privacy.apps.unlabelled(next.unlabelledCount);
    syncRows(next.apps);
  };

  const openResetConfirm = (): void => {
    if (resetting || confirmingReset) return;
    confirmingReset = true;
    resetBox.hidden = false;
    resetConfirm.disabled = false;
    resetCancel.focus({ preventScroll: true });
  };

  const closeResetConfirm = (returnFocus: boolean): void => {
    if (resetting) return;
    confirmingReset = false;
    resetBox.hidden = true;
    if (returnFocus) replaceButton.focus({ preventScroll: true });
  };

  async function doReset(): Promise<void> {
    if (resetting) return;
    resetting = true;
    resetConfirm.disabled = true;
    statusLine.hidden = true;
    statusLine.classList.remove("tone-warn");
    try {
      const next = await resetScreenshotApps();
      resetting = false;
      expanded = false;
      filterText = "";
      pinnedPackage = null;
      filterInput.value = "";
      applyStatus(next);
      statusLine.hidden = false;
      statusLine.textContent = ui.privacy.apps.replaced;
      const first = rowEntries.find((entry) => !entry.row.hidden)?.input;
      if (first) first.focus({ preventScroll: true });
      else replaceButton.focus({ preventScroll: true });
    } catch (err) {
      resetting = false;
      resetConfirm.disabled = false;
      updateVisible();
      statusLine.hidden = false;
      statusLine.classList.add("tone-warn");
      statusLine.textContent = (err as Error).message;
      resetConfirm.focus({ preventScroll: true });
    }
  }

  async function toggleApp(entry: RowEntry, input: HTMLInputElement): Promise<void> {
    if (!status || saving !== null || resetting) {
      input.checked = entry.app.allowed;
      return;
    }
    const nextAllowed = input.checked;
    pinnedPackage = entry.package;
    saving = entry.package;
    input.disabled = true;
    statusLine.hidden = true;
    statusLine.classList.remove("tone-warn");
    try {
      const next = await setScreenshotApp(entry.package, nextAllowed);
      saving = null;
      // Update the rows in place: rebuilding the list would destroy the
      // focused checkbox and scroll position the reader just used.
      applyStatus(next);
      statusLine.hidden = false;
      statusLine.classList.remove("tone-warn");
      statusLine.textContent = nextAllowed ? ui.privacy.apps.savedNextPass : ui.privacy.apps.savedOff;
      entry.input.focus({ preventScroll: true });
    } catch (err) {
      saving = null;
      pinnedPackage = null;
      input.checked = entry.app.allowed;
      input.disabled = status?.overlay === "malformed" || resetting;
      updateVisible();
      statusLine.hidden = false;
      statusLine.classList.add("tone-warn");
      statusLine.textContent = (err as Error).message;
      input.focus({ preventScroll: true });
    }
  }

  filterInput.addEventListener("input", () => {
    filterText = filterInput.value.trim().toLowerCase();
    expanded = false;
    pinnedPackage = null;
    updateVisible();
  });
  resetCancel.addEventListener("click", () => closeResetConfirm(true));
  resetBox.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    closeResetConfirm(true);
  });

  loading.hidden = false;
  void screenshotAppsStatus().then((next) => {
    if (!next) {
      loading.hidden = false;
      loading.textContent = ui.privacy.unavailable;
      filterBlock.hidden = true;
      listNode.hidden = true;
      moreActions.hidden = true;
      warningCard.hidden = true;
      return;
    }
    applyStatus(next);
  });

  return s;
}
function termErrorMessage(err: unknown, kind: "literal" | "regex"): string {
  const error = err as { message?: string; code?: string };
  const code = (error?.code ?? "").toLowerCase();
  const message = error?.message ?? String(err);
  if (code.includes("duplicate") || /duplicate|already listed|already exists/i.test(message)) {
    return kind === "regex" ? ui.privacy.terms.regexDuplicate : ui.privacy.terms.duplicate;
  }
  if (/enter a regular expression/i.test(message)) return ui.privacy.terms.regexEmpty;
  if (/not valid|syntax/i.test(message)) return ui.privacy.terms.regexInvalid;
  if (/at most 256/i.test(message)) return ui.privacy.terms.regexLong;
  if (code.includes("short") || /at least 3|too short/i.test(message)) return ui.privacy.terms.short;
  if (code.includes("long") || /at most 120|too long/i.test(message)) {
    return kind === "regex" ? ui.privacy.terms.regexLong : ui.privacy.terms.long;
  }
  return message;
}

function redactionPresetName(id: RedactionPresetId | undefined, fallback = ""): string {
  if (!id) return fallback;
  return ui.privacy.terms.presets[id] ?? fallback;
}

/** Section 3: literal, regex and built-in redaction rules. */
function redactionTermsSection(): HTMLElement {
  const s = section(ui.privacy.terms.title);
  const body = s.querySelector(".set-body")!;

  const intro = el<HTMLParagraphElement>(`<p class="set-note"></p>`);
  intro.textContent = ui.privacy.terms.intro;
  const loading = el<HTMLParagraphElement>(`<p class="set-progress" hidden></p>`);
  loading.textContent = ui.privacy.loading;

  const warningCard = card();
  warningCard.hidden = true;
  const warningNote = el<HTMLParagraphElement>(`<p class="set-note tone-warn"></p>`);
  warningNote.textContent = ui.privacy.terms.malformed;
  const replaceButton = button(ui.privacy.terms.replace, () => openReplaceConfirm());
  const warningActions = el<HTMLDivElement>(`<div class="set-actions"></div>`);
  warningActions.appendChild(replaceButton);
  const replaceBox = el<HTMLDivElement>(`<div class="set-box" hidden></div>`);
  const replaceNote = el<HTMLParagraphElement>(`<p class="set-note"></p>`);
  replaceNote.textContent = ui.privacy.terms.replaceConfirm;
  const replaceActions = el<HTMLDivElement>(`<div class="set-actions"></div>`);
  const replaceCancel = button(ui.common.cancel, () => closeReplaceConfirm(true));
  const replaceConfirm = button(ui.privacy.terms.replace, () => void doReplace(), "danger");
  replaceActions.append(replaceCancel, replaceConfirm);
  replaceBox.append(replaceNote, replaceActions);
  warningCard.append(warningNote, warningActions, replaceBox);

  const termCard = listCard();
  termCard.hidden = true;

  const addBlock = el<HTMLDivElement>(`<div class="set-term-add"></div>`);
  const addRow = el<HTMLDivElement>(`<div class="set-term-add-row"></div>`);
  const kindGroup = el<HTMLDivElement>(`<div class="set-term-kind" role="group"></div>`);
  kindGroup.setAttribute("aria-label", ui.privacy.terms.kindLabel);
  const literalKind = el<HTMLButtonElement>(
    `<button type="button" class="active" aria-pressed="true"></button>`,
  );
  literalKind.textContent = ui.privacy.terms.kindLiteral;
  const regexKind = el<HTMLButtonElement>(`<button type="button" aria-pressed="false"></button>`);
  regexKind.textContent = ui.privacy.terms.kindRegex;
  kindGroup.append(literalKind, regexKind);
  const kindButtons = [literalKind, regexKind];

  const termInput = el<HTMLInputElement>(
    `<input type="text" class="set-select set-term-input" name="redaction-rule" autocomplete="off" spellcheck="false" />`,
  );
  const fieldMessage = el<HTMLParagraphElement>(`<p class="set-progress" aria-live="polite" hidden></p>`);
  const regexNote = el<HTMLParagraphElement>(`<p class="set-note set-term-regex-note"></p>`);
  regexNote.textContent = ui.privacy.terms.regexNote;
  const addButton = button(ui.privacy.terms.addButton, () => void addTerm(), "primary");
  addRow.append(kindGroup, termInput, addButton);
  addBlock.append(addRow, fieldMessage, regexNote);

  const inactiveStrip = el<HTMLDivElement>(`<div class="set-term-presets" hidden></div>`);
  const inactiveLabel = el<HTMLSpanElement>(`<span class="set-term-presets-label"></span>`);
  inactiveLabel.textContent = ui.privacy.terms.inactivePresets;
  const inactiveButtons = el<HTMLDivElement>(`<div class="set-term-preset-chips"></div>`);
  inactiveStrip.append(inactiveLabel, inactiveButtons);

  const footerNote = el<HTMLParagraphElement>(`<p class="set-note"></p>`);
  footerNote.textContent = ui.privacy.terms.applyNote;
  termCard.append(addBlock, inactiveStrip, footerNote);

  const statusLine = el<HTMLParagraphElement>(`<p class="set-progress" aria-live="polite" hidden></p>`);
  body.append(intro, loading, warningCard, termCard, statusLine);

  let status: RedactionTermsStatus | null = null;
  let kind: "literal" | "regex" = "literal";
  let savingAdd = false;
  let savingId: string | null = null;
  let savingPreset: RedactionPresetId | null = null;
  let replacing = false;
  let confirmingReplace = false;
  const rowNodes: HTMLElement[] = [];
  const rowRemoveButtons: HTMLButtonElement[] = [];
  const presetEnableButtons: HTMLButtonElement[] = [];

  const mutating = (): boolean =>
    savingAdd || savingId !== null || savingPreset !== null || replacing;

  const setTermKind = (next: "literal" | "regex"): void => {
    kind = next;
    literalKind.classList.toggle("active", next === "literal");
    literalKind.setAttribute("aria-pressed", String(next === "literal"));
    regexKind.classList.toggle("active", next === "regex");
    regexKind.setAttribute("aria-pressed", String(next === "regex"));
    const placeholder = next === "regex" ? ui.privacy.terms.regexPlaceholder : ui.privacy.terms.literalPlaceholder;
    termInput.placeholder = placeholder;
    termInput.setAttribute("aria-label", placeholder);
    fieldMessage.hidden = true;
    fieldMessage.classList.remove("tone-warn");
  };

  const syncControls = (): void => {
    if (!status) return;
    const malformed = status.status === "malformed";
    const busy = mutating();
    termInput.disabled = malformed;
    for (const kindButton of kindButtons) kindButton.disabled = malformed || savingAdd || replacing;
    addButton.disabled = malformed || busy;
    for (const buttonNode of rowRemoveButtons) buttonNode.disabled = busy;
    for (const buttonNode of presetEnableButtons) buttonNode.disabled = busy;
  };

  const rowLabels = {
    prefix: (ruleKind: RedactionRuleKind): string =>
      ruleKind === "literal"
        ? ui.privacy.terms.prefixLiteral
        : ruleKind === "regex"
          ? ui.privacy.terms.prefixRegex
          : ui.privacy.terms.prefixPreset,
    presetName: (id: RedactionPresetId): string => redactionPresetName(id),
  };

  const termRow = (term: MaskedTerm): HTMLElement => {
    const rowNode = el<HTMLDivElement>(
      `<div class="set-row set-term-row"><span class="set-term-hint"></span><span class="set-term-meta"><span class="set-term-length"></span></span></div>`,
    );
    rowNode.dataset.ruleId = term.id;
    rowNode.dataset.kind = term.kind;
    const parts = redactionRowParts(term, rowLabels);
    rowNode.querySelector(".set-term-hint")!.textContent = `${parts.prefix} · ${parts.text}`;
    const lengthNode = rowNode.querySelector<HTMLSpanElement>(".set-term-length")!;
    if (parts.length === null) {
      lengthNode.hidden = true;
    } else {
      lengthNode.textContent = ui.privacy.terms.characters(parts.length);
    }
    const removeButton = button(ui.privacy.terms.remove, () => void removeTerm(term.id, removeButton));
    rowRemoveButtons.push(removeButton);
    rowNode.querySelector(".set-term-meta")!.appendChild(removeButton);
    return rowNode;
  };

  const renderRows = (): void => {
    for (const node of rowNodes.splice(0)) node.remove();
    rowRemoveButtons.length = 0;
    if (!status || status.status === "malformed") return;
    for (const term of status.terms) {
      const rowNode = termRow(term);
      termCard.insertBefore(rowNode, footerNote);
      rowNodes.push(rowNode);
    }
  };

  const renderInactivePresets = (): void => {
    inactiveButtons.replaceChildren();
    presetEnableButtons.length = 0;
    const ids = status && status.status !== "malformed" ? inactivePresets(status.presets) : [];
    inactiveStrip.hidden = ids.length === 0;
    for (const id of ids) {
      const name = redactionPresetName(id);
      const enableButton = button(name, () => void enablePreset(id, enableButton));
      enableButton.classList.add("set-preset-chip");
      enableButton.setAttribute("aria-label", ui.privacy.terms.enablePreset(name));
      inactiveButtons.appendChild(enableButton);
      presetEnableButtons.push(enableButton);
    }
  };

  const refresh = (): void => {
    renderRows();
    renderInactivePresets();
    syncControls();
  };

  const applyTerms = (next: RedactionTermsStatus): void => {
    status = next;
    loading.hidden = true;
    const malformed = next.status === "malformed";
    warningCard.hidden = !malformed;
    replaceBox.hidden = true;
    confirmingReplace = false;
    replaceConfirm.disabled = false;
    termCard.hidden = false;
    refresh();
  };

  const openReplaceConfirm = (): void => {
    if (replacing || confirmingReplace) return;
    confirmingReplace = true;
    replaceBox.hidden = false;
    replaceConfirm.disabled = false;
    replaceCancel.focus();
  };

  const closeReplaceConfirm = (returnFocus: boolean): void => {
    if (replacing) return;
    confirmingReplace = false;
    replaceBox.hidden = true;
    if (returnFocus) replaceButton.focus();
  };

  async function doReplace(): Promise<void> {
    if (replacing) return;
    replacing = true;
    replaceConfirm.disabled = true;
    syncControls();
    statusLine.hidden = true;
    statusLine.classList.remove("tone-warn");
    try {
      const next = await replaceRedactionTerms([], [], []);
      replacing = false;
      fieldMessage.hidden = true;
      applyTerms(next);
      statusLine.hidden = false;
      statusLine.classList.remove("tone-warn");
      statusLine.textContent = ui.privacy.terms.replaced;
      termInput.focus();
    } catch (err) {
      replacing = false;
      replaceConfirm.disabled = false;
      syncControls();
      statusLine.hidden = false;
      statusLine.classList.add("tone-warn");
      statusLine.textContent = (err as Error).message;
      replaceConfirm.focus();
    }
  }

  function termProblemText(value: "literal" | "regex", problem: string): string {
    if (value === "regex") {
      if (problem === "empty") return ui.privacy.terms.regexEmpty;
      if (problem === "long") return ui.privacy.terms.regexLong;
      return ui.privacy.terms.regexInvalid;
    }
    return problem === "short" ? ui.privacy.terms.short : ui.privacy.terms.long;
  }

  async function addTerm(): Promise<void> {
    if (!status || status.status === "malformed" || mutating()) return;
    const checked =
      kind === "regex" ? validateRegexInput(termInput.value) : validateTermInput(termInput.value);
    fieldMessage.classList.remove("tone-warn");
    statusLine.hidden = true;
    statusLine.classList.remove("tone-warn");
    if (!checked.ok) {
      fieldMessage.hidden = false;
      fieldMessage.classList.add("tone-warn");
      fieldMessage.textContent = termProblemText(kind, checked.problem);
      termInput.focus();
      return;
    }
    const addedKind = kind;
    savingAdd = true;
    fieldMessage.hidden = true;
    syncControls();
    try {
      const next = await addRedactionTerm(checked.value, addedKind);
      savingAdd = false;
      termInput.value = "";
      applyTerms(next);
      statusLine.hidden = false;
      statusLine.classList.remove("tone-warn");
      statusLine.textContent = ui.privacy.terms.saved;
      termInput.focus();
    } catch (err) {
      savingAdd = false;
      syncControls();
      fieldMessage.hidden = false;
      fieldMessage.classList.add("tone-warn");
      fieldMessage.textContent = termErrorMessage(err, addedKind);
      termInput.focus();
    }
  }

  async function removeTerm(id: string, removeButton: HTMLButtonElement): Promise<void> {
    if (!status || status.status === "malformed" || mutating()) return;
    const presetRemoval = id.startsWith("preset:");
    savingId = id;
    syncControls();
    statusLine.hidden = true;
    statusLine.classList.remove("tone-warn");
    try {
      const next = await removeRedactionTerm(id);
      savingId = null;
      applyTerms(next);
      statusLine.hidden = false;
      statusLine.classList.remove("tone-warn");
      statusLine.textContent = presetRemoval ? ui.privacy.terms.presetDisabled : ui.privacy.terms.removed;
      termInput.focus();
    } catch (err) {
      savingId = null;
      syncControls();
      if (removeButton.isConnected) removeButton.focus();
      statusLine.hidden = false;
      statusLine.classList.add("tone-warn");
      statusLine.textContent = (err as Error).message;
    }
  }

  async function enablePreset(id: RedactionPresetId, enableButton: HTMLButtonElement): Promise<void> {
    if (!status || status.status === "malformed" || mutating()) return;
    savingPreset = id;
    syncControls();
    statusLine.hidden = true;
    statusLine.classList.remove("tone-warn");
    try {
      const next = await setRedactionPreset(id, true);
      savingPreset = null;
      applyTerms(next);
      statusLine.hidden = false;
      statusLine.classList.remove("tone-warn");
      statusLine.textContent = ui.privacy.terms.presetEnabled;
      const restored = rowNodes
        .find((node) => node.dataset.ruleId === `preset:${id}`)
        ?.querySelector<HTMLButtonElement>("button");
      if (restored) restored.focus();
      else termInput.focus();
    } catch (err) {
      savingPreset = null;
      syncControls();
      if (enableButton.isConnected) enableButton.focus();
      statusLine.hidden = false;
      statusLine.classList.add("tone-warn");
      statusLine.textContent = (err as Error).message;
    }
  }

  literalKind.addEventListener("click", () => setTermKind("literal"));
  regexKind.addEventListener("click", () => setTermKind("regex"));
  addButton.addEventListener("click", () => void addTerm());
  termInput.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    void addTerm();
  });
  replaceCancel.addEventListener("click", () => closeReplaceConfirm(true));
  replaceBox.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    closeReplaceConfirm(true);
  });

  setTermKind("literal");
  loading.hidden = false;
  void privacyStatus().then((next) => {
    if (!next) {
      loading.hidden = false;
      loading.textContent = ui.privacy.unavailable;
      warningCard.hidden = true;
      termCard.hidden = true;
      return;
    }
    applyTerms(next.terms);
  });

  return s;
}

function toggleMarkup(label: string, help: string, extra = ""): HTMLLabelElement {
  const node = el<HTMLLabelElement>(
    `<label class="set-check set-toggle set-shared-toggle"><input type="checkbox" role="switch" /><span><span class="set-toggle-label"></span><span class="set-toggle-help"></span>${extra}</span></label>`,
  );
  node.querySelector(".set-toggle-label")!.textContent = label;
  node.querySelector(".set-toggle-help")!.textContent = help;
  return node;
}

/** Section 5: what someone with the shared password may see. */
function sharedReadersSection(): HTMLElement {
  const s = section(ui.privacy.shared.title);
  const body = s.querySelector(".set-body")!;

  const remoteOffNote = el<HTMLParagraphElement>(`<p class="set-note"></p>`);
  remoteOffNote.textContent = ui.privacy.shared.remoteOffNote;
  remoteOffNote.hidden = true;
  const remoteUngated = el<HTMLParagraphElement>(`<p class="set-note tone-warn"></p>`);
  remoteUngated.textContent = ui.privacy.shared.remoteUngated;
  remoteUngated.hidden = true;
  const serverWarning = el<HTMLParagraphElement>(`<p class="set-note tone-warn"></p>`);
  serverWarning.hidden = true;
  const intro = el<HTMLParagraphElement>(`<p class="set-note"></p>`);
  intro.textContent = ui.privacy.shared.intro;
  const loading = el<HTMLParagraphElement>(`<p class="set-progress" hidden></p>`);
  loading.textContent = ui.privacy.loading;

  const showToggle = toggleMarkup(ui.privacy.shared.showLabel, ui.privacy.shared.showHelp);
  const showInput = showToggle.querySelector<HTMLInputElement>("input")!;
  const stripToggle = toggleMarkup(
    ui.privacy.shared.stripLabel,
    ui.privacy.shared.stripHelp,
    `<span class="set-toggle-help set-strip-disabled-help"></span>`,
  );
  const stripInput = stripToggle.querySelector<HTMLInputElement>("input")!;
  const inlineStripHelp = stripToggle.querySelector<HTMLSpanElement>(".set-strip-disabled-help")!;
  inlineStripHelp.textContent = ui.privacy.shared.stripDisabledHelp;
  inlineStripHelp.hidden = true;

  const stripBox = el<HTMLDivElement>(`<div class="set-box" hidden></div>`);
  const stripNote = el<HTMLParagraphElement>(`<p class="set-note"></p>`);
  stripNote.textContent = ui.privacy.shared.stripConfirm;
  const stripActions = el<HTMLDivElement>(`<div class="set-actions"></div>`);
  const stripCancel = button(ui.common.cancel, () => closeStripConfirm(true));
  const stripConfirm = button(ui.privacy.shared.allowDerived, () => void toggleStrip(false), "danger");
  stripActions.append(stripCancel, stripConfirm);
  stripBox.append(stripNote, stripActions);

  const policyNote = el<HTMLParagraphElement>(`<p class="set-note"></p>`);
  policyNote.textContent = ui.privacy.shared.policyNote;
  const cardNode = listCard(showToggle, stripToggle, stripBox, policyNote);
  cardNode.hidden = true;
  const statusLine = el<HTMLParagraphElement>(`<p class="set-progress" aria-live="polite" hidden></p>`);
  body.append(remoteOffNote, remoteUngated, serverWarning, intro, loading, cardNode, statusLine);

  let remote: PrivacyRemoteStatus | null = null;
  let savingShow = false;
  let savingStrip = false;
  let confirmingStrip = false;

  const paintShared = (): void => {
    if (!remote) return;
    const show = remote.policy.showWithheldScreenshots;
    showInput.checked = show;
    showInput.disabled = savingShow || savingStrip || confirmingStrip;
    stripInput.checked = remote.policy.stripDerivedText;
    stripInput.disabled = !show || savingShow || savingStrip || confirmingStrip;
    inlineStripHelp.hidden = show;
    stripBox.hidden = !confirmingStrip;
  };

  const applyRemote = (next: PrivacyRemoteStatus): void => {
    remote = next;
    loading.hidden = true;
    cardNode.hidden = false;
    remoteOffNote.hidden = next.exposed;
    remoteUngated.hidden = !(next.exposed && !next.gated);
    serverWarning.hidden = !next.warning;
    serverWarning.textContent = next.warning ?? "";
    if (!next.policy.showWithheldScreenshots) confirmingStrip = false;
    paintShared();
  };

  async function toggleShow(checked: boolean): Promise<void> {
    if (!remote || savingShow || savingStrip || confirmingStrip) return;
    const previous = remote;
    savingShow = true;
    showInput.disabled = true;
    stripInput.disabled = true;
    statusLine.hidden = true;
    statusLine.classList.remove("tone-warn");
    try {
      const next = await setRemotePrivacy({ showWithheldScreenshots: checked });
      savingShow = false;
      applyRemote(next);
      statusLine.hidden = false;
      statusLine.classList.remove("tone-warn");
      statusLine.textContent = checked ? ui.privacy.shared.policySaved : ui.privacy.shared.showOffSaved;
      showInput.focus();
    } catch (err) {
      savingShow = false;
      remote = previous;
      paintShared();
      statusLine.hidden = false;
      statusLine.classList.add("tone-warn");
      statusLine.textContent = (err as Error).message;
      showInput.focus();
    }
  }

  async function toggleStrip(value: boolean): Promise<void> {
    if (!remote || savingShow || savingStrip) return;
    const previous = remote;
    savingStrip = true;
    confirmingStrip = false;
    paintShared();
    statusLine.hidden = false;
    statusLine.classList.remove("tone-warn");
    statusLine.textContent = ui.common.saving;
    try {
      const next = await setRemotePrivacy({ stripDerivedText: value });
      savingStrip = false;
      applyRemote(next);
      statusLine.hidden = false;
      statusLine.classList.remove("tone-warn");
      statusLine.textContent = ui.privacy.shared.policySaved;
      stripInput.focus();
    } catch (err) {
      savingStrip = false;
      remote = previous;
      paintShared();
      statusLine.hidden = false;
      statusLine.classList.add("tone-warn");
      statusLine.textContent = (err as Error).message;
      stripInput.focus();
    }
  }

  const openStripConfirm = (): void => {
    confirmingStrip = true;
    paintShared();
    stripCancel.focus();
  };

  const closeStripConfirm = (returnFocus: boolean): void => {
    if (savingStrip) return;
    confirmingStrip = false;
    paintShared();
    if (returnFocus) stripInput.focus();
  };

  showInput.addEventListener("change", () => {
    if (!remote || savingShow || savingStrip || confirmingStrip) {
      paintShared();
      return;
    }
    void toggleShow(showInput.checked);
  });

  stripInput.addEventListener("change", () => {
    if (!remote || savingShow || savingStrip || confirmingStrip) {
      paintShared();
      return;
    }
    if (!stripInput.checked && remote.policy.stripDerivedText) {
      // Lowering protection is a decision: keep the toggle on and ask inline.
      stripInput.checked = true;
      openStripConfirm();
      return;
    }
    void toggleStrip(stripInput.checked);
  });

  stripCancel.addEventListener("click", () => closeStripConfirm(true));
  stripBox.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    closeStripConfirm(true);
  });

  loading.hidden = false;
  void privacyStatus().then((next) => {
    if (!next) {
      loading.hidden = false;
      loading.textContent = ui.privacy.unavailable;
      cardNode.hidden = true;
      return;
    }
    applyRemote(next.remote);
  });

  return s;
}
