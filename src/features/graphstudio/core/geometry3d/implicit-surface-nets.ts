/**
 * Implicit 3D Isosurface Mesher via Surface Nets: F(x, y, z) = 0 -> Indexed Triangle Mesh.
 *
 * Evaluates F(x, y, z) on an (N+1)^3 voxel grid via zero-allocation `fillGrid3D`,
 * places one vertex per sign-changing voxel cell at the average of its edge
 * zero-crossings, emits consistently oriented quads across sign-changing interior
 * grid edges, and computes crisp gradient normals ∇F at each vertex.
 */
import type { CompiledMultivarKernel } from '../calculus/jit-compiler';
import type { Viewport3DBounds } from '../../types/state';
import type { SurfaceMeshResult } from './explicit-surface-mesher';

const CUBE_EDGES: ReadonlyArray<[number, number]> = [
  // X-aligned edges
  [0, 1],
  [2, 3],
  [4, 5],
  [6, 7],
  // Y-aligned edges
  [0, 2],
  [1, 3],
  [4, 6],
  [5, 7],
  // Z-aligned edges
  [0, 4],
  [1, 5],
  [2, 6],
  [3, 7],
];

const CORNER_OFFSETS: ReadonlyArray<[number, number, number]> = [
  [0, 0, 0],
  [1, 0, 0],
  [0, 1, 0],
  [1, 1, 0],
  [0, 0, 1],
  [1, 0, 1],
  [0, 1, 1],
  [1, 1, 1],
];

