/**
 * Zero-Runtime-Dependency Types & Math Z-up <-> Three.js Y-up Coordinate Helpers.
 *
 * Keeps `three` strictly out of the main 2D bundle so `Math3DViewport.tsx` can
 * dynamically `import('./math3d-engine')` only when 3D mode is actually opened.
 */
import type { MathExprPlotKind } from '../../types/math';
import type {
  Math3DAspectMode,
  Math3DCameraState,
  Math3DProbeState,
  Math3DRenderPacket,
  Viewport3DBounds,
} from '../../types/state';

export const NORM_SCENE_EXTENT = 10.0;

export interface Math3DSceneTransform {
  aspectMode: Math3DAspectMode;
  center: [number, number, number];
  scale: [number, number, number];
  sceneHalfExtent: [number, number, number];
  maxSpan: number;
  key: string;
}

export function createSceneTransform(
  bounds: Viewport3DBounds,
  aspectMode: Math3DAspectMode = 'equal'
): Math3DSceneTransform {
  const cx = (bounds.xMin + bounds.xMax) * 0.5;
  const cy = (bounds.yMin + bounds.yMax) * 0.5;
  const cz = (bounds.zMin + bounds.zMax) * 0.5;
  const xSpan = Math.max(bounds.xMax - bounds.xMin, 1e-12);
  const ySpan = Math.max(bounds.yMax - bounds.yMin, 1e-12);
  const zSpan = Math.max(bounds.zMax - bounds.zMin, 1e-12);
  const maxSpan = Math.max(xSpan, ySpan, zSpan);

  const sx = aspectMode === 'box_fit' ? NORM_SCENE_EXTENT / xSpan : NORM_SCENE_EXTENT / maxSpan;
  const sy = aspectMode === 'box_fit' ? NORM_SCENE_EXTENT / ySpan : NORM_SCENE_EXTENT / maxSpan;
  const sz = aspectMode === 'box_fit' ? NORM_SCENE_EXTENT / zSpan : NORM_SCENE_EXTENT / maxSpan;

  const sceneHalfExtent: [number, number, number] = [
    xSpan * 0.5 * sx,
    ySpan * 0.5 * sy,
    zSpan * 0.5 * sz,
  ];

  return {
    aspectMode,
    center: [cx, cy, cz],
    scale: [sx, sy, sz],
    sceneHalfExtent,
    maxSpan,
    key: `${aspectMode}:${bounds.xMin},${bounds.xMax},${bounds.yMin},${bounds.yMax},${bounds.zMin},${bounds.zMax}`,
  };
}

/**
 * Converts Mathematical Z-up (x, y, z) to normalized Three.js Y-up scene coordinates
 * using Float64 CPU origin shift & aspect scaling before GPU Float32 upload.
 */
export function mathToSceneThree(
  x: number,
  y: number,
  z: number,
  xf: Math3DSceneTransform
): [number, number, number] {
  const dx = (x - xf.center[0]) * xf.scale[0];
  const dy = (y - xf.center[1]) * xf.scale[1];
  const dz = (z - xf.center[2]) * xf.scale[2];
  return [dx, dz, dy === 0 ? 0 : -dy];
}

/**
 * Converts a delta vector already relative to `xf.center` (or offset by `originOffset - xf.center`)
 * to normalized Three.js Y-up scene coordinates.
 */
export function mathDeltaToSceneThree(
  dx: number,
  dy: number,
  dz: number,
  xf: Math3DSceneTransform
): [number, number, number] {
  const sx = dx * xf.scale[0];
  const sy = dy * xf.scale[1];
  const sz = dz * xf.scale[2];
  return [sx, sz, sy === 0 ? 0 : -sy];
}

/**
 * Inverse mapping from normalized Three.js Y-up scene coordinates back to Math Z-up (x, y, z).
 */
export function sceneThreeToMath(
  tx: number,
  ty: number,
  tz: number,
  xf: Math3DSceneTransform
): [number, number, number] {
  const x = tx / xf.scale[0] + xf.center[0];
  const y = -tz / xf.scale[1] + xf.center[1];
  const z = ty / xf.scale[2] + xf.center[2];
  return [x, y === 0 ? 0 : y, z];
}

export const DEFAULT_VIEWPORT_3D: Viewport3DBounds = {
  xMin: -5,
  xMax: 5,
  yMin: -5,
  yMax: 5,
  zMin: -5,
  zMax: 5,
};

export const DEFAULT_CAMERA_3D: Math3DCameraState = {
  position: [11, -11, 8.5],
  target: [0, 0, 0],
  projection: 'perspective',
};

export type Math3DViewPreset = 'iso' | 'xy' | 'xz' | 'yz' | 'reset';

/**
 * Right-handed rotation (+90° around X) mapping Mathematical Z-up (x, y, z)
 * to Three.js Y-up (tx, ty, tz):
 *   tx = x, ty = z, tz = -y   (det = +1, preserves normals & winding)
 */
