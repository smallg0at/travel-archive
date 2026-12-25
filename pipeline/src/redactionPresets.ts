import type { RedactionPresetId, SensitiveKind } from "@travel-archive/shared";

/**
 * Named built-in identifier detectors used by redaction. They stay active by
 * default; a personal list can turn any one off without editing JSON.
 */

export interface PresetPattern {
  kind: SensitiveKind;
  re: RegExp;
  context?: RegExp;
  accept?: (match: string) => boolean;
}

export interface RedactionPresetDefinition {
  id: RedactionPresetId;
  label: string;
  pattern: PresetPattern;
}

const DATE_SHAPED = /^\s*\d{1,4}[.\-/]\s*\d{1,4}([.\-/]\s*\d{1,4})?(\s+\d{1,2}[:.]\d{2})?\s*$/;

export function luhnValid(digits: string): boolean {
  const d = digits.replace(/\D/g, "");
  if (d.length < 13 || d.length > 19) return false;
  let sum = 0;
  let double = false;
  for (let i = d.length - 1; i >= 0; i--) {
    let n = d.charCodeAt(i) - 48;
    if (double) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    double = !double;
  }
  return sum % 10 === 0;
}

/** Chinese resident ID: 17 digits plus a checksum digit or X, weighted mod 11. */
export function chineseIdValid(id: string): boolean {
  const weights = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
  const check = "10X98765432";
  if (!/^\d{17}[\dX]$/i.test(id)) return false;
  let sum = 0;
  for (let i = 0; i < 17; i++) sum += (id.charCodeAt(i) - 48) * weights[i];
  return check[sum % 11] === id[17].toUpperCase();
}

/** The order is also the order of preset controls and masked rows. */
export const REDACTION_PRESETS: readonly RedactionPresetDefinition[] = [
  {
    id: "passport",
    label: "Passport number",
    pattern: {
      kind: "passport_or_id",
      re: /\b[A-Z]{1,2}\d{6,9}\b/g,
      context: /\b(passport|identity card|id no|id number|document no|nationality)\b|护照/i,
    },
  },
  {
    id: "bank_card",
    label: "Bank card number",
    pattern: {
      kind: "card_number",
      re: /\b(?:\d[ -]?){13,19}\b/g,
      accept: luhnValid,
    },
  },
  {
    id: "national_id",
    label: "National ID number",
    pattern: {
      kind: "national_id",
      re: /\b\d{17}[\dX]\b/gi,
      accept: chineseIdValid,
    },
  },
  {
    id: "iban",
    label: "IBAN",
    pattern: {
      kind: "iban",
      re: /\b[A-Z]{2}\d{2}[A-Z0-9]{11,30}\b/g,
    },
  },
  {
    id: "booking_reference",
    label: "Booking reference",
    pattern: {
      kind: "booking_reference",
      re: /\b[A-Z0-9]{6}\b/g,
      context: /\b(booking|reference|confirmation|pnr|reservation)\b|订单|订票|预订/i,
    },
  },
];

export const REDACTION_PRESET_IDS: readonly RedactionPresetId[] = REDACTION_PRESETS.map((p) => p.id);

export function isRedactionPresetId(value: unknown): value is RedactionPresetId {
  return typeof value === "string" && (REDACTION_PRESETS as readonly { id: string }[]).some((p) => p.id === value);
}

export const PRESET_DATE_SHAPED = DATE_SHAPED;
