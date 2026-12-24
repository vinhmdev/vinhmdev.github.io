/**
 * Explicit 3D Surface Mesher: z = f(x, y) -> Indexed Triangle Mesh (Math Z-up).
 *
 * Uses zero-allocation `fillGrid2D`, NaN/Inf/pole filtering, 3-corner boundary
 * triangles for circular/bounded domains (e.g. sqrt(9 - x^2 - y^2)), and smooth
 * central-difference surface normals `(-dz/dx, -dz/dy, 1)`.
 */
import type { CompiledMultivarKernel } from '../calculus/jit-compiler';
import type { Viewport3DBounds } from '../../types/state';

export interface SurfaceMeshResult {
  positions: Float32Array;
  normals: Float32Array;
  indices: Uint32Array;
  uvs: Float32Array;
  zMin: number;
  zMax: number;
}

export function meshExplicitSurface(
  kernel: CompiledMultivarKernel,
  params: Record<string, number>,
  bounds: Viewport3DBounds,
  nx = 72,
  ny = 72
): SurfaceMeshResult {
  const cols = Math.max(4, nx);
  const rows = Math.max(4, ny);
  const xs = new Float64Array(cols);
  const ys = new Float64Array(rows);
  const dx = (bounds.xMax - bounds.xMin) / (cols - 1);
  const dy = (bounds.yMax - bounds.yMin) / (rows - 1);

  for (let i = 0; i < cols; i++) xs[i] = bounds.xMin + i * dx;
  for (let j = 0; j < rows; j++) ys[j] = bounds.yMin + j * dy;

  const totalVerts = cols * rows;
  const zs = new Float64Array(totalVerts);
  kernel.fillGrid2D(xs, ys, params, zs);

  const zSpan = Math.max(bounds.zMax - bounds.zMin, 1e-12);
  const zCenter = (bounds.zMin + bounds.zMax) * 0.5;
  const zHardLimit = Math.max(zSpan * 20, 1e-6);
  const poleJumpThresh = Math.max(zSpan * 1.8, 1e-9);

  const valid = new Uint8Array(totalVerts);
  const positions = new Float32Array(totalVerts * 3);
  const normals = new Float32Array(totalVerts * 3);
  const uvs = new Float32Array(totalVerts * 2);

  let zMin = Number.POSITIVE_INFINITY;
  let zMax = Number.NEGATIVE_INFINITY;

  for (let j = 0; j < rows; j++) {
    const y = ys[j];
    const rowOff = j * cols;
    for (let i = 0; i < cols; i++) {
      const idx = rowOff + i;
      const x = xs[i];
      const z = zs[idx];
      const ok = Number.isFinite(z) && Math.abs(z - zCenter) <= zHardLimit;
      valid[idx] = ok ? 1 : 0;

      const p3 = idx * 3;
      positions[p3] = x;
      positions[p3 + 1] = y;
      positions[p3 + 2] = ok ? z : 0;

      const p2 = idx * 2;
      uvs[p2] = x;
      uvs[p2 + 1] = y;

      if (ok) {
        const clampedZ = Math.min(Math.max(z, bounds.zMin), bounds.zMax);
        if (clampedZ < zMin) zMin = clampedZ;
        if (clampedZ > zMax) zMax = clampedZ;
      }
    }
  }

  // Smooth central-difference normals (fallback to one-sided near domain boundaries/NaN)
  const safeInvDx = dx > 1e-12 ? 1.0 / dx : 0.0;
  const safeInvDy = dy > 1e-12 ? 1.0 / dy : 0.0;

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
      const zc = zs[idx];
      const hasL = i > 0 && valid[idx - 1] === 1 && Math.abs(zs[idx - 1] - zc) < poleJumpThresh;
      const hasR =
        i + 1 < cols && valid[idx + 1] === 1 && Math.abs(zs[idx + 1] - zc) < poleJumpThresh;
      const hasD =
        j > 0 && valid[idx - cols] === 1 && Math.abs(zs[idx - cols] - zc) < poleJumpThresh;
      const hasU =
        j + 1 < rows && valid[idx + cols] === 1 && Math.abs(zs[idx + cols] - zc) < poleJumpThresh;

      let dzdx = 0;
      if (hasL && hasR) dzdx = (zs[idx + 1] - zs[idx - 1]) * 0.5 * safeInvDx;
      else if (hasR) dzdx = (zs[idx + 1] - zc) * safeInvDx;
      else if (hasL) dzdx = (zc - zs[idx - 1]) * safeInvDx;

      let dzdy = 0;
      if (hasD && hasU) dzdy = (zs[idx + cols] - zs[idx - cols]) * 0.5 * safeInvDy;
      else if (hasU) dzdy = (zs[idx + cols] - zc) * safeInvDy;
      else if (hasD) dzdy = (zc - zs[idx - cols]) * safeInvDy;

      const nxv = -dzdx;
      const nyv = -dzdy;
      const nzv = 1.0;
      const invLen = 1.0 / Math.hypot(nxv, nyv, nzv);
      normals[p3] = nxv * invLen;
      normals[p3 + 1] = nyv * invLen;
      normals[p3 + 2] = nzv * invLen;
    }
  }

  // Emit triangles while skipping NaN cells and vertical asymptote/jump walls
  const maxIndices = (cols - 1) * (rows - 1) * 6;
  const rawIndices = new Uint32Array(maxIndices);
  let iPtr = 0;

  const isEdgeContinuous = (a: number, b: number): boolean => {
    const za = zs[a];
    const zb = zs[b];
    return Math.abs(za - zb) <= poleJumpThresh;
  };

  for (let j = 0; j < rows - 1; j++) {
    const row0 = j * cols;
    const row1 = (j + 1) * cols;
    for (let i = 0; i < cols - 1; i++) {
      const i00 = row0 + i;
      const i10 = row0 + i + 1;
      const i01 = row1 + i;
      const i11 = row1 + i + 1;

      const v00 = valid[i00];
      const v10 = valid[i10];
      const v01 = valid[i01];
      const v11 = valid[i11];
      const sum = v00 + v10 + v01 + v11;
      if (sum < 3) continue;

      if (sum === 4) {
        // Check edge continuity to break across asymptotes / step jumps
        if (
          !isEdgeContinuous(i00, i10) ||
          !isEdgeContinuous(i10, i11) ||
          !isEdgeContinuous(i11, i01) ||
          !isEdgeContinuous(i01, i00)
        ) {
          continue;
        }
        // Skip quads completely outside vertical clip window (keeps mesh compact)
        const minQ = Math.min(zs[i00], zs[i10], zs[i01], zs[i11]);
        const maxQ = Math.max(zs[i00], zs[i10], zs[i01], zs[i11]);
        if (maxQ < bounds.zMin - zSpan * 0.5 || minQ > bounds.zMax + zSpan * 0.5) {
          continue;
        }
        rawIndices[iPtr++] = i00;
        rawIndices[iPtr++] = i10;
        rawIndices[iPtr++] = i11;
        rawIndices[iPtr++] = i00;
        rawIndices[iPtr++] = i11;
        rawIndices[iPtr++] = i01;
      } else {
        // 3 valid corners: emit the single valid boundary triangle (crisp rims on sqrt domains)
        let a = 0;
        let b = 0;
        let c = 0;
        if (!v11) {
          a = i00;
          b = i10;
          c = i01;
        } else if (!v01) {
          a = i00;
          b = i10;
          c = i11;
        } else if (!v10) {
          a = i00;
          b = i11;
          c = i01;
        } else {
          a = i10;
          b = i11;
          c = i01;
        }
        if (isEdgeContinuous(a, b) && isEdgeContinuous(b, c) && isEdgeContinuous(c, a)) {
          rawIndices[iPtr++] = a;
          rawIndices[iPtr++] = b;
          rawIndices[iPtr++] = c;
        }
      }
    }
  }

  if (!Number.isFinite(zMin) || !Number.isFinite(zMax)) {
    zMin = bounds.zMin;
    zMax = bounds.zMax;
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
