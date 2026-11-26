// Device-code flow (the pipeline's approach) does NOT work from a browser:
// Microsoft's /devicecode and device-code /token endpoints aren't CORS-
// enabled for direct fetch() from a page origin — confirmed live, not just
// theorized (`Access to fetch at '.../devicecode' ... blocked by CORS
// policy`). Authorization Code + PKCE via msal-browser is the flow
// Microsoft actually supports from a browser/webview, and only when the
// app's redirect URI is registered under the "Single-page application"
// platform in Azure AD (that's what makes the token endpoint answer CORS
// preflights) — see README "Photo access" for the registration step, and
// msalConfig.ts for why the redirect URI points at a dedicated bridge page.
import {
  BrowserAuthError,
  InteractionRequiredAuthError,
  PublicClientApplication,
  type AccountInfo,
} from "@azure/msal-browser";
import { msalConfig, SCOPES } from "./msalConfig";

/**
 * MSAL is constructed on **first use**, never on import.
 *
 * `new PublicClientApplication(...)` needs `window.crypto.subtle`, which a
 * browser provides only in a secure context: https, localhost, 127.0.0.1. A
 * family member reading the archive at `http://192.168.x.y:17923` is in none
 * of those, so the constructor throws `crypto_nonexistent`.
 *
 * At module scope that exception is fatal to the whole page: this module is
 * imported statically by `archiveData`, `graphPhoto` and `main`, so the
 * throw happened while the bundle was still evaluating — the shell and its
 * stylesheet rendered and nothing else ever ran, which looks like an empty app
 * rather than an authentication problem.
 *
 * Lazy construction means a remote reader can import this freely and never
 * touch MSAL, because it never calls into it: the job server holds the session
 * and serves the data. On the owner's machine nothing changes but the moment
 * the client is built.
 */
let msalInstance: PublicClientApplication | null = null;

/** The last renewal failure already written to the log — see the catch below. */
let lastRenewalLog: string | null = null;

function msal(): PublicClientApplication {
  if (!msalInstance) msalInstance = new PublicClientApplication(msalConfig);
  return msalInstance;
}

let initPromise: Promise<void> | null = null;
function ensureInitialized(): Promise<void> {
  if (!initPromise) initPromise = msal().initialize();
  return initPromise;
}

export async function getActiveAccount(): Promise<AccountInfo | null> {
  await ensureInitialized();
  return msal().getAllAccounts()[0] ?? null;
}

/**
 * MSAL sets a lock flag (sessionStorage, `msal.*` keys) before opening an
 * interactive popup and clears it once that popup finishes. If a popup gets
 * abandoned instead of completing — closed manually, browser crash, or (as
 * happened here) an earlier misconfigured redirect page that never handed
 * control back — that flag is stuck "on" forever and every future signIn()
 * fails immediately with `interaction_in_progress`, no popup even opens.
 */
function clearStaleInteractionLock(): void {
  for (const key of Object.keys(sessionStorage)) {
    if (key.startsWith("msal.")) sessionStorage.removeItem(key);
  }
}

/**
 * Interactive sign-in. Must be called directly from a user gesture (a click
 * handler) — browsers block popups opened from anywhere else (e.g. from
 * inside an IntersectionObserver callback, which is why photo loading no
 * longer tries to trigger sign-in itself; see graphPhoto.ts's
 * "signin-required" event instead).
 *
 * Popup first, because it keeps the app's state and scroll position. But a
 * popup is not always available: embedded webviews and in-app browsers refuse
 * `window.open` outright, and iOS Safari blocks it in enough situations to
 * matter — which covers the phone, the stated view-only client. MSAL reports
 * that as `popup_window_error`, so treat it as "this browser does not do
 * popups" and navigate the whole tab instead.
 *
 * The redirect lands on the same /auth.html bridge page the popup uses, which is
 * already registered in Azure — see auth/main.ts, which handles both arrivals.
 * A redirect never returns: the promise below is left pending while the tab
 * navigates away.
 */
