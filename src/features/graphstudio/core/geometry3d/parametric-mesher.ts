/**
 * Parametric 3D Curve & Parametric 3D Surface Meshers (Math Z-up).
 *
 * - `clipSegment3DLiangBarsky`: exact 6-plane Liang–Barsky clipping in Float64
 * - `sampleParametricCurve3D`: r(t) = (x(t), y(t), z(t)) with NaN/jump breaks
 * - `meshParametricSurface3D`: S(u, v) = (x(u,v), y(u,v), z(u,v)) with smooth
 *   tangent cross-product normals (∂P/∂u × ∂P/∂v) and NaN/pole handling.
 */
import type { Viewport3DBounds } from '../../types/state';
import type { CompiledMultivarKernel } from '../calculus/jit-compiler';
import type { SurfaceMeshResult } from './explicit-surface-mesher';

export interface ClippedSegment3D {
  t0: number;
  t1: number;
  ax: number;
  ay: number;
  az: number;
  bx: number;
  by: number;
  bz: number;
}

/**
 * Exact 3D Liang–Barsky line segment clipper against axis-aligned `bounds` in Float64.
 * Returns clipped endpoints & parameter fractions [t0, t1] in [0, 1], or `null` if fully outside.
 */
export function clipSegment3DLiangBarsky(
  x0: number,
  y0: number,
  z0: number,
  x1: number,
  y1: number,
  z1: number,
  bounds: Viewport3DBounds
): ClippedSegment3D | null {
  if (
    !Number.isFinite(x0) ||
    !Number.isFinite(y0) ||
    !Number.isFinite(z0) ||
    !Number.isFinite(x1) ||
    !Number.isFinite(y1) ||
    !Number.isFinite(z1)
  ) {
    return null;
  }

  const dx = x1 - x0;
  const dy = y1 - y0;
  const dz = z1 - z0;

  let t0 = 0.0;
  let t1 = 1.0;

  const clipTest = (p: number, q: number): boolean => {
    if (p === 0) return q >= 0;
    const r = q / p;
    if (p < 0) {
      if (r > t1) return false;
      if (r > t0) t0 = r;
    } else {
      if (r < t0) return false;
      if (r < t1) t1 = r;
    }
    return true;
  };

  if (
    !clipTest(-dx, x0 - bounds.xMin) ||
    !clipTest(dx, bounds.xMax - x0) ||
    !clipTest(-dy, y0 - bounds.yMin) ||
    !clipTest(dy, bounds.yMax - y0) ||
    !clipTest(-dz, z0 - bounds.zMin) ||
    !clipTest(dz, bounds.zMax - z0)
  ) {
    return null;
  }

  return {
    t0,
    t1,
    ax: x0 + t0 * dx,
    ay: y0 + t0 * dy,
    az: z0 + t0 * dz,
    bx: x0 + t1 * dx,
    by: y0 + t1 * dy,
    bz: z0 + t1 * dz,
  };
}

export function isPointInsideBounds3D(
  x: number,
  y: number,
  z: number,
  bounds: Viewport3DBounds,
  eps = 0
): boolean {
  return (
    Number.isFinite(x) &&
    Number.isFinite(y) &&
    Number.isFinite(z) &&
    x >= bounds.xMin - eps &&
    x <= bounds.xMax + eps &&
    y >= bounds.yMin - eps &&
    y <= bounds.yMax + eps &&
    z >= bounds.zMin - eps &&
    z <= bounds.zMax + eps
  );
}

export function getBoundsMaxSpan(bounds?: Viewport3DBounds): number {
  if (!bounds) return 10;
  return Math.max(
    bounds.xMax - bounds.xMin,
    bounds.yMax - bounds.yMin,
    bounds.zMax - bounds.zMin,
    1e-12
  );
}

