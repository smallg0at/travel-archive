import { loadIndex, setIndexFallback, setSearchIndexSource, SignInRequiredError } from "../archiveData";
import { completeRedirect, getActiveAccount, renewAtStartup, signIn, signInRedirect, type StartupSession } from "../msAuth";
import { checkHealth } from "../backend";
import { requireAccess } from "../gate";
import { localServerSource, setThumbnailSource } from "../photoSource";
import { restorePrefs } from "../prefs";
import { readTheme, showTheme } from "../theme";
import { el } from "../photoUi";
import { ui } from "../i18n";
import { startRouter, rerender, switchTab, type Route, type Tab } from "./router";
import { renderHome } from "./home";
import { renderTrip, renderTrips } from "./trips";
import { renderDay } from "./day";
import { renderLibrary, renderMonth } from "./library";
import { renderSearch, renderSettings } from "./more";
import { ICONS, setArchive, spinner } from "./ui";
import {
  applyTranslationsKeptLocal,
  currentEtag,
  fillMonthTranslations,
  keepIndex,
  keptIndex,
  loadSearchKept,
  ensureSearchKept,
  refreshTranslations,
} from "./cache";
import { followThemeInSystemBars, hideSplash, initBackButton, isNative, keepSignInAcrossLaunches } from "./native";
import { initDevicePhotos } from "./devicePhotos";
import { allMonths, initOfflineResume, startAutoCache, syncAndRefresh } from "./offline";
import { ensureScreenCaptions } from "../screenCaptions";

/** A popup where there can be one; the installed app always redirects — see signInRedirect. */
const signInNow = (): Promise<unknown> => (isNative ? signInRedirect() : signIn());

/**
 * The phone app: a separate page from the desktop's (index.html), sharing its
 * data layer and nothing of its layout.
 *
 * Separate because the two are different shapes of the same reader, not one
 * layout at two widths. The desktop is a sidebar and one long scrolling
 * document; this is tabs and a stack of pages. Squeezing the desktop down —
 * which is what the <=700px rules in style.css do — gets a sidebar turned
 * sideways, and was never going to become the other.
 *
 * View-only, by design (docs/design-brief.md): the phone reads the archive
 * from OneDrive and generates nothing. When a local job server happens to be
 * reachable — this page opened on the desktop, at /mobile/ — it is used the
 * same way the desktop uses it, which is what makes this page quick to work on.
 */

const screens = document.getElementById("m-screens")!;
const tabs = document.getElementById("m-tabs")!;
const banner = document.getElementById("m-banner")!;

const ROUTES: Route[] = [
  { pattern: /^\/$/, render: renderHome, tab: "home" },
  { pattern: /^\/trips$/, render: renderTrips, tab: "trips" },
  { pattern: /^\/library$/, render: renderLibrary, tab: "library" },
  { pattern: /^\/search$/, render: renderSearch, tab: "search" },
  { pattern: /^\/trip\/(.+)$/, render: ([id]) => renderTrip(id) },
  { pattern: /^\/day\/(\d{4}-\d{2}-\d{2})(?:\/(.+))?$/, render: ([date, stop]) => renderDay(date, stop) },
  { pattern: /^\/month\/(\d{4}-\d{2})$/, render: ([month]) => renderMonth(month) },
  { pattern: /^\/settings$/, render: renderSettings },
];

function buildTabs(): (tab: Tab) => void {
  const buttons = new Map<Tab, HTMLButtonElement>();
  for (const tab of ["home", "trips", "library", "search"] as Tab[]) {
    const button = el<HTMLButtonElement>(`<button type="button" class="m-tab">${ICONS[tab]}<span></span></button>`);
    button.querySelector("span")!.textContent = ui.mobile.tabs[tab];
    button.addEventListener("click", () => switchTab(tab));
    buttons.set(tab, button);
    tabs.appendChild(button);
  }
  tabs.hidden = false;
  return (active) => {
    for (const [tab, button] of buttons) {
      button.classList.toggle("is-active", tab === active);
      if (tab === active) button.setAttribute("aria-current", "page");
      else button.removeAttribute("aria-current");
    }
  };
}

/**
 * A load that failed with the spinner already up: what went wrong, and the way
 * back. Bounded waits (msAuth.ts, graphHttp.ts) make "timed out" a state this
 * screen can actually reach, so it carries the same reload affordance the
 * session banner offers mid-read — the app has no other way back from here.
 */