export function meshImplicitSurfaceNets(
  kernel: CompiledMultivarKernel,
  params: Record<string, number>,
  bounds: Viewport3DBounds,
  resolution = 32
): SurfaceMeshResult {
  const N = Math.max(6, Math.min(64, Math.floor(resolution)));
  const G = N + 1;
  const xs = new Float64Array(G);
  const ys = new Float64Array(G);
  const zs = new Float64Array(G);
  const dx = (bounds.xMax - bounds.xMin) / N;
  const dy = (bounds.yMax - bounds.yMin) / N;
  const dz = (bounds.zMax - bounds.zMin) / N;

  for (let i = 0; i < G; i++) {
    xs[i] = bounds.xMin + i * dx;
    ys[i] = bounds.yMin + i * dy;
    zs[i] = bounds.zMin + i * dz;
  }

  const field = new Float64Array(G * G * G);
  kernel.fillGrid3D(xs, ys, zs, params, field);

  const gStrideY = G;
  const gStrideZ = G * G;
  const cStrideY = N;
  const cStrideZ = N * N;

  const cellToVert = new Int32Array(N * N * N);
  cellToVert.fill(-1);

  const posList: number[] = [];
  const normList: number[] = [];
  const uvList: number[] = [];

  const hx = dx * 0.25;
  const hy = dy * 0.25;
  const hz = dz * 0.25;

  let zMin = Number.POSITIVE_INFINITY;
  let zMax = Number.NEGATIVE_INFINITY;
  const cornerVals = new Float64Array(8);

  // Pass 1: Place one Surface Nets vertex per sign-changing cell
  for (let k = 0; k < N; k++) {
    const gkOff = k * gStrideZ;
    const ckOff = k * cStrideZ;
    for (let j = 0; j < N; j++) {
      const gjOff = gkOff + j * gStrideY;
      const cjOff = ckOff + j * cStrideY;
      for (let i = 0; i < N; i++) {
        const g000 = gjOff + i;
        cornerVals[0] = field[g000];
        cornerVals[1] = field[g000 + 1];
        cornerVals[2] = field[g000 + gStrideY];
        cornerVals[3] = field[g000 + gStrideY + 1];
        cornerVals[4] = field[g000 + gStrideZ];
        cornerVals[5] = field[g000 + gStrideZ + 1];
        cornerVals[6] = field[g000 + gStrideZ + gStrideY];
        cornerVals[7] = field[g000 + gStrideZ + gStrideY + 1];

        let mask = 0;
        let allFinite = true;
        for (let c = 0; c < 8; c++) {
          const val = cornerVals[c];
          if (!Number.isFinite(val)) {
            allFinite = false;
            break;
          }
          if (val < 0) mask |= 1 << c;
        }
        if (!allFinite || mask === 0 || mask === 255) continue;

        let sumX = 0;
        let sumY = 0;
        let sumZ = 0;
        let count = 0;
        let maxEdgeAbs = 0;

        for (let e = 0; e < 12; e++) {
          const [c0, c1] = CUBE_EDGES[e];
          const b0 = (mask >> c0) & 1;
          const b1 = (mask >> c1) & 1;
          if (b0 === b1) continue;

          const v0 = cornerVals[c0];
          const v1 = cornerVals[c1];
          const edgeAbs = Math.max(Math.abs(v0), Math.abs(v1));
          if (edgeAbs > maxEdgeAbs) maxEdgeAbs = edgeAbs;
          const denom = v0 - v1;
          const t = Math.abs(denom) > 1e-12 ? Math.min(Math.max(v0 / denom, 0.0), 1.0) : 0.5;

          const o0 = CORNER_OFFSETS[c0];
          const o1 = CORNER_OFFSETS[c1];
          sumX += o0[0] + t * (o1[0] - o0[0]);
          sumY += o0[1] + t * (o1[1] - o0[1]);
          sumZ += o0[2] + t * (o1[2] - o0[2]);
          count++;
        }

        if (count === 0) continue;

        const invC = 1.0 / count;
        const vx = xs[i] + sumX * invC * dx;
        const vy = ys[j] + sumY * invC * dy;
        const vz = zs[k] + sumZ * invC * dz;

        // Pole / singularity filter: across a true zero-crossing F=0, |F(vx,vy,vz)| is small;
        // across a vertical asymptote (e.g. 1/x + 1/y + 1/z = 1), F blows up or becomes NaN!
        const fVert = kernel.eval3(vx, vy, vz, params);
        if (!Number.isFinite(fVert) || (maxEdgeAbs > 1e-6 && Math.abs(fVert) > maxEdgeAbs * 1.25)) {
          continue;
        }

        // Evaluate smooth analytic-grade gradient ∇F at (vx, vy, vz)
        const gx =
          (kernel.eval3(vx + hx, vy, vz, params) - kernel.eval3(vx - hx, vy, vz, params)) /
          (2.0 * hx);
        const gy =
          (kernel.eval3(vx, vy + hy, vz, params) - kernel.eval3(vx, vy - hy, vz, params)) /
          (2.0 * hy);
        const gz =
          (kernel.eval3(vx, vy, vz + hz, params) - kernel.eval3(vx, vy, vz - hz, params)) /
          (2.0 * hz);

        let nx = gx;
        let ny = gy;
        let nz = gz;
        if (!Number.isFinite(nx) || !Number.isFinite(ny) || !Number.isFinite(nz)) {
          // Fallback to cell corner differences
          nx =
            cornerVals[1] +
            cornerVals[3] +
            cornerVals[5] +
            cornerVals[7] -
            (cornerVals[0] + cornerVals[2] + cornerVals[4] + cornerVals[6]);
          ny =
            cornerVals[2] +
            cornerVals[3] +
            cornerVals[6] +
            cornerVals[7] -
            (cornerVals[0] + cornerVals[1] + cornerVals[4] + cornerVals[5]);
          nz =
            cornerVals[4] +
            cornerVals[5] +
            cornerVals[6] +
            cornerVals[7] -
            (cornerVals[0] + cornerVals[1] + cornerVals[2] + cornerVals[3]);
        }
        const nLen = Math.hypot(nx, ny, nz);
        if (nLen > 1e-12) {
          const invLen = 1.0 / nLen;
          nx *= invLen;
          ny *= invLen;
          nz *= invLen;
        } else {
          nx = 0;
          ny = 0;
          nz = 1;
        }

        const vertIdx = posList.length / 3;
        cellToVert[cjOff + i] = vertIdx;
        posList.push(vx, vy, vz);
        normList.push(nx, ny, nz);
        uvList.push(vx, vy);

        if (vz < zMin) zMin = vz;
        if (vz > zMax) zMax = vz;
      }
    }
  }

  // Pass 2: Emit quads for every interior grid edge that changes sign
  const indices: number[] = [];

  const emitQuad = (a: number, b: number, c: number, d: number, flip: boolean): void => {
    if (a < 0 || b < 0 || c < 0 || d < 0) return;
    // Choose shorter diagonal for better triangle aspect ratio
    const ax = posList[a * 3];
    const ay = posList[a * 3 + 1];
    const az = posList[a * 3 + 2];
    const bx = posList[b * 3];
    const by = posList[b * 3 + 1];
    const bz = posList[b * 3 + 2];
    const cx = posList[c * 3];
    const cy = posList[c * 3 + 1];
    const cz = posList[c * 3 + 2];
    const dxp = posList[d * 3];
    const dyp = posList[d * 3 + 1];
    const dzp = posList[d * 3 + 2];

    const dAC = (ax - cx) * (ax - cx) + (ay - cy) * (ay - cy) + (az - cz) * (az - cz);
    const dBD = (bx - dxp) * (bx - dxp) + (by - dyp) * (by - dyp) + (bz - dzp) * (bz - dzp);

    if (dAC <= dBD) {
      if (!flip) {
        indices.push(a, b, c, a, c, d);
      } else {
        indices.push(a, c, b, a, d, c);
      }
    } else {
      if (!flip) {
        indices.push(b, c, d, b, d, a);
      } else {
        indices.push(b, d, c, b, a, d);
      }
    }
  };

  // X-aligned interior edges: (i, j, k) -> (i+1, j, k), shared by cells (i, j-1..j, k-1..k)
  for (let k = 1; k < N; k++) {
    for (let j = 1; j < N; j++) {
      for (let i = 0; i < N; i++) {
        const g0 = k * gStrideZ + j * gStrideY + i;
        const v0 = field[g0];
        const v1 = field[g0 + 1];
        if (!Number.isFinite(v0) || !Number.isFinite(v1)) continue;
        if (v0 < 0 === v1 < 0) continue;

        const c00 = (k - 1) * cStrideZ + (j - 1) * cStrideY + i;
        const c10 = (k - 1) * cStrideZ + j * cStrideY + i;
        const c11 = k * cStrideZ + j * cStrideY + i;
        const c01 = k * cStrideZ + (j - 1) * cStrideY + i;
        // +X normal aligns with +∇F when v0 < 0 and v1 >= 0
        emitQuad(cellToVert[c00], cellToVert[c10], cellToVert[c11], cellToVert[c01], v0 >= 0);
      }
    }
  }

  // Y-aligned interior edges: (i, j, k) -> (i, j+1, k), shared by cells (i-1..i, j, k-1..k)
  for (let k = 1; k < N; k++) {
    for (let j = 0; j < N; j++) {
      for (let i = 1; i < N; i++) {
        const g0 = k * gStrideZ + j * gStrideY + i;
        const v0 = field[g0];
        const v1 = field[g0 + gStrideY];
        if (!Number.isFinite(v0) || !Number.isFinite(v1)) continue;
        if (v0 < 0 === v1 < 0) continue;

        const c00 = (k - 1) * cStrideZ + j * cStrideY + (i - 1);
        const c01 = k * cStrideZ + j * cStrideY + (i - 1);
        const c11 = k * cStrideZ + j * cStrideY + i;
        const c10 = (k - 1) * cStrideZ + j * cStrideY + i;
        emitQuad(cellToVert[c00], cellToVert[c01], cellToVert[c11], cellToVert[c10], v0 >= 0);
      }
    }
  }

  // Z-aligned interior edges: (i, j, k) -> (i, j, k+1), shared by cells (i-1..i, j-1..j, k)
  for (let k = 0; k < N; k++) {
    for (let j = 1; j < N; j++) {
      for (let i = 1; i < N; i++) {
        const g0 = k * gStrideZ + j * gStrideY + i;
        const v0 = field[g0];
        const v1 = field[g0 + gStrideZ];
        if (!Number.isFinite(v0) || !Number.isFinite(v1)) continue;
        if (v0 < 0 === v1 < 0) continue;

        const c00 = k * cStrideZ + (j - 1) * cStrideY + (i - 1);
        const c10 = k * cStrideZ + (j - 1) * cStrideY + i;
        const c11 = k * cStrideZ + j * cStrideY + i;
        const c01 = k * cStrideZ + j * cStrideY + (i - 1);
        emitQuad(cellToVert[c00], cellToVert[c10], cellToVert[c11], cellToVert[c01], v0 >= 0);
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
    positions: new Float32Array(posList),
    normals: new Float32Array(normList),
    indices: new Uint32Array(indices),
    uvs: new Float32Array(uvList),
    zMin,
    zMax,
  };
}
