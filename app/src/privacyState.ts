/**
 * Presentation-only state for Privacy settings.
 *
 * Nothing here encrypts, stores keys or decides policy: the server owns the
 * policy, and `screenCaptions`/`screenKey` own the reading state. This module
 * just turns those facts into the one state a card can paint, so the rules
 * stay testable without a DOM.
 */
import type {
  ConfigStatus,
  MaskedTerm,
  ProviderOption,
  RedactionPresetId,
  RedactionRuleKind,
} from "@travel-archive/shared";
import type { ObservedApp, ScreensStatus } from "./backend";
import type { ScreenCaptionsState } from "./screenCaptions";
import type { ScreenCryptoError } from "./screenCrypto";

/** What the reading card says about this device, derived from existing state. */
export type ReadingPresentation =
  | { kind: "loading" }
  | { kind: "locked" }
  | { kind: "unlocked"; count: number }
  | { kind: "outdated" }
  | { kind: "unavailable" }
  | { kind: "error"; error: ScreenCryptoError };

export interface ReadingPresentationInput {
  state: ScreenCaptionsState;
  count: number;
  outdatedKey: boolean;
}

/**
 * The reading card's one visible status.
 *
 * `outdated` only when a saved-key automatic open failed with the existing
 * `passphrase-mismatch`; a wrong typed phrase is an ordinary error and a
 * damaged file is never presented as "Passphrase changed".
 */
export function deriveReadingPresentation({
  state,
  count,
  outdatedKey,
}: ReadingPresentationInput): ReadingPresentation {
  switch (state.status) {
    case "unavailable":
      return { kind: "unavailable" };
    case "ready":
      return { kind: "unlocked", count };
    case "failed":
      if (outdatedKey && state.error.code !== "descriptions-damaged") return { kind: "outdated" };
      return { kind: "error", error: state.error };
    case "loading":
      return outdatedKey ? { kind: "outdated" } : { kind: "loading" };
    case "idle":
    case "locked":
    default:
      // After Forget the module returns to `idle`; it reads as locked, not as
      // a spinner waiting on a request that is not running.
      return { kind: "locked" };
  }
}

export type KeyEvent = "auto-open" | "typed-unlock" | "forget";
export type KeyOutcome =
  | "unlocked"
  | "passphrase-mismatch"
  | "descriptions-damaged"
  | "locked"
  | "unavailable"
  | "error";

/** Map an existing screen error code onto the small outcome table. */
export function keyOutcomeForCode(code: string | undefined): KeyOutcome {
  if (code === "passphrase-mismatch") return "passphrase-mismatch";
  if (code === "descriptions-damaged") return "descriptions-damaged";
  return "error";
}

/**
 * Whether the saved passphrase should now be presented as outdated.
 *
 * This is a transition table, not a stored status: only an automatic open
 * with a saved key that gets `passphrase-mismatch` turns it on. A failed typed
 * submission never turns it on (and keeps it on while recovering), while a
 * successful open, Forget, locked/no-key or a damaged file turns it off.
 */
export function nextOutdatedKey(current: boolean, event: KeyEvent, outcome: KeyOutcome): boolean {
  if (event === "forget") return false;
  switch (outcome) {
    case "unlocked":
    case "locked":
    case "unavailable":
    case "descriptions-damaged":
      return false;
    case "passphrase-mismatch":
      return event === "auto-open" ? true : current;
    default:
      return event === "auto-open" ? false : current;
  }
}

/** The writing card's computed readiness and its single passphrase row. */
export type WriteReadiness =
  | "loading"
  | "unavailable"
  | "ready"
  | "noLocalService"
  | "setPassphrase"
  | "deviceOnly"
  | "cannotStore";
export type PassphraseRowValue = "loading" | "unavailable" | "saved" | "deviceOnly" | "notSet" | "notAvailable";
export type PassphraseRowAction = "none" | "change" | "adopt" | "set";

export interface ScreensWriteState {
  readiness: WriteReadiness;
  passphrase: PassphraseRowValue;
  action: PassphraseRowAction;
  /** The writer-side capability: server has a key and its key store can keep one. */
  canChangeHere: boolean;
}

export interface ScreensWriteInput {
  server: ScreensStatus | null;
  /** False while the first `screensStatus()` answer is still in flight. */
  loaded: boolean;
  localServiceSelected: boolean;
  /** This device holds a passphrase that opens the existing descriptions. */
  deviceKeyReady: boolean;
}

