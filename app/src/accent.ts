/**
 * Text colour that stays readable on the Windows accent colour.
 *
 * `--accent` follows the system accent on desktop, and the user can pick
 * anything from near-black to bright yellow. A fixed white label vanishes on
 * the light accents. Relative luminance decides between white and black, with
 * the threshold chosen so Fluent's own blues (light #0078d4, dark #2899f5)
 * keep their white labels while yellow, light cyan and similar bright accents
 * switch to black.
 */

export type AccentForeground = "#000000" | "#ffffff";

function channel(value: number): number {
  const s = value / 255;
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

function parseColor(color: string): [number, number, number] | null {
  const text = color.trim().toLowerCase();
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/.exec(text);
  if (hex) {
    const raw = hex[1];
    const full = raw.length === 3 ? raw.replace(/./g, (c) => c + c) : raw;
    return [parseInt(full.slice(0, 2), 16), parseInt(full.slice(2, 4), 16), parseInt(full.slice(4, 6), 16)];
  }
  const rgb = /^rgba?\(\s*([\d.]+)\s*[, ]\s*([\d.]+)\s*[, ]\s*([\d.]+)(?:\s*[,/]\s*[\d.]+%?)?\s*\)$/.exec(text);
  if (rgb) {
    const parts = [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])];
    if (parts.every((n) => Number.isFinite(n) && n >= 0 && n <= 255)) {
      return parts as [number, number, number];
    }
  }
  return null;
}

/** Luminance above which black text beats white on an accent fill. */
const DARK_TEXT_THRESHOLD = 0.32;

export function accentForeground(color: string | null | undefined): AccentForeground {
  if (!color) return "#ffffff";
  const rgb = parseColor(color);
  if (!rgb) return "#ffffff";
  const luminance = 0.2126 * channel(rgb[0]) + 0.7152 * channel(rgb[1]) + 0.0722 * channel(rgb[2]);
  return luminance > DARK_TEXT_THRESHOLD ? "#000000" : "#ffffff";
}