export function mathToThree(x: number, y: number, z: number): [number, number, number] {
  return [x, z, y === 0 ? 0 : -y];
}

/**
 * Inverse mapping from Three.js Y-up (tx, ty, tz) back to Mathematical Z-up (x, y, z):
 *   x = tx, y = -tz, z = ty
 */
export function threeToMath(tx: number, ty: number, tz: number): [number, number, number] {
  return [tx, tz === 0 ? 0 : -tz, ty];
}

export function computeDefaultCamera3D(
  bounds: Viewport3DBounds,
  projection: 'perspective' | 'orthographic' = 'perspective'
): Math3DCameraState {
  const iso = computeCameraPreset('iso', bounds);
  return {
    position: iso.position,
    target: iso.target,
    projection,
  };
}

export function computeCameraPreset(
  preset: Math3DViewPreset,
  bounds: Viewport3DBounds
): { position: [number, number, number]; target: [number, number, number] } {
  const cx = (bounds.xMin + bounds.xMax) * 0.5;
  const cy = (bounds.yMin + bounds.yMax) * 0.5;
  const cz = (bounds.zMin + bounds.zMax) * 0.5;
  const span = Math.max(
    bounds.xMax - bounds.xMin,
    bounds.yMax - bounds.yMin,
    bounds.zMax - bounds.zMin,
    1e-12
  );
  const dist = span * 1.55;

  switch (preset) {
    case 'xy':
      // Top-down looking along -Z (small Y offset avoids gimbal lock at poles)
      return { position: [cx, cy - dist * 0.002, cz + dist], target: [cx, cy, cz] };
    case 'xz':
      // Front view looking along +Y
      return { position: [cx, cy - dist, cz], target: [cx, cy, cz] };
    case 'yz':
      // Side view looking along -X
      return { position: [cx + dist, cy, cz], target: [cx, cy, cz] };
    case 'iso':
    case 'reset':
    default:
      return {
        position: [cx + dist * 0.72, cy - dist * 0.72, cz + dist * 0.56],
        target: [cx, cy, cz],
      };
  }
}

export interface Math3DSceneFlags {
  isDark: boolean;
  showAxes: boolean;
  showBox: boolean;
  showGrid: boolean;
  showProbe: boolean;
  aspectMode?: Math3DAspectMode;
}

export interface Math3DEngineOptions {
  bounds: Viewport3DBounds;
  camera?: Math3DCameraState;
  flags: Math3DSceneFlags;
  onCameraChange?: (cam: Math3DCameraState) => void;
  onProbeChange?: (probe: Math3DProbeState | null) => void;
}

export interface Math3DEngineController {
  setPackets(packets: Math3DRenderPacket[]): void;
  setBounds(bounds: Viewport3DBounds): void;
  setFlags(flags: Math3DSceneFlags): void;
  setProjection(projection: 'perspective' | 'orthographic'): void;
  setCamera(cam: Math3DCameraState): void;
  getCamera(): Math3DCameraState;
  setViewPreset(preset: Math3DViewPreset): void;
  setLastComputeMs?(ms: number): void;
  clearProbe(): void;
  clearProbeVisuals(): void;
  resize(width: number, height: number, dpr: number): void;
  renderNow(): void;
  dispose(): void;
}

function percentileSorted(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  if (sorted.length === 1) return sorted[0];
  const idx = Math.min(Math.max(p, 0), 1) * (sorted.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  const frac = idx - lo;
  return sorted[lo] * (1 - frac) + sorted[hi] * frac;
}

/**
 * Outlier-resistant 3D bounding-box auto-fit using 5%–95% percentiles across all visible
 * geometry packets (immune to asymptote spikes like `1/t` or `tan(t)`).
 */
export function computeAutoFitBounds3D(packets: Math3DRenderPacket[]): Viewport3DBounds | null {
  const xs: number[] = [];
  const ys: number[] = [];
  const zs: number[] = [];

  const MAX_SAMPLES_PER_PACKET = 1024;

  const pushSample = (x: number, y: number, z: number): void => {
    if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
      xs.push(x);
      ys.push(y);
      zs.push(z);
    }
  };

  for (const pkt of packets) {
    if (!pkt.visible) continue;
    if (pkt.kind === 'curve' || pkt.kind === 'surface') {
      const ox = pkt.originOffset?.[0] ?? 0;
      const oy = pkt.originOffset?.[1] ?? 0;
      const oz = pkt.originOffset?.[2] ?? 0;
      const vertCount = Math.floor(pkt.positions.length / 3);
      if (vertCount === 0) continue;
      const stride = Math.max(1, Math.floor(vertCount / MAX_SAMPLES_PER_PACKET));
      for (let i = 0; i < vertCount; i += stride) {
        const i3 = i * 3;
        pushSample(
          pkt.positions[i3] + ox,
          pkt.positions[i3 + 1] + oy,
          pkt.positions[i3 + 2] + oz
        );
      }
    } else if (pkt.kind === 'point') {
      pushSample(pkt.position[0], pkt.position[1], pkt.position[2]);
    } else if (pkt.kind === 'vector') {
      pushSample(pkt.origin[0], pkt.origin[1], pkt.origin[2]);
      pushSample(
        pkt.origin[0] + pkt.direction[0],
        pkt.origin[1] + pkt.direction[1],
        pkt.origin[2] + pkt.direction[2]
      );
    }
  }

  if (xs.length === 0) return null;

  xs.sort((a, b) => a - b);
  ys.sort((a, b) => a - b);
  zs.sort((a, b) => a - b);

  const axisRange = (arr: number[]): [number, number] => {
    let lo = percentileSorted(arr, 0.05);
    let hi = percentileSorted(arr, 0.95);
    const span = hi - lo;
    if (span <= 1e-12) {
      const half = Math.max(Math.abs(lo) * 0.2, 1.0);
      return [lo - half, hi + half];
    }
    const pad = span * 0.15;
    lo -= pad;
    hi += pad;
    return [lo, hi];
  };

  const [xMin, xMax] = axisRange(xs);
  const [yMin, yMax] = axisRange(ys);
  const [zMin, zMax] = axisRange(zs);
  return { xMin, xMax, yMin, yMax, zMin, zMax };
}

