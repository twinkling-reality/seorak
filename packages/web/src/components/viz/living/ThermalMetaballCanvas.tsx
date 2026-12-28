import { useEffect, useRef, useState } from 'react';
import styles from './ThermalMetaballCanvas.module.css';

export interface ThermalLobe {
  /** Angle in radians (0 = 3 o'clock, -PI/2 = 12 o'clock). */
  angleRad: number;
  /** Normalized radial reach in [0, 1]. */
  radiusNorm: number;
  /** Weight / heat intensity in [0, 1]. */
  intensity: number;
}

interface ThermalMetaballCanvasProps {
  lobes: ReadonlyArray<ThermalLobe>;
  /** Index of currently hovered/active lobe for localized heat boost. */
  activeIndex?: number | null;
  /** Rendered CSS size in px (canvas scales cleanly to devicePixelRatio). */
  size?: number;
  /** Warm center glow strength in [0, 1]. */
  coreStrength?: number;
  className?: string;
}

interface ColorStop {
  t: number;
  r: number;
  g: number;
  b: number;
  a: number;
}

/**
 * Cohesive Glacial Sky optical mineral isoline ramp matching HourHeatmap:
 * translucent mist fringe -> pale glacial blue -> luminous sky ->
 * deep mineral cerulean -> luminous cyan-ice core.
 */
const LIGHT_STOPS: ReadonlyArray<ColorStop> = [
  { t: 0.0, r: 186, g: 230, b: 253, a: 0 },
  { t: 0.14, r: 186, g: 230, b: 253, a: 0 },
  { t: 0.24, r: 147, g: 215, b: 252, a: 118 },
  { t: 0.38, r: 56, g: 189, b: 248, a: 192 },
  { t: 0.56, r: 14, g: 165, b: 233, a: 224 },
  { t: 0.74, r: 2, g: 132, b: 199, a: 238 },
  { t: 0.9, r: 125, g: 211, b: 252, a: 248 },
  { t: 1.0, r: 224, g: 246, b: 255, a: 255 },
];

const DARK_STOPS: ReadonlyArray<ColorStop> = [
  { t: 0.0, r: 12, g: 74, b: 110, a: 0 },
  { t: 0.15, r: 12, g: 74, b: 110, a: 0 },
  { t: 0.28, r: 7, g: 89, b: 133, a: 128 },
  { t: 0.44, r: 2, g: 132, b: 199, a: 196 },
  { t: 0.62, r: 56, g: 189, b: 248, a: 222 },
  { t: 0.8, r: 126, g: 219, b: 255, a: 240 },
  { t: 0.94, r: 210, g: 243, b: 255, a: 250 },
  { t: 1.0, r: 240, g: 251, b: 255, a: 255 },
];

function buildLut(stops: ReadonlyArray<ColorStop>): Uint8ClampedArray {
  const lut = new Uint8ClampedArray(256 * 4);
  for (let i = 0; i < 256; i++) {
    const t = i / 255;
    let s0 = stops[0]!;
    let s1 = stops[stops.length - 1]!;
    for (let k = 0; k < stops.length - 1; k++) {
      if (t >= stops[k]!.t && t <= stops[k + 1]!.t) {
        s0 = stops[k]!;
        s1 = stops[k + 1]!;
        break;
      }
    }
    const span = Math.max(1e-5, s1.t - s0.t);
    const f = Math.max(0, Math.min(1, (t - s0.t) / span));
    // Smoothstep interpolation avoids banding between contour rings
    const u = f * f * (3 - 2 * f);
    lut[i * 4] = Math.round(s0.r + (s1.r - s0.r) * u);
    lut[i * 4 + 1] = Math.round(s0.g + (s1.g - s0.g) * u);
    lut[i * 4 + 2] = Math.round(s0.b + (s1.b - s0.b) * u);
    lut[i * 4 + 3] = Math.round(s0.a + (s1.a - s0.a) * u);
  }
  return lut;
}