export function sampleParametricCurve3D(
  kx: CompiledMultivarKernel,
  ky: CompiledMultivarKernel,
  kz: CompiledMultivarKernel,
  params: Record<string, number>,
  tRange: [number, number] = [0, 4 * Math.PI],
  segments = 360,
  bounds?: Viewport3DBounds
): Float32Array {
  const n = Math.max(8, segments);
  const [tMin, tMax] = tRange;
  if (!Number.isFinite(tMin) || !Number.isFinite(tMax) || tMin > tMax) {
    return new Float32Array(0);
  }
  const dt = (tMax - tMin) / n;
  const maxSpan = getBoundsMaxSpan(bounds);
  const coordGuard = bounds ? Math.max(maxSpan * 1e6, 1e12) : Number.MAX_VALUE;
  const cx = bounds ? (bounds.xMin + bounds.xMax) * 0.5 : 0;
  const cy = bounds ? (bounds.yMin + bounds.yMax) * 0.5 : 0;
  const cz = bounds ? (bounds.zMin + bounds.zMax) * 0.5 : 0;
  const rawJumpLimit = bounds ? Math.max(maxSpan * 5, 1e-9) : 50.0;

  const tmp: number[] = [];
  let prevValid = false;
  let prevX = 0;
  let prevY = 0;
  let prevZ = 0;
  let lastWasBreak = true;

  for (let i = 0; i <= n; i++) {
    const t = tMin + i * dt;
    const x = kx.eval1(t, params);
    const y = ky.eval1(t, params);
    const z = kz.eval1(t, params);
    const ok =
      Number.isFinite(x) &&
      Number.isFinite(y) &&
      Number.isFinite(z) &&
      Math.abs(x - cx) <= coordGuard &&
      Math.abs(y - cy) <= coordGuard &&
      Math.abs(z - cz) <= coordGuard;

    if (!ok) {
      if (prevValid && !lastWasBreak) {
        tmp.push(NaN, NaN, NaN);
        lastWasBreak = true;
      }
      prevValid = false;
      continue;
    }

    if (prevValid) {
      const segLen = Math.hypot(x - prevX, y - prevY, z - prevZ);
      const isJump = bounds
        ? segLen > rawJumpLimit && !clipSegment3DLiangBarsky(prevX, prevY, prevZ, x, y, z, bounds)
        : segLen > rawJumpLimit;

      if (bounds) {
        const clipped = segLen > rawJumpLimit
          ? null
          : clipSegment3DLiangBarsky(prevX, prevY, prevZ, x, y, z, bounds);
        if (!clipped) {
          if (!lastWasBreak) {
            tmp.push(NaN, NaN, NaN);
            lastWasBreak = true;
          }
        } else {
          if (lastWasBreak) {
            tmp.push(clipped.ax - cx, clipped.ay - cy, clipped.az - cz);
            lastWasBreak = false;
          }
          tmp.push(clipped.bx - cx, clipped.by - cy, clipped.bz - cz);
          if (clipped.t1 < 1.0 - 1e-12) {
            tmp.push(NaN, NaN, NaN);
            lastWasBreak = true;
          }
        }
      } else {
        if (isJump && !lastWasBreak) {
          tmp.push(NaN, NaN, NaN);
          lastWasBreak = true;
        }
        tmp.push(x, y, z);
        lastWasBreak = false;
      }
    } else if (!bounds) {
      tmp.push(x, y, z);
      lastWasBreak = false;
    }

    prevX = x;
    prevY = y;
    prevZ = z;
    prevValid = true;
  }

  return new Float32Array(tmp);
}