const GREEK_CANVAS_MAP: Record<string, string> = {
  alpha: 'α',
  beta: 'β',
  gamma: 'γ',
  delta: 'δ',
  epsilon: 'ε',
  varepsilon: 'ε',
  zeta: 'ζ',
  eta: 'η',
  theta: 'θ',
  vartheta: 'θ',
  lambda: 'λ',
  mu: 'μ',
  nu: 'ν',
  xi: 'ξ',
  pi: 'π',
  rho: 'ρ',
  sigma: 'σ',
  tau: 'τ',
  phi: 'φ',
  varphi: 'φ',
  chi: 'χ',
  psi: 'ψ',
  omega: 'ω',
  Gamma: 'Γ',
  Delta: 'Δ',
  Theta: 'Θ',
  Lambda: 'Λ',
  Sigma: 'Σ',
  Phi: 'Φ',
  Psi: 'Ψ',
  Omega: 'Ω',
};

/**
 * Converts LaTeX vector/accent/Greek commands into crisp Unicode glyphs suitable
 * for Three.js canvas text sprites and Probe HUD labels (e.g. `\vec{v}` -> `v⃗`).
 */
export function cleanLatexSymbolForCanvas(raw: string): string {
  let out = raw.trim();
  if (!out) return out;
  out = out.replace(/\\(?:vec|overrightarrow)\s*\{([^{}]+)\}/g, '$1\u20D7');
  out = out.replace(/\\(?:vec|overrightarrow)\s+([a-zA-Z])/g, '$1\u20D7');
  out = out.replace(/\\(?:mathbf|boldsymbol|bm|mathrm|text|operatorname)\s*\{([^{}]+)\}/g, '$1');
  out = out.replace(/\\([a-zA-Z]+)/g, (_, cmd: string) => GREEK_CANVAS_MAP[cmd] ?? cmd);
  out = out.replace(/[{}]/g, '');
  return out.trim();
}

function formatCompactCoord(v: number): string {
  if (!Number.isFinite(v)) return 'NaN';
  if (v === 0) return '0';
  const abs = Math.abs(v);
  if (abs < 1e-2 || abs >= 1e5) return v.toExponential(1).replace('+', '');
  return String(Number(v.toFixed(2)));
}

/**
 * Produces human-readable labels for 3D packets so vectors render as `v⃗` (never `\vec{v}`)
 * and unnamed 3D points render as `P(x, y, z)` (never `f_5(x)`).
 */
export function formatMath3DObjectLabel(
  rawLabel: string | undefined,
  plotKind: MathExprPlotKind,
  latex: string,
  coords?: [number, number, number]
): string {
  const trimmed = rawLabel?.trim();
  const hasExplicitLhs = latex.includes('=');

  if (plotKind === 'vector_3d') {
    const base = trimmed || (hasExplicitLhs ? latex.slice(0, latex.indexOf('=')).trim() : 'v');
    const cleaned = cleanLatexSymbolForCanvas(base);
    if (!cleaned) return 'v\u20D7';
    if (cleaned.includes('\u20D7') || cleaned.includes('(')) return cleaned;
    return `${cleaned}\u20D7`;
  }

  if (plotKind === 'point_3d') {
    if (trimmed) return cleanLatexSymbolForCanvas(trimmed);
    if (hasExplicitLhs) {
      const lhs = cleanLatexSymbolForCanvas(latex.slice(0, latex.indexOf('=')));
      if (lhs) return lhs;
    }
    if (coords) {
      return `P(${formatCompactCoord(coords[0])}, ${formatCompactCoord(coords[1])}, ${formatCompactCoord(coords[2])})`;
    }
    return 'P';
  }

  if (trimmed) return cleanLatexSymbolForCanvas(trimmed);
  return '';
}