function failedScreen(text: string): void {
  const view = el<HTMLElement>(`<div class="m-center"></div>`);
  const note = document.createElement("p");
  note.className = "m-note";
  note.textContent = text;
  const button = el<HTMLButtonElement>(`<button type="button" class="m-primary"></button>`);
  button.textContent = ui.mobile.refresh;
  button.addEventListener("click", () => location.reload());
  view.append(note, button);
  screens.replaceChildren(view);
}

/**
 * Signed out: one screen, one button. The button has to be a real click —
 * `signIn` opens a popup first, and browsers only allow that from a gesture.
 * Inside the native app the popup is refused and MSAL falls back to a full
 * redirect through /auth.html, which returns to this page already signed in.
 */
function signInScreen(): void {
  const view = el<HTMLElement>(`
    <div class="m-center m-signin">
      <div class="m-signin-mark">${ICONS.home}</div>
      <h1></h1><p></p>
      <button type="button" class="m-primary"></button>
    </div>
  `);
  view.querySelector("h1")!.textContent = ui.mobile.signInTitle;
  view.querySelector("p")!.textContent = ui.mobile.signInLead;
  const button = view.querySelector<HTMLButtonElement>("button")!;
  button.textContent = ui.app.signInButton;
  button.addEventListener("click", async () => {
    button.disabled = true;
    try {
      await signInNow();
      await start();
    } catch (err) {
      console.error("Sign-in failed:", err);
      button.disabled = false;
    }
  });
  screens.replaceChildren(view);
}

/** A bar across the top with one action. The page under it stays as it is. */
function showBanner(text: string, action: string, onAction: () => void): void {
  if (!banner.hidden && banner.querySelector("button")) return;
  const button = Object.assign(el<HTMLButtonElement>(`<button type="button"></button>`), { textContent: action });
  button.addEventListener("click", onAction);
  banner.replaceChildren(Object.assign(document.createElement("span"), { textContent: text }), button);
  banner.hidden = false;
}

let toastTimer = 0;
/**
 * A line of news that needs no answer: the bar shows it and takes it away
 * again. A bar already asking something (session, offline) is left alone; one
 * showing another toast is replaced. The check reads the button, because that
 * is what makes a banner a question.
 */
function showToast(text: string): void {
  if (!banner.hidden && banner.querySelector("button")) return;
  banner.replaceChildren(Object.assign(document.createElement("span"), { textContent: text }));
  banner.hidden = false;
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    if (!banner.querySelector("button")) banner.hidden = true;
  }, 3000);
}

/**
 * An expired session in the middle of reading. Renewing needs a click, so the
 * bar offers one; reloading afterwards is the simple way to retry every
 * thumbnail and shard that failed while signed out.
 */
function showSessionBanner(): void {
  // Offline, a token cannot be renewed either, so every uncached thumbnail
  // reports "sign in" — which would tell a reader on a plane that their
  // session had expired. Say what is actually true, and offer a retry.
  if (!navigator.onLine) {
    showBanner(ui.mobile.offline, ui.mobile.refresh, () => location.reload());
    return;
  }
  showBanner(ui.mobile.sessionExpired, ui.mobile.signInAgain, async () => {
    try {
      await signInNow();
      location.reload();
    } catch (err) {
      console.error("Sign-in failed:", err);
    }
  });
}

/**
 * After painting from the kept index: is it still the one in OneDrive? If
 * not, fetch the new one now and keep it, and offer a refresh — the next
 * launch opens on it either way.
 */
async function revalidate(keptEtag: string | null): Promise<void> {
  const etag = await currentEtag();
  if (!etag || etag === keptEtag) return;
  const fresh = await loadIndex().catch(() => null);
  if (!fresh) return;
  await keepIndex(fresh, etag);
  // The index is the only thing that changed, and it is in place: counts,
  // covers and month lists. Rebuild the page showing and keep the reader where
  // they are; a reload here would throw away the scroll position and whatever
  // was open. If the rebuild had nothing to work on (no route yet) this is the
  // no-op the first paint can live with.
  setArchive(fresh);
  rerender();
  showToast(ui.mobile.archiveUpdated);
}

let started = false;
/**
 * Whether to open on the kept index. Not when a local server answers — this
 * page opened on the desktop — since its mirror is current and ~34ms away,
 * and that browser often holds no Microsoft session to ask for an eTag with,
 * so a kept copy could never be found stale.
 */
let useKept = true;

/**
 * A launch may send the reader to Microsoft once by itself when the refresh
 * token has gone. The timestamp stops a failing sign-in from bouncing straight
 * back into another redirect on every reload.
 */
const REAUTH_KEY = "mobile-auto-reauth-at";
const REAUTH_COOLDOWN_MS = 10 * 60_000;
/** A launch screen is not a place to wait out a wedged renewal. */
const STARTUP_PROBE_MS = 2500;