export function deriveScreensWriteState({
  server,
  loaded,
  localServiceSelected,
  deviceKeyReady,
}: ScreensWriteInput): ScreensWriteState {
  if (!server) {
    return loaded
      ? { readiness: "unavailable", passphrase: "unavailable", action: "none", canChangeHere: false }
      : { readiness: "loading", passphrase: "loading", action: "none", canChangeHere: false };
  }
  if (!server.canStore) {
    return { readiness: "cannotStore", passphrase: "notAvailable", action: "none", canChangeHere: false };
  }
  const hasKey = server.hasKey;
  const passphrase: PassphraseRowValue = hasKey ? "saved" : deviceKeyReady ? "deviceOnly" : "notSet";
  const action: PassphraseRowAction = hasKey ? "change" : deviceKeyReady ? "adopt" : "set";
  const readiness: WriteReadiness = !localServiceSelected
    ? "noLocalService"
    : hasKey
      ? "ready"
      : deviceKeyReady
        ? "deviceOnly"
        : "setPassphrase";
  return { readiness, passphrase, action, canChangeHere: hasKey && server.canStore };
}

type LocalProviderInfo = Pick<ProviderOption, "id" | "scope" | "hasKey" | "requiresKey">;

/**
 * Whether `SCREENSHOT_PROVIDER` names a usable local service. Same rule as the
 * shared provider chooser (`usableAsIs`): a local service is ready without a
 * key unless it explicitly requires one.
 */
export function localServiceSelected(
  providerId: string | null | undefined,
  providers: readonly LocalProviderInfo[] | null | undefined,
): boolean {
  if (!providerId) return false;
  const option = (providers ?? []).find((provider) => provider.id === providerId);
  if (!option || option.scope !== "local") return false;
  return option.hasKey || !option.requiresKey;
}

export function localServiceSelectedFromConfig(
  config: Pick<ConfigStatus, "screenshotProvider" | "providers"> | null,
): boolean {
  return localServiceSelected(config?.screenshotProvider, config?.providers);
}

export type AppStateKind = "blocked" | "excluded" | "included" | "shipped" | "notApproved";

/** Why an observed screenshot app is allowed or not, in priority order. */
export function appStateKind(app: Pick<ObservedApp, "baseline" | "overlay" | "blockedBy">): AppStateKind {
  if (app.blockedBy) return "blocked";
  if (app.overlay === "excluded") return "excluded";
  if (app.overlay === "included") return "included";
  return app.baseline === "shipped" ? "shipped" : "notApproved";
}

export const TERM_MIN_CHARS = 3;
export const TERM_MAX_CHARS = 120;
export type TermProblem = "short" | "long";

/** Trim and check a redaction term before it leaves the page. */
export function validateTermInput(
  raw: string,
): { ok: true; value: string } | { ok: false; value: string; problem: TermProblem } {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (value.length < TERM_MIN_CHARS) return { ok: false, value, problem: "short" };
  if (value.length > TERM_MAX_CHARS) return { ok: false, value, problem: "long" };
  return { ok: true, value };
}

export const REGEX_MAX_CHARS = 256;
export type RegexProblem = "empty" | "long" | "invalid";

/**
 * Trim and validate a redaction regular expression before sending it.
 *
 * The server compiles with the case-insensitive flag too, so a pattern that
 * passes here is one the server can compile; raw patterns never come back.
 */
export function validateRegexInput(
  raw: string,
): { ok: true; value: string } | { ok: false; value: string; problem: RegexProblem } {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value) return { ok: false, value, problem: "empty" };
  if (value.length > REGEX_MAX_CHARS) return { ok: false, value, problem: "long" };
  try {
    new RegExp(value, "i");
  } catch {
    return { ok: false, value, problem: "invalid" };
  }
  return { ok: true, value };
}

/** The five built-in preset ids, in the server's display order. */
export const REDACTION_PRESET_IDS = [
  "passport",
  "bank_card",
  "national_id",
  "iban",
  "booking_reference",
] as const satisfies readonly RedactionPresetId[];

export interface RedactionRowLabels {
  prefix(kind: RedactionRuleKind): string;
  presetName(id: RedactionPresetId): string;
}

export interface RedactionRowParts {
  kind: RedactionRuleKind;
  prefix: string;
  text: string;
  /** Character count shown beside literal/regex rows; presets omit it. */
  length: number | null;
}

/** What one masked rule row shows: type prefix, masked/localized text, and count. */
export function redactionRowParts(
  term: Pick<MaskedTerm, "kind" | "hint" | "length" | "preset">,
  labels: RedactionRowLabels,
): RedactionRowParts {
  if (term.kind === "preset") {
    return {
      kind: "preset",
      prefix: labels.prefix("preset"),
      text: term.preset ? labels.presetName(term.preset) : term.hint,
      length: null,
    };
  }
  return {
    kind: term.kind === "regex" ? "regex" : "literal",
    prefix: labels.prefix(term.kind === "regex" ? "regex" : "literal"),
    text: term.hint,
    length: term.length,
  };
}

/** Presets currently turned off, in the server's display order. */
export function inactivePresets(
  presets: readonly { id: RedactionPresetId; active: boolean }[] | null | undefined,
): RedactionPresetId[] {
  return (presets ?? []).filter((preset) => !preset.active).map((preset) => preset.id);
}