export function meshParametricSurface3D(
  kx: CompiledMultivarKernel,
  ky: CompiledMultivarKernel,
  kz: CompiledMultivarKernel,
  params: Record<string, number>,
  uRange: [number, number] = [0, 2 * Math.PI],
  vRange: [number, number] = [0, 2 * Math.PI],
  nu = 60,
  nv = 60
): SurfaceMeshResult {
  const cols = Math.max(4, nu);
  const rows = Math.max(4, nv);
  const us = new Float64Array(cols);
  const vs = new Float64Array(rows);
  const du = (uRange[1] - uRange[0]) / (cols - 1);
  const dv = (vRange[1] - vRange[0]) / (rows - 1);

  for (let i = 0; i < cols; i++) us[i] = uRange[0] + i * du;
  for (let j = 0; j < rows; j++) vs[j] = vRange[0] + j * dv;

  const totalVerts = cols * rows;
  const xs = new Float64Array(totalVerts);
  const ys = new Float64Array(totalVerts);
  const zs = new Float64Array(totalVerts);

  kx.fillGrid2D(us, vs, params, xs);
  ky.fillGrid2D(us, vs, params, ys);
  kz.fillGrid2D(us, vs, params, zs);

  const valid = new Uint8Array(totalVerts);
  const positions = new Float32Array(totalVerts * 3);
  const normals = new Float32Array(totalVerts * 3);
  const uvs = new Float32Array(totalVerts * 2);

  let zMin = Number.POSITIVE_INFINITY;
  let zMax = Number.NEGATIVE_INFINITY;
  let xMin = Number.POSITIVE_INFINITY;
  let xMax = Number.NEGATIVE_INFINITY;
  let yMin = Number.POSITIVE_INFINITY;
  let yMax = Number.NEGATIVE_INFINITY;

  for (let idx = 0; idx < totalVerts; idx++) {
    const x = xs[idx];
    const y = ys[idx];
    const z = zs[idx];
    const ok = Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z);
    valid[idx] = ok ? 1 : 0;
    if (ok) {
      if (x < xMin) xMin = x;
      if (x > xMax) xMax = x;
      if (y < yMin) yMin = y;
      if (y > yMax) yMax = y;
      if (z < zMin) zMin = z;
      if (z > zMax) zMax = z;
    }
  }

  const surfMaxSpan =
    Number.isFinite(xMin) && Number.isFinite(xMax)
      ? Math.max(xMax - xMin, yMax - yMin, zMax - zMin, 1e-12)
      : 10;

  for (let j = 0; j < rows; j++) {
    const rowOff = j * cols;
    const vNorm = (j / (rows - 1)) * 12.0;
    for (let i = 0; i < cols; i++) {
      const idx = rowOff + i;
      const ok = valid[idx] === 1;
      const p3 = idx * 3;
      positions[p3] = ok ? xs[idx] : 0;
      positions[p3 + 1] = ok ? ys[idx] : 0;
      positions[p3 + 2] = ok ? zs[idx] : 0;

      const p2 = idx * 2;
      uvs[p2] = (i / (cols - 1)) * 12.0;
      uvs[p2 + 1] = vNorm;
    }
  }

  // Smooth normals via finite-difference tangents ∂P/∂u × ∂P/∂v
  for (let j = 0; j < rows; j++) {
    const rowOff = j * cols;
    for (let i = 0; i < cols; i++) {
      const idx = rowOff + i;
      const p3 = idx * 3;
      if (!valid[idx]) {
        normals[p3] = 0;
        normals[p3 + 1] = 0;
        normals[p3 + 2] = 1;
        continue;
      }

      const iL = i > 0 && valid[idx - 1] ? idx - 1 : idx;
      const iR = i + 1 < cols && valid[idx + 1] ? idx + 1 : idx;
      const jD = j > 0 && valid[idx - cols] ? idx - cols : idx;
      const jU = j + 1 < rows && valid[idx + cols] ? idx + cols : idx;

      const dux = xs[iR] - xs[iL];
      const duy = ys[iR] - ys[iL];
      const duz = zs[iR] - zs[iL];

      const dvx = xs[jU] - xs[jD];
      const dvy = ys[jU] - ys[jD];
      const dvz = zs[jU] - zs[jD];

      const nxv = duy * dvz - duz * dvy;
      const nyv = duz * dvx - dux * dvz;
      const nzv = dux * dvy - duy * dvx;
      const len = Math.hypot(nxv, nyv, nzv);
      if (len > 1e-12) {
        const inv = 1.0 / len;
        normals[p3] = nxv * inv;
        normals[p3 + 1] = nyv * inv;
        normals[p3 + 2] = nzv * inv;
      } else {
        normals[p3] = 0;
        normals[p3 + 1] = 0;
        normals[p3 + 2] = 1;
      }
    }
  }

  const maxIndices = (cols - 1) * (rows - 1) * 6;
  const rawIndices = new Uint32Array(maxIndices);
  let iPtr = 0;
  const jumpThresh = Math.max(surfMaxSpan * 0.65, 1e-9);

  const edgeOk = (a: number, b: number): boolean =>
    Math.hypot(xs[a] - xs[b], ys[a] - ys[b], zs[a] - zs[b]) <= jumpThresh;

  for (let j = 0; j < rows - 1; j++) {
    const row0 = j * cols;
    const row1 = (j + 1) * cols;
    for (let i = 0; i < cols - 1; i++) {
      const i00 = row0 + i;
      const i10 = row0 + i + 1;
      const i01 = row1 + i;
      const i11 = row1 + i + 1;
      const sum = valid[i00] + valid[i10] + valid[i01] + valid[i11];
      if (sum < 3) continue;

      if (sum === 4) {
        if (!edgeOk(i00, i10) || !edgeOk(i10, i11) || !edgeOk(i11, i01) || !edgeOk(i01, i00)) {
          continue;
        }
        rawIndices[iPtr++] = i00;
        rawIndices[iPtr++] = i10;
        rawIndices[iPtr++] = i11;
        rawIndices[iPtr++] = i00;
        rawIndices[iPtr++] = i11;
        rawIndices[iPtr++] = i01;
      } else {
        const tri = !valid[i11]
          ? [i00, i10, i01]
          : !valid[i01]
            ? [i00, i10, i11]
            : !valid[i10]
              ? [i00, i11, i01]
              : [i10, i11, i01];
        if (edgeOk(tri[0], tri[1]) && edgeOk(tri[1], tri[2]) && edgeOk(tri[2], tri[0])) {
          rawIndices[iPtr++] = tri[0];
          rawIndices[iPtr++] = tri[1];
          rawIndices[iPtr++] = tri[2];
        }
      }
    }
  }

  if (!Number.isFinite(zMin) || !Number.isFinite(zMax)) {
    zMin = -1;
    zMax = 1;
  } else if (Math.abs(zMax - zMin) < 1e-12) {
    zMin -= 0.5;
    zMax += 0.5;
  }

  return {
    positions,
    normals,
    indices: rawIndices.slice(0, iPtr),
    uvs,
    zMin,
    zMax,
  };
}
