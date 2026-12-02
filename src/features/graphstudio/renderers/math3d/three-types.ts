/**
 * Zero-Runtime-Dependency Types & Math Z-up <-> Three.js Y-up Coordinate Helpers.
 *
 * Keeps `three` strictly out of the main 2D bundle so `Math3DViewport.tsx` can
 * dynamically `import('./math3d-engine')` only when 3D mode is actually opened.
 */
import type {
  Math3DCameraState,
  Math3DProbeState,
  Math3DRenderPacket,
  Viewport3DBounds,
} from '../../types/state';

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
    2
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
  clearProbe(): void;
  clearProbeVisuals(): void;
  resize(width: number, height: number, dpr: number): void;
  renderNow(): void;
  dispose(): void;
}
