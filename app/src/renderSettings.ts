/**
 * Archive > Local rendering: what this computer can render, and the saved
 * FFmpeg executable path. It lives under Archive, not Privacy, and only the
 * writable Settings page mounts it.
 */
import { ui } from "./i18n";
import { el } from "./photoUi";
import { renderSettingsStatus, setFfmpegPath, type RenderSettingsStatus } from "./backend";
import { button, labelledInput, listCard, row, section, setRowValue } from "./settingsUi";

export function renderSettingsSection(): HTMLElement {
  const s = section(ui.privacy.render.title);
  const body = s.querySelector(".set-body")!;

  const intro = el<HTMLParagraphElement>(`<p class="set-note"></p>`);
  intro.textContent = ui.privacy.render.intro;
  const loading = el<HTMLParagraphElement>(`<p class="set-progress" hidden></p>`);
  loading.textContent = ui.privacy.loading;

  const imagesRow = row(ui.privacy.render.images, ui.privacy.loading);
  const heifRow = row(ui.privacy.render.heif, ui.privacy.loading);
  const ffmpegRow = row(ui.privacy.render.ffmpeg, ui.privacy.loading);
  const shadowNote = el<HTMLParagraphElement>(`<p class="set-note tone-warn"></p>`);
  shadowNote.textContent = ui.settings.shadowed("FFMPEG_PATH");
  shadowNote.hidden = true;

  const pathBlock = el<HTMLDivElement>(`<div class="set-render-path"></div>`);
  const pathField = labelledInput(
    ui.privacy.render.pathLabel,
    `<input type="text" name="ffmpeg-path" autocomplete="off" spellcheck="false" />`,
  );
  const pathInput = pathField.querySelector<HTMLInputElement>("input")!;
  pathInput.classList.add("set-render-input");
  pathInput.placeholder = ui.privacy.render.pathPlaceholder;
  const pathHelp = el<HTMLParagraphElement>(`<p class="set-note"></p>`);
  pathHelp.textContent = ui.privacy.render.pathHelp;
  const actions = el<HTMLDivElement>(`<div class="set-actions"></div>`);
  const clearButton = button(ui.privacy.render.clear, () => void savePath(null));
  const saveButton = button(ui.privacy.render.savePath, () => void savePathFromField(), "primary");
  actions.append(clearButton, saveButton);
  pathBlock.append(pathField, pathHelp, actions);

  const footerNote = el<HTMLParagraphElement>(`<p class="set-note"></p>`);
  footerNote.textContent = ui.privacy.render.note;
  const cardNode = listCard(imagesRow, heifRow, ffmpegRow, shadowNote, pathBlock, footerNote);
  cardNode.hidden = true;
  const statusLine = el<HTMLParagraphElement>(`<p class="set-progress" aria-live="polite" hidden></p>`);

  body.append(intro, loading, cardNode, statusLine);

  let status: RenderSettingsStatus | null = null;
  let saving: "save" | "clear" | null = null;

  const hasSavedPath = (): boolean => !!status && status.configuredPath !== null;
  const fieldChanged = (): boolean =>
    !!status && pathInput.value.trim() !== (status.configuredPath ?? "").trim();

  const updateButtons = (): void => {
    saveButton.disabled = saving === "save" || !status || status.shadowed || !fieldChanged();
    clearButton.disabled = saving === "clear" || !status || !hasSavedPath();
  };

  const paint = (): void => {
    if (!status) return;
    setRowValue(
      imagesRow,
      status.render.images ? ui.privacy.render.available : ui.privacy.render.unavailable,
    );
    setRowValue(heifRow, status.render.heif ? ui.privacy.render.available : ui.privacy.render.unavailable);
    setRowValue(ffmpegRow, status.render.ffmpeg ? ui.privacy.render.available : ui.privacy.render.notFound);
    shadowNote.hidden = !status.shadowed;
    pathInput.value = status.configuredPath ?? "";
    pathInput.placeholder = ui.privacy.render.pathPlaceholder;
    pathInput.disabled = status.shadowed;
    updateButtons();
  };

  const savePathFromField = (): void => {
    if (!status || status.shadowed) return;
    const typed = pathInput.value.trim();
    void savePath(typed ? typed : null);
  };

  async function savePath(next: string | null): Promise<void> {
    if (!status || saving !== null) return;
    const isClear = next === null;
    if (!isClear && status.shadowed) return;
    if (isClear && !hasSavedPath()) return;
    saving = isClear ? "clear" : "save";
    updateButtons();
    statusLine.hidden = true;
    statusLine.classList.remove("tone-warn");
    try {
      const updated = await setFfmpegPath(next);
      saving = null;
      status = updated;
      paint();
      statusLine.hidden = false;
      statusLine.classList.remove("tone-warn");
      statusLine.textContent = updated.render.ffmpeg ? ui.privacy.render.savedFound : ui.privacy.render.savedBad;
      if (!pathInput.disabled) pathInput.focus();
      else if (!clearButton.disabled) clearButton.focus();
      else saveButton.focus();
    } catch (err) {
      saving = null;
      updateButtons();
      statusLine.hidden = false;
      statusLine.classList.add("tone-warn");
      statusLine.textContent = (err as Error).message;
      (isClear ? clearButton : saveButton).focus();
    }
  }

  pathInput.addEventListener("input", updateButtons);
  pathInput.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    if (!saveButton.disabled) savePathFromField();
  });

  loading.hidden = false;
  void renderSettingsStatus().then((next) => {
    if (!next) {
      loading.hidden = false;
      loading.textContent = ui.privacy.unavailable;
      cardNode.hidden = true;
      return;
    }
    status = next;
    loading.hidden = true;
    cardNode.hidden = false;
    paint();
  });

  return s;
}
