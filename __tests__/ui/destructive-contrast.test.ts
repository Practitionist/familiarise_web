import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

const css = readFileSync(join(process.cwd(), "app/globals.css"), "utf8");
const light = css.slice(css.indexOf(":root"), css.indexOf(".dark {"));
const WHITE = [255, 255, 255];

function token(name: string): number[] {
  const m = light.match(
    new RegExp(`--${name}: ([\\d.]+) ([\\d.]+)% ([\\d.]+)%`),
  );
  if (!m) throw new Error(`no --${name}`);
  const [h, s, l] = [Number(m[1]), Number(m[2]) / 100, Number(m[3]) / 100];
  return [0, 8, 4].map((n) => {
    const k = (n + h / 30) % 12;
    const a = s * Math.min(l, 1 - l);
    return 255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)));
  });
}

function luminance(rgb: number[]) {
  const [r, g, b] = rgb.map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: number[], b: number[]) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

describe("light-theme destructive red", () => {
  const red = token("destructive");
  const label = token("destructive-foreground");
  const tint = (alpha: number) => red.map((v) => v * alpha + 255 * (1 - alpha));

  it("carries button text at rest and on hover", () => {
    expect(contrast(label, red)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(label, tint(0.9))).toBeGreaterThanOrEqual(4.5);
  });

  it("reads as text on white and on its own pale tint", () => {
    expect(contrast(red, WHITE)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(red, tint(0.1))).toBeGreaterThanOrEqual(4.5);
  });
});
