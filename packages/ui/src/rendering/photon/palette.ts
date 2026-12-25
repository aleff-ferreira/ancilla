/**
 * The bridge between the stylesheet's tokens and the shaders. Every hue a shader uses is read from the same custom
 * property the DOM uses, converted once per theme to linear-light sRGB, so light on a canvas and light in CSS are the
 * same light. Without a document (tests, the server) or a colour the canvas cannot parse, the constants below stand in.
 */

export type PhotonTone = "brand" | "cyber" | "ion" | "warn" | "ok" | "danger" | "muted" | "crest" | "core";

export type LinearRgb = readonly [number, number, number];

export interface PhotonPalette {
  readonly dark: boolean;
  readonly tones: Readonly<Record<PhotonTone, LinearRgb>>;
}

const TONE_TOKENS: Readonly<Record<PhotonTone, string>> = {
  brand: "--brand",
  cyber: "--cyber",
  ion: "--ion",
  warn: "--warn",
  ok: "--ok",
  danger: "--danger",
  muted: "--fg-subtle",
  crest: "--orbit-crest",
  core: "--photon-core",
};

/** sRGB bytes, used when the document's own tokens cannot be read. */
const FALLBACK_BYTES: Readonly<Record<"dark" | "light", Readonly<Record<PhotonTone, LinearRgb>>>> = {
  dark: {
    brand: [52, 211, 153],
    cyber: [56, 206, 232],
    ion: [156, 142, 245],
    warn: [242, 178, 72],
    ok: [74, 214, 136],
    danger: [240, 108, 98],
    muted: [136, 156, 152],
    crest: [214, 252, 246],
    core: [255, 255, 255],
  },
  light: {
    brand: [16, 132, 100],
    cyber: [14, 132, 158],
    ion: [108, 92, 212],
    warn: [196, 128, 22],
    ok: [22, 148, 84],
    danger: [206, 54, 48],
    muted: [102, 118, 114],
    crest: [6, 126, 132],
    core: [8, 104, 120],
  },
};

export function srgbToLinear(byte: number): number {
  const c = Math.max(0, Math.min(255, byte)) / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function toLinear([r, g, b]: LinearRgb): LinearRgb {
  return [srgbToLinear(r), srgbToLinear(g), srgbToLinear(b)];
}

export function fallbackPalette(dark: boolean): PhotonPalette {
  const source = FALLBACK_BYTES[dark ? "dark" : "light"];
  const tones = {} as Record<PhotonTone, LinearRgb>;
  for (const tone of Object.keys(source) as PhotonTone[]) tones[tone] = toLinear(source[tone]);
  return { dark, tones };
}

let swatch: CanvasRenderingContext2D | null | undefined;

/** Any CSS colour as sRGB bytes, through a one-pixel canvas; null when this browser cannot tell. */
export function cssColorBytes(color: string): LinearRgb | null {
  if (typeof document === "undefined" || !color) return null;
  try {
    if (swatch === undefined) {
      const canvas = document.createElement("canvas");
      canvas.width = 1;
      canvas.height = 1;
      swatch = canvas.getContext("2d", { willReadFrequently: true });
    }
    if (!swatch || typeof swatch.getImageData !== "function") return null;
    // An unparsable colour leaves fillStyle as it was, so two different priors tell a real black from a refusal.
    swatch.fillStyle = "#010203";
    swatch.fillStyle = color;
    const first = swatch.fillStyle;
    swatch.fillStyle = "#040506";
    swatch.fillStyle = color;
    if (first !== swatch.fillStyle) return null;
    swatch.clearRect(0, 0, 1, 1);
    swatch.fillRect(0, 0, 1, 1);
    const data = swatch.getImageData(0, 0, 1, 1).data;
    return [data[0] ?? 0, data[1] ?? 0, data[2] ?? 0];
  } catch {
    return null;
  }
}

function themeIsDark(): boolean {
  return typeof document === "undefined" || document.documentElement?.getAttribute?.("data-theme") === "dark";
}

let cached: { key: string; palette: PhotonPalette } | null = null;
let watching = false;

function watchTheme(): void {
  if (watching || typeof MutationObserver === "undefined" || typeof document === "undefined") return;
  watching = true;
  new MutationObserver(() => {
    cached = null;
  }).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
}

/** The document's palette, read once per theme. */
export function readPalette(): PhotonPalette {
  const dark = themeIsDark();
  const key = dark ? "dark" : "light";
  if (cached?.key === key) return cached.palette;
  const base = fallbackPalette(dark);
  if (typeof document === "undefined" || typeof getComputedStyle !== "function" || !document.body) return base;
  watchTheme();
  const probe = document.createElement("span");
  if (!probe.style) return base;
  probe.style.display = "none";
  // A contrast theme would give one colour for them all, and that would stay after it is switched off.
  probe.style.forcedColorAdjust = "none";
  document.body.append(probe);
  const tones = { ...base.tones } as Record<PhotonTone, LinearRgb>;
  let read = 0;
  try {
    for (const tone of Object.keys(TONE_TOKENS) as PhotonTone[]) {
      probe.style.color = `var(${TONE_TOKENS[tone]})`;
      const bytes = cssColorBytes(getComputedStyle(probe).color);
      if (bytes) {
        tones[tone] = toLinear(bytes);
        read += 1;
      }
    }
  } finally {
    probe.remove();
  }
  const palette = { dark, tones };
  if (read > 0) cached = { key, palette };
  return palette;
}

/** A linear colour as CSS, for the Canvas2D versions. */
export function linearToCss([r, g, b]: LinearRgb, alpha = 1): string {
  const enc = (c: number) => {
    const v = Math.max(0, Math.min(1, c));
    return Math.round((v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055) * 255);
  };
  const a = Math.max(0, Math.min(1, alpha));
  return `rgba(${enc(r)}, ${enc(g)}, ${enc(b)}, ${a.toFixed(3)})`;
}
