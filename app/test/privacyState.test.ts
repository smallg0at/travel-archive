import { describe, expect, it, vi } from "vitest";

vi.mock("../src/contentLang", () => ({
  contentLanguage: () => "en",
  onContentLanguageApplied: () => () => {},
}));
import type { ScreensStatus } from "../src/backend";
import { ScreenCryptoError } from "../src/screenCrypto";
import type { ScreenCaptionsState } from "../src/screenCaptions";
import {
  appStateKind,
  deriveReadingPresentation,
  deriveScreensWriteState,
  inactivePresets,
  keyOutcomeForCode,
  localServiceSelected,
  nextOutdatedKey,
  REDACTION_PRESET_IDS,
  redactionRowParts,
  validateRegexInput,
  validateTermInput,
} from "../src/privacyState";
import { en } from "../src/i18n/en";
import { zhHans } from "../src/i18n/zh-Hans";

const mismatch = new ScreenCryptoError("passphrase-mismatch", "wrong", { wants: "AAAA", derives: "BBBB" });
const damaged = new ScreenCryptoError("descriptions-damaged", "damaged");
const tooShort = new ScreenCryptoError("passphrase-too-short", "short", { min: 12 });

function server(overrides: Partial<ScreensStatus> = {}): ScreensStatus {
  return { provider: "lmstudio", hasKey: false, canStore: true, running: false, ...overrides };
}

describe("reading presentation", () => {
  const base = (state: ScreenCaptionsState, outdatedKey = false) =>
    deriveReadingPresentation({ state, count: 3, outdatedKey });

  it("treats idle and locked as Locked, and loading as Loading", () => {
    expect(base({ status: "idle" }).kind).toBe("locked");
    expect(base({ status: "locked" }).kind).toBe("locked");
    expect(base({ status: "loading" }).kind).toBe("loading");
  });

  it("shows the count when descriptions are open", () => {
    expect(base({ status: "ready", entries: {} })).toEqual({ kind: "unlocked", count: 3 });
  });

  it("reports an unavailable connection distinctly", () => {
    expect(base({ status: "unavailable" })).toEqual({ kind: "unavailable" });
  });

  it("shows Passphrase changed only for an outdated saved key", () => {
    expect(base({ status: "failed", error: mismatch }, true)).toEqual({ kind: "outdated" });
    expect(base({ status: "failed", error: mismatch }, false).kind).toBe("error");
    expect(base({ status: "loading" }, true)).toEqual({ kind: "outdated" });
  });

  it("keeps the outdated row through a recovery form validation error", () => {
    expect(base({ status: "failed", error: tooShort }, true)).toEqual({ kind: "outdated" });
  });

  it("never presents a damaged file as Passphrase changed", () => {
    const result = base({ status: "failed", error: damaged }, true);
    expect(result.kind).toBe("error");
    if (result.kind === "error") expect(result.error.code).toBe("descriptions-damaged");
  });

  it("shows typed wrong-phrase and damaged errors as errors without the flag", () => {
    expect(base({ status: "failed", error: mismatch }, false).kind).toBe("error");
    expect(base({ status: "failed", error: damaged }, false).kind).toBe("error");
  });
});

describe("outdated saved-key transition", () => {
  it("turns on only after an automatic open with a mismatch", () => {
    expect(nextOutdatedKey(false, "auto-open", "passphrase-mismatch")).toBe(true);
    expect(nextOutdatedKey(false, "typed-unlock", "passphrase-mismatch")).toBe(false);
  });

  it("keeps the outdated row while recovery typed submissions keep failing", () => {
    expect(nextOutdatedKey(true, "typed-unlock", "passphrase-mismatch")).toBe(true);
    expect(nextOutdatedKey(true, "typed-unlock", "error")).toBe(true);
  });

  it("clears on success, Forget, locked and unavailable", () => {
    expect(nextOutdatedKey(true, "typed-unlock", "unlocked")).toBe(false);
    expect(nextOutdatedKey(true, "auto-open", "unlocked")).toBe(false);
    expect(nextOutdatedKey(true, "forget", "passphrase-mismatch")).toBe(false);
    expect(nextOutdatedKey(true, "auto-open", "locked")).toBe(false);
    expect(nextOutdatedKey(true, "auto-open", "unavailable")).toBe(false);
  });

  it("never sets or keeps it for a damaged file, and auto errors clear it", () => {
    expect(nextOutdatedKey(false, "auto-open", "descriptions-damaged")).toBe(false);
    expect(nextOutdatedKey(true, "typed-unlock", "descriptions-damaged")).toBe(false);
    expect(nextOutdatedKey(true, "auto-open", "error")).toBe(false);
  });

  it("maps existing screen error codes without treating other codes as mismatch", () => {
    expect(keyOutcomeForCode("passphrase-mismatch")).toBe("passphrase-mismatch");
    expect(keyOutcomeForCode("descriptions-damaged")).toBe("descriptions-damaged");
    expect(keyOutcomeForCode("passphrase-too-short")).toBe("error");
    expect(keyOutcomeForCode(undefined)).toBe("error");
  });
});