function autoReauthAllowed(): boolean {
  const last = Number(sessionStorage.getItem(REAUTH_KEY) ?? 0);
  return !Number.isFinite(last) || Date.now() - last > REAUTH_COOLDOWN_MS;
}

async function start(): Promise<void> {
  // The prep screen sits between the splash and the first painted view. On the
  // phone the splash would otherwise cover the WebView until the archive is
  // ready, which hid the one moment that can tell the reader "getting ready"
  // instead of showing a stale screen or a bare splash.
  if (isNative) {
    const preparing = el<HTMLElement>(`<div class="m-center"></div>`);
    const note = document.createElement("p");
    note.className = "m-note";
    note.textContent = ui.mobile.preparing;
    preparing.append(spinner(), note);
    screens.replaceChildren(preparing);
    void hideSplash();
  }

  /**
   * Ask about the session before the first screen, because the first screen is
   * what used to carry the bad news. A day-old refresh token cannot be renewed
   * silently; a launch that finds out only when a shard fails shows "session
   * expired" beside a screen that was otherwise fine. One redirect, once, is
   * the same sign-in the banner would ask for — without the dead first screen.
   */
  let session: StartupSession = "ok";
  if (isNative) {
    const probe = renewAtStartup().catch((): StartupSession => "unreachable");
    const budget = new Promise<StartupSession>((resolve) => setTimeout(() => resolve("unreachable"), STARTUP_PROBE_MS));
    session = await Promise.race([probe, budget]);
    if (session === "ok") sessionStorage.removeItem(REAUTH_KEY);
    if (session === "sign-in" && autoReauthAllowed()) {
      sessionStorage.setItem(REAUTH_KEY, String(Date.now()));
      await signInRedirect();
      return;
    }
    if (session === "unreachable") {
      /**
       * The prep screen is not a place to wait out a renewal iframe that may sit
       * on its monitor window for a quarter of a minute. Paint from the kept
       * copy, but keep listening: if the answer that arrives late is "sign in",
       * that is still the first discovery of an expired session, and the launch
       * redirects then rather than leaving the reader on a dead screen until a
       * thumbnail times out.
       */
      void probe.then((late) => {
        if (late === "ok") {
          sessionStorage.removeItem(REAUTH_KEY);
          return;
        }
        if (late === "sign-in" && autoReauthAllowed()) {
          sessionStorage.setItem(REAUTH_KEY, String(Date.now()));
          void signInRedirect();
        }
      });
    }
  }

  const kept = useKept ? await keptIndex() : null;
  if (kept) {
    // Open on the kept copy — see cache.ts. The translations are read from
    // their own kept copy, with no network: a Chinese reader's first screen is
    // in Chinese, and a slow link cannot hold it up. The fresh copy is fetched
    // in the background for the next launch.
    await applyTranslationsKeptLocal().catch(() => {});
    // The fresh index translation in the background, then the caption files it
    // says are missing — neither delays the first screen.
    void refreshTranslations().then(fillMonthTranslations);
    setArchive(kept.index);
    void revalidate(kept.etag);
    // The kept copy opens without asking Microsoft anything, so a lost sign-in
    // would otherwise show only as pictures that never arrive and a map that
    // says there are no places. The native start already asked; a browser still
    // asks here, since it paints before any probe.
    if (session === "sign-in") showSessionBanner();
    else if (!isNative) {
      void getActiveAccount().then((account) => {
        if (!account) showSessionBanner();
      });
    }
  } else {
    // A cold start has nothing to paint from: the token, the index and the
    // eTag all have to cross the link first, and every one of them used to be
    // able to wait forever — a wedged silent acquisition or a stalled fetch
    // held a bare spinner with no words for a measured minute-plus (the
    // cold-start item, 2026-10-17). Each step is bounded now (msAuth.ts,
    // graphHttp.ts); the counter below is what says the app is alive while
    // they run.
    const view = el<HTMLElement>(`<div class="m-center"></div>`);
    const status = document.createElement("p");
    status.className = "m-note";
    view.append(spinner(), status);
    screens.replaceChildren(view);
    const began = Date.now();
    const tick = setInterval(() => {
      status.textContent = ui.mobile.loadingArchive(Math.round((Date.now() - began) / 1000));
    }, 1000);
    status.textContent = ui.mobile.loadingArchive(0);
    try {
      // The eTag alongside, not after: it is what the next launch compares
      // against, and asking once the index has landed would add a round trip.
      // Translations stay local-only here — the kept path below shows why the
      // network half must not hold the first screen — and the fetch that
      // fills them runs behind the paint instead, captions after it.
      const [index, , etag] = await Promise.all([loadIndex(), applyTranslationsKeptLocal().catch(() => {}), currentEtag()]);
      setArchive(index);
      void keepIndex(index, etag);
      void refreshTranslations().then(fillMonthTranslations);
    } catch (err) {
      if (err instanceof SignInRequiredError) {
        signInScreen();
        return;
      }
      failedScreen(ui.app.failedToLoad((err as Error).message));
      return;
    } finally {
      clearInterval(tick);
    }
  }
  if (started) return;
  started = true;
  screens.replaceChildren();
  document.title = ui.app.title;
  startRouter({ routes: ROUTES, host: screens, onTab: buildTabs() });
  // The launch screen has been up since process start; it goes away now that
  // there is a screen behind it. A no-op outside the installed app.
  void hideSplash();
}