const LIGHT_LUT = buildLut(LIGHT_STOPS);
const DARK_LUT = buildLut(DARK_STOPS);

function isDarkTheme(): boolean {
  if (typeof document === 'undefined') return false;
  return document.documentElement.dataset.theme === 'dark';
}

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

const GRID = 160;

/**
 * True continuous Gaussian metaball thermal isoline canvas. Adjacent active
 * sectors organically fuse into glowing liquid thermal contours underneath an
 * SVG architectural instrument overlay. Animates smoothly on mount and on
 * pointer focus, then halts cleanly at 0% idle CPU.
 */
export function ThermalMetaballCanvas({
  lobes,
  activeIndex = null,
  size = 320,
  coreStrength = 0.72,
  className,
}: ThermalMetaballCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const offscreenRef = useRef<HTMLCanvasElement | null>(null);
  const bloomRef = useRef<number>(prefersReducedMotion() ? 1 : 0.16);
  const hoverWeightsRef = useRef<number[]>([]);
  const [dark, setDark] = useState<boolean>(isDarkTheme);

  // Sync automatically when user switches Light <-> Dark theme
  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return;
    const observer = new MutationObserver(() => {
      setDark(isDarkTheme());
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    let ctx: CanvasRenderingContext2D | null = null;
    try {
      ctx = canvas.getContext('2d');
    } catch {
      return;
    }
    if (!ctx) return;

    const dpr = typeof window !== 'undefined' ? Math.min(2, window.devicePixelRatio || 1) : 1;
    const pixelSize = Math.round(size * dpr);
    if (canvas.width !== pixelSize || canvas.height !== pixelSize) {
      canvas.width = pixelSize;
      canvas.height = pixelSize;
    }

    if (!offscreenRef.current && typeof document !== 'undefined') {
      const off = document.createElement('canvas');
      off.width = GRID;
      off.height = GRID;
      offscreenRef.current = off;
    }
    const offscreen = offscreenRef.current;
    const offCtx = offscreen?.getContext('2d');
    if (!offscreen || !offCtx) return;

    const imgData = offCtx.createImageData(GRID, GRID);
    const pixels = imgData.data;
    const lut = dark ? DARK_LUT : LIGHT_LUT;
    const reduced = prefersReducedMotion();

    if (hoverWeightsRef.current.length !== lobes.length) {
      hoverWeightsRef.current = new Array<number>(lobes.length).fill(0);
    }

    let rafId = 0;
    const startTs = typeof performance !== 'undefined' ? performance.now() : 0;
    const startBloom = reduced ? 1 : bloomRef.current;

    const renderFrame = (now: number) => {
      // Smooth cubic-out bloom entrance
      let bloom = 1;
      let stillAnimating = false;
      if (!reduced && startBloom < 0.999) {
        const elapsed = Math.max(0, now - startTs);
        const t = Math.min(1, elapsed / 780);
        const eased = 1 - Math.pow(1 - t, 3);
        bloom = startBloom + (1 - startBloom) * eased;
        bloomRef.current = bloom;
        if (t < 1) stillAnimating = true;
      } else {
        bloomRef.current = 1;
      }

      // Smooth spring lerp for hovered lobe thermal boost
      const hw = hoverWeightsRef.current;
      for (let i = 0; i < lobes.length; i++) {
        const target = activeIndex === i ? 1 : 0;
        const curr = hw[i] ?? 0;
        const next = reduced ? target : curr + (target - curr) * 0.22;
        if (Math.abs(target - next) > 0.015) {
          hw[i] = next;
          stillAnimating = true;
        } else {
          hw[i] = target;
        }
      }

      // Precompute Gaussian kernel centers in normalized [-1, 1] field coords
      const kernels: Array<{ x: number; y: number; amp: number; inv2Sig2: number }> = [];

      // Incandescent center core
      if (coreStrength > 0) {
        const coreSig = 0.21 * (0.65 + 0.35 * bloom);
        kernels.push({
          x: 0,
          y: 0,
          amp: coreStrength * (0.45 + 0.55 * bloom),
          inv2Sig2: 1 / (2 * coreSig * coreSig),
        });
      }

      for (let i = 0; i < lobes.length; i++) {
        const lobe = lobes[i]!;
        if (lobe.intensity <= 0.01) continue;
        const boost = hw[i] ?? 0;
        const reach = (0.24 + lobe.radiusNorm * 0.51) * bloom;
        const cosA = Math.cos(lobe.angleRad);
        const sinA = Math.sin(lobe.angleRad);

        // Outer sculptural petal dome
        const outerSig = 0.125 + lobe.radiusNorm * 0.075 + boost * 0.025;
        kernels.push({
          x: cosA * reach,
          y: sinA * reach,
          amp: (0.42 + lobe.intensity * 0.54 + boost * 0.24) * bloom,
          inv2Sig2: 1 / (2 * outerSig * outerSig),
        });

        // Mid-bridge kernel so strong sectors fuse seamlessly into the solar core
        if (lobe.radiusNorm > 0.25) {
          const midReach = reach * 0.56;
          const midSig = outerSig * 0.92;
          kernels.push({
            x: cosA * midReach,
            y: sinA * midReach,
            amp: (0.24 + lobe.intensity * 0.32 + boost * 0.12) * bloom,
            inv2Sig2: 1 / (2 * midSig * midSig),
          });
        }
      }

      const kLen = kernels.length;
      const half = GRID / 2;
      const invHalf = 1 / half;

      for (let py = 0; py < GRID; py++) {
        const ny = (py + 0.5 - half) * invHalf;
        const rowOffset = py * GRID;
        for (let px = 0; px < GRID; px++) {
          const nx = (px + 0.5 - half) * invHalf;
          // Soft circular edge vignette so field never clips against the square canvas edge
          const r2 = nx * nx + ny * ny;
          if (r2 > 0.98) {
            const pIdx = (rowOffset + px) * 4;
            pixels[pIdx + 3] = 0;
            continue;
          }

          let field = 0;
          for (let k = 0; k < kLen; k++) {
            const ker = kernels[k]!;
            const dx = nx - ker.x;
            const dy = ny - ker.y;
            const d2 = dx * dx + dy * dy;
            if (d2 < 0.42) {
              field += ker.amp * Math.exp(-d2 * ker.inv2Sig2);
            }
          }

          // Smooth outer circular falloff near boundary [0.80 -> 0.98]
          if (r2 > 0.64) {
            const dist = Math.sqrt(r2);
            const fade = Math.max(0, 1 - (dist - 0.8) / 0.19);
            field *= fade * fade;
          }

          // Soft tone-compression so intense merged cores glow incandescently
          const mapped = 1 - Math.exp(-field * 1.18);
          const lutIdx = Math.max(0, Math.min(255, Math.round(mapped * 255))) * 4;
          const pIdx = (rowOffset + px) * 4;
          pixels[pIdx] = lut[lutIdx]!;
          pixels[pIdx + 1] = lut[lutIdx + 1]!;
          pixels[pIdx + 2] = lut[lutIdx + 2]!;
          pixels[pIdx + 3] = lut[lutIdx + 3]!;
        }
      }

      offCtx.putImageData(imgData, 0, 0);
      ctx!.clearRect(0, 0, pixelSize, pixelSize);
      ctx!.imageSmoothingEnabled = true;
      ctx!.imageSmoothingQuality = 'high';
      ctx!.drawImage(offscreen, 0, 0, pixelSize, pixelSize);

      if (stillAnimating && typeof requestAnimationFrame === 'function') {
        rafId = requestAnimationFrame(renderFrame);
      }
    };

    renderFrame(startTs);

    return () => {
      if (rafId && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId);
      }
    };
  }, [lobes, activeIndex, size, coreStrength, dark]);

  return (
    <canvas
      ref={canvasRef}
      className={className ? `${styles.canvas} ${className}` : styles.canvas}
      aria-hidden="true"
    />
  );
}

export default ThermalMetaballCanvas;
