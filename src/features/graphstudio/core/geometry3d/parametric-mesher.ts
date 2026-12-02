/**
 * Parametric 3D Curve & Parametric 3D Surface Meshers (Math Z-up).
 *
 * - `sampleParametricCurve3D`: r(t) = (x(t), y(t), z(t)) with NaN/jump breaks
 * - `meshParametricSurface3D`: S(u, v) = (x(u,v), y(u,v), z(u,v)) with smooth
 *   tangent cross-product normals (∂P/∂u × ∂P/∂v) and NaN/pole handling.
 */
import type { CompiledMultivarKernel } from '../calculus/jit-compiler';
import type { SurfaceMeshResult } from './explicit-surface-mesher';

export function sampleParametricCurve3D(
  kx: CompiledMultivarKernel,
  ky: CompiledMultivarKernel,
  kz: CompiledMultivarKernel,
  params: Record<string, number>,
  tRange: [number, number] = [0, 4 * Math.PI],
  segments = 360
): Float32Array {
  const n = Math.max(8, segments);
  const [tMin, tMax] = tRange;
  const dt = (tMax - tMin) / n;

  // Worst case: every point plus NaN break triplet
  const tmp: number[] = [];
  let prevValid = false;
  let prevX = 0;
  let prevY = 0;
  let prevZ = 0;
  const jumpThresh = 50.0;

  for (let i = 0; i <= n; i++) {
    const t = tMin + i * dt;
    const x = kx.eval1(t, params);
    const y = ky.eval1(t, params);
    const z = kz.eval1(t, params);
    const ok =
      Number.isFinite(x) &&
      Number.isFinite(y) &&
      Number.isFinite(z) &&
      Math.abs(x) < 1e5 &&
      Math.abs(y) < 1e5 &&
      Math.abs(z) < 1e5;

    if (!ok) {
      if (prevValid) {
        tmp.push(NaN, NaN, NaN);
        prevValid = false;
      }
      continue;
    }

    if (prevValid) {
      const d = Math.hypot(x - prevX, y - prevY, z - prevZ);
      if (d > jumpThresh) {
        tmp.push(NaN, NaN, NaN);
      }
    }

    tmp.push(x, y, z);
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
  const coordLimit = 1e5;

  for (let j = 0; j < rows; j++) {
    const rowOff = j * cols;
    const vNorm = (j / (rows - 1)) * 12.0;
    for (let i = 0; i < cols; i++) {
      const idx = rowOff + i;
      const x = xs[idx];
      const y = ys[idx];
      const z = zs[idx];
      const ok =
        Number.isFinite(x) &&
        Number.isFinite(y) &&
        Number.isFinite(z) &&
        Math.abs(x) < coordLimit &&
        Math.abs(y) < coordLimit &&
        Math.abs(z) < coordLimit;
      valid[idx] = ok ? 1 : 0;

      const p3 = idx * 3;
      positions[p3] = ok ? x : 0;
      positions[p3 + 1] = ok ? y : 0;
      positions[p3 + 2] = ok ? z : 0;

      const p2 = idx * 2;
      uvs[p2] = (i / (cols - 1)) * 12.0;
      uvs[p2 + 1] = vNorm;

      if (ok) {
        if (z < zMin) zMin = z;
        if (z > zMax) zMax = z;
      }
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

      let nxv = duy * dvz - duz * dvy;
      let nyv = duz * dvx - dux * dvz;
      let nzv = dux * dvy - duy * dvx;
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
  const jumpThresh = 50.0;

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
  } else if (Math.abs(zMax - zMin) < 1e-6) {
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