export async function signIn(): Promise<AccountInfo> {
  await ensureInitialized();

  const popup = async () => (await msal().loginPopup({ scopes: SCOPES })).account;

  try {
    return await popup();
  } catch (err) {
    if (err instanceof BrowserAuthError && err.errorCode === "interaction_in_progress") {
      clearStaleInteractionLock();
      return await popup();
    }
    if (err instanceof BrowserAuthError && err.errorCode === "popup_window_error") {
      await msal().loginRedirect({ scopes: SCOPES });
      return await new Promise<AccountInfo>(() => {});
    }
    throw err;
  }
}

/**
 * Silent renewal failed for a reason signing in again would not fix: a
 * renewal iframe that timed out, a throttled or 5xx token endpoint, no
 * network. Callers report it as a failed load, not as an expired session.
 */
export class TokenRenewalError extends Error {
  constructor(readonly cause: unknown) {
    super("TOKEN_RENEWAL_FAILED");
  }
}

/**
 * How long one silent acquisition may take.
 *
 * MSAL's own monitor window gives the hidden renewal iframe 60 seconds, and a
 * frame that never comes back at all — the WebView case measured on the phone
 * (the cold-start item, 2026-10-17) — holds the caller past that with nothing
 * logged and nothing on screen. 15s is generous for the two round trips an
 * iframe renewal needs, and it turns "forever" into a bounded, retried,
 * *logged* failure: the timeout arrives here with its own name, so the console
 * line says which suspect it was.
 */
const TOKEN_TIMEOUT_MS = 15_000;

/**
 * The loser of the race is handled too — its rejection lands on a no-op by
 * the time it arrives — so an acquisition that fails after we gave up on it
 * never surfaces as an unhandled rejection. And it is not wasted: a token it
 * did manage to fetch is in MSAL's cache, which is what the next attempt reads.
 */
function withTimeout<T>(pending: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      const err = new Error(`silent acquisition did not answer within ${Math.round(ms / 1000)} s`);
      err.name = "TokenTimeout";
      reject(err);
    }, ms);
    pending.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

/**
 * A valid Graph access token via silent renewal — no user gesture needed,
 * works as long as the cached session is still valid. Throws if there's no
 * signed-in account, or if silent renewal fails and interactive sign-in
 * would be required (that has to go back through signIn(), from a click).
 *
 * Anything else silent renewal can fail with — a renewal iframe that timed
 * out, a throttled or 5xx token endpoint, no network — throws
 * `TokenRenewalError` instead, because it is not an expired session and must
 * not be reported as one. Every failure used to arrive as SIGN_IN_REQUIRED,
 * so one unlucky shard or thumbnail told a signed-in reader their session had
 * expired; the owner saw that on the phone.
 */
export async function getAccessToken(): Promise<string> {
  await ensureInitialized();
  const account = msal().getAllAccounts()[0];
  if (!account) throw new Error("SIGN_IN_REQUIRED");

  try {
    const result = await withTimeout(msal().acquireTokenSilent({ scopes: SCOPES, account }), TOKEN_TIMEOUT_MS);
    return result.accessToken;
  } catch (err) {
    // Only these two mean the reader has to sign in again. `interaction_in_
    // progress` is one of them on purpose rather than a transient failure: a
    // stuck lock outlives any number of retries, and the banner's click goes
    // through signIn(), which clears it (clearStaleInteractionLock). Clearing
    // it here instead would pull the rug from under a sign-in that really is
    // open in a popup.
    if (err instanceof InteractionRequiredAuthError) throw new Error("SIGN_IN_REQUIRED");
    if (err instanceof BrowserAuthError && err.errorCode === "interaction_in_progress") {
      throw new Error("SIGN_IN_REQUIRED");
    }
    // The cause is the whole diagnosis: `network_error`, `monitor_window_
    // timeout`, `iframe_closed_error` and `invalid_grant` are all folded into
    // this one "could not renew" by the time it reaches a view, and only the
    // first is a network problem. Without this line the phone's silent
    // renewal failing every time was indistinguishable from a bad connection.
    const e = err as { name?: string; errorCode?: string; subError?: string } | null;
    // One line, formatted. A second argument object reaches the phone's log as
    // the literal text "[object Object]" — Capacitor's console bridge has no
    // room for a structured value — which is how five unreadable lines ended up
    // in logcat for every failed renewal.
    const line = [
      `[msal] silent renewal failed: ${e?.name ?? "Error"}`,
      e?.errorCode ? `code=${e.errorCode}` : null,
      e?.subError ? `subError=${e.subError}` : null,
      err instanceof Error ? `message=${err.message}` : `value=${String(err)}`,
      err instanceof Error && err.cause instanceof Error ? `cause=${err.cause.message}` : null,
    ]
      .filter(Boolean)
      .join(" ");
    // Once per distinct failure: a renewal that fails on every attempt in one
    // session is one fact, not five.
    if (line !== lastRenewalLog) {
      lastRenewalLog = line;
      console.error(line);
    }
    throw new TokenRenewalError(err);
  }
}

