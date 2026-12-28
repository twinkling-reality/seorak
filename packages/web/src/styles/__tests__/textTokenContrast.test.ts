import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

type Rgb = readonly [number, number, number];

const css = readFileSync(
  fileURLToPath(new URL('../../app.css', import.meta.url)),
  'utf8',
);

function declarations(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = css.match(new RegExp(`${escaped}\\s*\\{([\\s\\S]*?)\\}`));
  if (!match) throw new Error(`Missing ${selector} declarations`);
  return match[1];
}

function rawToken(block: string, token: string): string {
  const match = block.match(new RegExp(`--${token}:\\s*([^;]+);`, 'i'));
  if (!match) throw new Error(`Missing token --${token}`);
  return match[1].trim();
}

function resolveColor(block: string, token: string, background?: Rgb, depth = 0): Rgb {
  if (depth > 6) throw new Error(`Cyclic var reference for --${token}`);
  const value = rawToken(block, token);

  const varRef = value.match(/^var\(--([a-z0-9-]+)\)$/i);
  if (varRef) {
    return resolveColor(block, varRef[1], background, depth + 1);
  }

  const hexMatch = value.match(/^#([0-9a-f]{6})$/i);
  if (hexMatch) {
    return [
      Number.parseInt(hexMatch[1].slice(0, 2), 16),
      Number.parseInt(hexMatch[1].slice(2, 4), 16),
      Number.parseInt(hexMatch[1].slice(4, 6), 16),
    ];
  }

  const rgbaMatch = value.match(
    /^rgba\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*([\d.]+)\s*\)$/i,
  );
  if (rgbaMatch && background) {
    const fg: Rgb = [Number(rgbaMatch[1]), Number(rgbaMatch[2]), Number(rgbaMatch[3])];
    const alpha = Number(rgbaMatch[4]);
    return fg.map(
      (channel, index) => channel * alpha + background[index] * (1 - alpha),
    ) as unknown as Rgb;
  }

  throw new Error(`Unsupported color syntax for --${token}: ${value}`);
}

function relativeLuminance(rgb: Rgb): number {
  const [red, green, blue] = rgb.map((channel) => {
    const value = channel / 255;
    return value <= 0.04045
      ? value / 12.92
      : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

function contrast(a: Rgb, b: Rgb): number {
  const lighter = Math.max(relativeLuminance(a), relativeLuminance(b));
  const darker = Math.min(relativeLuminance(a), relativeLuminance(b));
  return (lighter + 0.05) / (darker + 0.05);
}

describe('text token contrast', () => {
  it.each([
    ['light', ':root'],
    ['dark', "[data-theme='dark']"],
  ] as const)('%s --soft and --ink-tertiary clear WCAG AA against canvas and surface-1', (_theme, selector) => {
    const block = declarations(selector);
    const canvas = resolveColor(block, 'page-bg');
    const surface1 = resolveColor(block, 'surface-1');
    const softOnCanvas = resolveColor(block, 'soft', canvas);
    const softOnSurface = resolveColor(block, 'soft', surface1);
    const secondaryOnSurface = resolveColor(block, 'ink-secondary', surface1);

    expect(contrast(softOnCanvas, canvas)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(softOnSurface, surface1)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(secondaryOnSurface, surface1)).toBeGreaterThanOrEqual(4.5);
  });
});