describe("describing new screenshots readiness", () => {
  const state = (input: Parameters<typeof deriveScreensWriteState>[0]) => deriveScreensWriteState(input);

  it("is loading before the server answers and unavailable when it returns null", () => {
    expect(state({ server: null, loaded: false, localServiceSelected: false, deviceKeyReady: false })).toMatchObject({
      readiness: "loading",
      passphrase: "loading",
      action: "none",
      canChangeHere: false,
    });
    expect(state({ server: null, loaded: true, localServiceSelected: false, deviceKeyReady: false })).toMatchObject({
      readiness: "unavailable",
      passphrase: "unavailable",
      action: "none",
    });
  });

  it("reports an unavailable key store and no action", () => {
    expect(
      state({ server: server({ canStore: false }), loaded: true, localServiceSelected: true, deviceKeyReady: true }),
    ).toEqual({
      readiness: "cannotStore",
      passphrase: "notAvailable",
      action: "none",
      canChangeHere: false,
    });
  });

  it("computes each passphrase row state and action", () => {
    expect(
      state({ server: server({ hasKey: true }), loaded: true, localServiceSelected: true, deviceKeyReady: false }),
    ).toEqual({ readiness: "ready", passphrase: "saved", action: "change", canChangeHere: true });

    expect(
      state({ server: server({ hasKey: false }), loaded: true, localServiceSelected: true, deviceKeyReady: true }),
    ).toEqual({ readiness: "deviceOnly", passphrase: "deviceOnly", action: "adopt", canChangeHere: false });

    expect(
      state({ server: server({ hasKey: false }), loaded: true, localServiceSelected: true, deviceKeyReady: false }),
    ).toEqual({ readiness: "setPassphrase", passphrase: "notSet", action: "set", canChangeHere: false });
  });

  it("says there is no local service yet even when a server key exists", () => {
    expect(
      state({ server: server({ hasKey: true }), loaded: true, localServiceSelected: false, deviceKeyReady: false }),
    ).toEqual({ readiness: "noLocalService", passphrase: "saved", action: "change", canChangeHere: true });
  });

  it("requires a usable local provider for the selected screenshot service", () => {
    const local = { id: "lmstudio", scope: "local" as const, hasKey: false, requiresKey: false };
    const requiresKey = { id: "unsloth", scope: "local" as const, hasKey: false, requiresKey: true };
    expect(localServiceSelected("lmstudio", [local])).toBe(true);
    expect(localServiceSelected("lmstudio", [{ ...local, scope: "cloud" as const }])).toBe(false);
    expect(localServiceSelected("unsloth", [requiresKey])).toBe(false);
    expect(localServiceSelected("unsloth", [{ ...requiresKey, hasKey: true }])).toBe(true);
    expect(localServiceSelected(null, [local])).toBe(false);
    expect(localServiceSelected("missing", [local])).toBe(false);
  });
});