/**
 * What a launch learns about the session before it paints.
 *
 * The phone's refresh token lasts a day, so the first launch after a break
 * finds an account but no usable token. Reporting that as "your session
 * expired" and waiting for a tap is a poor first screen: the app already knows
 * the answer, and the sign-in it would ask for is the same one it can start
 * itself. So a launch asks once, retries a transient failure once, and reports
 * which of the three states it is in rather than throwing.
 */
export type StartupSession = "ok" | "sign-in" | "unreachable";

/** Startup cannot afford the runtime budget: three attempts at 15 s each is a
 *  blank launch screen. Two attempts at four seconds cover an iframe round trip
 *  and still leave the prep screen moving. */
const STARTUP_ATTEMPT_MS = 4_500;

/**
 * Whether an acquisition failure means "this token is gone", as opposed to
 * "the network or the token endpoint is having a moment".
 *
 * The phone taught this one: a dead refresh token in the WebView does not
 * arrive as `InteractionRequiredAuthError`, it arrives as a bridge timeout
 * (`code=timed_out subError=redirect_bridge_timeout`) after the hidden iframe
 * gives up. Waiting for the textbook error therefore turned an expired session
 * into "could not renew", and the reader got a banner instead of a sign-in.
 */
function looksLikeExpiry(err: unknown): boolean {
  const e = err as { name?: string; errorCode?: string; subError?: string } | null;
  if (e?.name === "InteractionRequiredAuthError") return true;
  // Our own budget expiring is this file's timeout, not MSAL's: when both the
  // cached attempt and the forced one hang, the refresh token is the suspect,
  // and the interactive page is the only thing that can settle it.
  if (e?.name === "TokenTimeout") return true;
  const code = e?.errorCode ?? "";
  if (code === "interaction_required" || code === "login_required" || code === "consent_required") return true;
  if (code === "invalid_grant" || e?.subError === "invalid_grant") return true;
  // Measured on the phone: the bridge gives up rather than reporting the grant.
  if (code === "timed_out") return true;
  return false;
}

export async function renewAtStartup(): Promise<StartupSession> {
  await ensureInitialized();
  const account = msal().getAllAccounts()[0];
  if (!account) return "sign-in";
  // No point sending the reader to a sign-in page that cannot load.
  if (typeof navigator !== "undefined" && navigator.onLine === false) return "unreachable";

  let last: unknown = null;
  for (const forceRefresh of [false, true]) {
    try {
      const result = await withTimeout(
        msal().acquireTokenSilent({ scopes: SCOPES, account, forceRefresh }),
        STARTUP_ATTEMPT_MS,
      );
      if (result?.accessToken) return "ok";
    } catch (err) {
      last = err;
    }
  }
  return looksLikeExpiry(last) ? "sign-in" : "unreachable";
}

/**
 * Sign-in for the native app, where a popup can never work: Capacitor's
 * WebView has no second window to open, so `window.open` either fails or
 * replaces the app itself, and MSAL's popup handoff has nothing to hand back
 * to. The whole WebView goes to Microsoft instead and returns through the
 * /auth.html bridge. Never resolves — the page navigates away.
 */
export async function signInRedirect(): Promise<void> {
  await ensureInitialized();
  await msal().loginRedirect({ scopes: SCOPES });
}

/**
 * Finishes a redirect sign-in, if this page load is the return from one.
 *
 * The bridge page (auth/main.ts) handles the response itself, but MSAL may
 * instead carry it on to the page that started the login — by default it
 * navigates back there — and then it is this page that must process it, or
 * the sign-in is silently dropped. Calling this on a page with nothing to
 * finish does nothing.
 */
export async function completeRedirect(): Promise<void> {
  await ensureInitialized();
  await msal().handleRedirectPromise();
}