async function main(): Promise<void> {
  // A redirect sign-in lands on /auth.html, which serves the bridge page
  // (auth/main.ts); this call is the safety net for a load that reaches the
  // app with an auth response instead — handleRedirectPromise() consumes it
  // when there is one and does nothing on an ordinary load.
  await completeRedirect().catch((err) => console.error("Sign-in could not be completed:", err));
  // Once an /auth arrival is handled, be at the root again — a cancelled
  // sign-in lands on the sign-in screen, not on a leftover path.
  if (location.pathname.startsWith("/auth")) history.replaceState(null, "", "/");
  void keepSignInAcrossLaunches();
  // Photographs this phone already holds are served from it. Only when the
  // reader has allowed it in Settings; nothing is asked for here.
  void initDevicePhotos();
  // The copy the first screen painted from is what search asks for when it
  // cannot reach anything else. Only chosen below, once it is known whether a
  // job server answers: forcing the kept copy unconditionally is what left a
  // remote phone with an empty search box — the kept copy is only filled on the
  // Graph path, which a server-backed reader never takes.
  setIndexFallback(async () => (await keptIndex().catch(() => null))?.index ?? null);
  initBackButton();
  followThemeInSystemBars();
  window.addEventListener("signin-required", showSessionBanner);
  // The screenshot descriptions, opened in the background if this session holds
  // the passphrase. The phone asks for it in Settings; until then this does
  // nothing at all — it never even fetches the file.
  void ensureScreenCaptions();

  // The shared-password gate, the same one the desktop page uses. It is a
  // no-op inside the native app (no job server, so nothing is gated) and on
  // the server's own loopback; it is what makes `/mobile/` usable from a
  // phone when the archive is exposed.
  //
  // **Before the health check**, not merely before `start`. It used to sit
  // after it, so the first visit asked `/health` with no cookie, got 401, and
  // concluded there was no server: thumbnails stayed on the Graph source and
  // the kept-index path ran, which is what produced "session expired" and
  // pictures that only appeared after a refresh (the refresh had the cookie).
  await requireAccess();

  // In a browser, the same two questions the desktop asks first, together: is
  // there a server to restore settings from, and to take thumbnails from.
  // The installed app skips both — its WebView is served from
  // https://archive.local, and a request to http://127.0.0.1 is mixed content
  // it may not make at all.
  if (!isNative) {
    const [restored, health] = await Promise.all([restorePrefs(), checkHealth()]);
    if (restored.theme) showTheme(readTheme());
    if (health?.ok) {
      setThumbnailSource(localServerSource);
      useKept = false;
    } else {
      // No server: OneDrive (or the kept copy) is all there is, and search
      // reads its 6.5MB through the kept copy rather than over Graph.
      setSearchIndexSource(loadSearchKept);
    }
  } else {
    // The installed app has no job server either.
    setSearchIndexSource(loadSearchKept);
  }

  // Load first and ask second, as the desktop does: no account is not the same
  // as nothing to read, since a signed-in local server serves the whole
  // archive. `start` shows the sign-in screen only when loading needs it.
  await start();

  // Background work, after the first screen is on. Only on the Graph path:
  // when a local server answered (this page opened on the desktop) the mirror
  // is already local and current, and there is no Microsoft session here to
  // list OneDrive with.
  if (started && useKept) {
    void syncAndRefresh();
    // The search index, kept before anyone asks for it — see
    // ensureSearchKept. Without it, Search only ever fetched on first use, so
    // a reader who had never opened that tab was asked to sign in again even
    // when the session was fine.
    void ensureSearchKept();
    startAutoCache(allMonths());
    // And again whenever the app comes back or the network does, since a
    // backgrounded WebView stops the pass it started.
    initOfflineResume();
  }
}

main().catch((err) => {
  console.error(err);
  failedScreen(ui.app.failedToStart((err as Error).message));
});