describe("allowlist row state and redaction terms", () => {
  it("derives the allowlist subtitle in priority order", () => {
    expect(
      appStateKind({ baseline: "shipped", overlay: "excluded", blockedBy: "com.bad" }),
    ).toBe("blocked");
    expect(appStateKind({ baseline: "shipped", overlay: "excluded" })).toBe("excluded");
    expect(appStateKind({ baseline: "not-shipped", overlay: "included" })).toBe("included");
    expect(appStateKind({ baseline: "shipped", overlay: "none" })).toBe("shipped");
    expect(appStateKind({ baseline: "not-shipped", overlay: "none" })).toBe("notApproved");
  });

  it("trims redaction terms and enforces 3 to 120 characters before sending", () => {
    expect(validateTermInput("  Yuchen Liu  ")).toEqual({ ok: true, value: "Yuchen Liu" });
    expect(validateTermInput("  ab  ")).toEqual({ ok: false, value: "ab", problem: "short" });
    expect(validateTermInput("   ")).toEqual({ ok: false, value: "", problem: "short" });
    const max = "a".repeat(120);
    expect(validateTermInput(max)).toEqual({ ok: true, value: max });
    expect(validateTermInput("a".repeat(121))).toEqual({
      ok: false,
      value: "a".repeat(121),
      problem: "long",
    });
  });

  it("validates regex syntax, emptiness and length before sending", () => {
    expect(validateRegexInput("  ^ID\\d{18}$  ")).toEqual({ ok: true, value: "^ID\\d{18}$" });
    expect(validateRegexInput("   ")).toEqual({ ok: false, value: "", problem: "empty" });
    expect(validateRegexInput("[unclosed")).toEqual({
      ok: false,
      value: "[unclosed",
      problem: "invalid",
    });
    const max = "a".repeat(256);
    expect(validateRegexInput(max)).toEqual({ ok: true, value: max });
    expect(validateRegexInput("a".repeat(257))).toEqual({
      ok: false,
      value: "a".repeat(257),
      problem: "long",
    });
  });
});

describe("redaction rule rows and presets", () => {
  const labels = {
    prefix: (kind: "literal" | "regex" | "preset") =>
      kind === "literal" ? "Text" : kind === "regex" ? "Regex" : "Preset",
    presetName: (id: string) =>
      ({
        passport: "Passport number",
        bank_card: "Bank card number",
        national_id: "National ID number",
        iban: "IBAN",
        booking_reference: "Booking reference",
      })[id] ?? id,
  };

  it("maps literal, regex and preset rows to their type prefix, masked text and count", () => {
    expect(
      redactionRowParts({ kind: "literal", hint: "Yu••••••u", length: 10 }, labels),
    ).toEqual({ kind: "literal", prefix: "Text", text: "Yu••••••u", length: 10 });
    expect(
      redactionRowParts({ kind: "regex", hint: "••••••••••••", length: 42 }, labels),
    ).toEqual({ kind: "regex", prefix: "Regex", text: "••••••••••••", length: 42 });
    expect(
      redactionRowParts(
        { kind: "preset", hint: "Passport number", length: 0, preset: "passport" },
        labels,
      ),
    ).toEqual({ kind: "preset", prefix: "Preset", text: "Passport number", length: null });
    expect(
      redactionRowParts({ kind: "preset", hint: "Unknown preset", length: 0 }, labels),
    ).toEqual({ kind: "preset", prefix: "Preset", text: "Unknown preset", length: null });
  });

  it("lists only inactive presets in server order", () => {
    expect(
      inactivePresets([
        { id: "passport", active: true },
        { id: "bank_card", active: false },
        { id: "national_id", active: false },
        { id: "iban", active: true },
        { id: "booking_reference", active: true },
      ]),
    ).toEqual(["bank_card", "national_id"]);
    expect(inactivePresets([])).toEqual([]);
    expect(inactivePresets(null)).toEqual([]);
  });

  it("keeps the preset id list and localized labels in step in both languages", () => {
    expect([...REDACTION_PRESET_IDS]).toEqual([
      "passport",
      "bank_card",
      "national_id",
      "iban",
      "booking_reference",
    ]);
    expect(Object.keys(en.privacy.terms.presets).sort()).toEqual([...REDACTION_PRESET_IDS].sort());
    expect(Object.keys(zhHans.privacy.terms.presets).sort()).toEqual(
      [...REDACTION_PRESET_IDS].sort(),
    );
    expect(en.privacy.terms.presets.passport).toBe("Passport number");
    expect(zhHans.privacy.terms.presets.passport).toBe("护照号");
    expect(zhHans.privacy.terms.presets.booking_reference).toBe("预订编号");
  });

  it("keeps new privacy copy free of em dashes and replacement characters", () => {
    const copy = [
      en.privacy.terms,
      en.privacy.screens,
      en.privacy.describing,
      zhHans.privacy.terms,
      zhHans.privacy.screens,
      zhHans.privacy.describing,
    ];
    const walk = (value: unknown): string[] => {
      if (typeof value === "string") return [value];
      if (typeof value === "function") return [];
      if (value && typeof value === "object") {
        return Object.values(value).flatMap(walk);
      }
      return [];
    };
    for (const strings of copy.map(walk)) {
      for (const text of strings) {
        expect(text).not.toContain("\u2014");
        expect(text).not.toContain("\uFFFD");
      }
    }
  });
});
