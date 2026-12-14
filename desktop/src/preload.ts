import { contextBridge, ipcRenderer } from "electron";

// Mark root element so CSS can apply Mica translucency only inside the desktop shell
if (typeof document !== "undefined") {
  if (document.documentElement) {
    document.documentElement.classList.add("desktop-shell");
  } else {
    window.addEventListener("DOMContentLoaded", () => {
      document.documentElement.classList.add("desktop-shell");
    });
  }
}

// Enable Ctrl+R and F5 reloads inside the desktop shell
if (typeof window !== "undefined") {
  window.addEventListener("keydown", (e) => {
    if (((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "r") || e.key === "F5") {
      e.preventDefault();
      window.location.reload();
    }
  });
}

/**
 * The renderer's only bridge into the main process: exporting a PDF without
 * Chrome's print dialog.
 *
 * `window.print()` always shows the OS dialog and, worse, its "headers and
 * footers" toggle defaults on and is not scriptable. `webContents.printToPDF`
 * is the same Chromium print pipeline with none of that — no dialog, no
 * header/footer, one call — but it only exists in the main process. This
 * exposes exactly that one call and nothing else.
 */
// Read and apply initial accent color
void ipcRenderer.invoke("get-system-accent").then((accent: string | null) => {
  if (accent && typeof document !== "undefined") {
    document.documentElement.style.setProperty("--accent", accent);
  }
});

contextBridge.exposeInMainWorld("electronAPI", {
  printToPDF: (name?: string): Promise<{ ok: boolean; path?: string; error?: string }> =>
    ipcRenderer.invoke("print-to-pdf", name),
  setTheme: (theme: "light" | "dark" | "system"): void =>
    ipcRenderer.send("set-theme", theme),
  getSystemAccent: (): Promise<string | null> =>
    ipcRenderer.invoke("get-system-accent"),
  /** Pick a local photo folder. The renderer registers it separately and never scans as a side effect. */
  selectDirectory: (): Promise<string | null> =>
    ipcRenderer.invoke("select-directory"),
  onSystemAccentChanged: (callback: (color: string) => void): void => {
    ipcRenderer.on("system-accent-changed", (_event, color: string) => callback(color));
  },
  // The one control that has to exist without a server: starting it. Every
  // other Settings row asks the server something; this one is for when the
  // server cannot be asked.
  startPipeline: (): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke("start-pipeline"),
  /** Attribution links belong in the reader's browser, not in this window. */
  openExternal: (url: string): Promise<{ ok: boolean }> => ipcRenderer.invoke("open-external", url),
  /**
   * The passphrase that opens the encrypted screenshot descriptions.
   *
   * The only bridge that hands a secret back to the page, and it is here
   * because the shell is the one surface with a key store: `safeStorage`
   * encrypts with DPAPI, so the passphrase can be kept across restarts
   * without ever sitting on the disk in the clear. A browser has no such
   * store, which is why the same page in a browser keeps the passphrase in
   * memory only (app/src/screenKey.ts).
   */
  screenKey: {
    available: (): Promise<boolean> => ipcRenderer.invoke("screen-key-available"),
    get: (): Promise<string | null> => ipcRenderer.invoke("screen-key-get"),
    set: (passphrase: string): Promise<boolean> => ipcRenderer.invoke("screen-key-set", passphrase),
    forget: (): Promise<void> => ipcRenderer.invoke("screen-key-forget"),
  },

  /**
   * In-app updates. The state is a value, not an event stream the page has to
   * subscribe to before it exists: Settings asks once when it opens and then
   * listens for changes.
   */
  updates: {
    state: (): Promise<unknown> => ipcRenderer.invoke("update-state"),
    check: (): Promise<unknown> => ipcRenderer.invoke("update-check"),
    install: (): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke("update-install"),
    onState: (fn: (state: unknown) => void): (() => void) => {
      const listener = (_event: unknown, state: unknown) => fn(state);
      ipcRenderer.on("update-state", listener);
      return () => ipcRenderer.removeListener("update-state", listener);
    },
  },
});

