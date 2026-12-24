/**
 * Zero-Runtime-Dependency Types & Math Z-up <-> Three.js Y-up Coordinate Helpers.
 *
 * Keeps `three` strictly out of the main 2D bundle so `Math3DViewport.tsx` can
 * dynamically `import('./math3d-engine')` only when 3D mode is actually opened.
 */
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
  setViewPreset(preset: Math3DViewPreset): void;
  setLastComputeMs?(ms: number): void;
  clearProbe(): void;
  clearProbeVisuals(): void;
  resize(width: number, height: number, dpr: number): void;
  renderNow(): void;
  dispose(): void;
}
