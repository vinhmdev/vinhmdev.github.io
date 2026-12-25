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

export interface AdaptiveParametricCurveOptions {
  bounds: Viewport3DBounds;
  maxDepth?: number;
  maxPoints?: number;
  seedSegments?: number;
  domainPredicate?: (t: number) => boolean;
  strictMin?: boolean;
  strictMax?: boolean;
  /** Optional explicit Float64 origin offset subtracted before writing Float32 positions */
  originOffset?: [number, number, number];
}

export interface SampleParametricCurve3DResult {
  positions: Float32Array;
  paramValues: Float32Array;
  tangents: Float32Array;
  originOffset: [number, number, number];
  pointCount: number;
  breakCount: number;
  isDegeneratePoint: boolean;
  seamClosed: boolean;
}

interface CurveSample {
  t: number;
  x: number;
  y: number;
  z: number;
  valid: boolean;
}

/**
 * Adaptive 3D parametric curve sampler with:
 * - Adaptive chord/curvature subdivision (`maxDepth = 6`, hard cap `maxPoints = 4096`)
 * - 2-tier discontinuity splitting (Tier a: asymptote/divergence, Tier b: finite step jump)
 * - 14-step domain boundary bisection at `NaN <-> finite` transitions
 * - Seam closure when `dist(p(tMin), p(tMax)) < 1e-4 * maxSpan`
 * - Degenerate constant-curve marker fallback (`r(t) = (1, 1, 1)`)
 * - Exact Liang–Barsky 3D bounding-box clipping in Float64
 * - Float64 -> Float32 CPU origin shift for far-from-origin (`1e6`) & micro (`1e-6`) precision
 */
export function sampleParametricCurve3DAdaptive(
  kx: CompiledMultivarKernel,
  ky: CompiledMultivarKernel,
  kz: CompiledMultivarKernel,
  params: Record<string, number>,
  tRange: [number, number],
  options: AdaptiveParametricCurveOptions
): SampleParametricCurve3DResult {
  const {
    bounds,
    maxDepth = 6,
    maxPoints = 4096,
    seedSegments = 128,
    domainPredicate,
    strictMin = false,
    strictMax = false,
  } = options;

  const originOffset: [number, number, number] = options.originOffset ?? [
    (bounds.xMin + bounds.xMax) * 0.5,
    (bounds.yMin + bounds.yMax) * 0.5,
    (bounds.zMin + bounds.zMax) * 0.5,
  ];
  const [ox, oy, oz] = originOffset;
  const maxSpan = getBoundsMaxSpan(bounds);
  const coordGuard = Math.max(maxSpan * 1e6, 1e12);
  const [rawTMin, rawTMax] = tRange;

  const emptyResult = (isDegeneratePoint = false): SampleParametricCurve3DResult => ({
    positions: new Float32Array(0),
    paramValues: new Float32Array(0),
    tangents: new Float32Array(0),
    originOffset,
    pointCount: 0,
    breakCount: 0,
    isDegeneratePoint,
    seamClosed: false,
  });

  if (!Number.isFinite(rawTMin) || !Number.isFinite(rawTMax) || rawTMin > rawTMax) {
    return emptyResult();
  }

  const evalAt = (t: number): CurveSample => {
    if (domainPredicate && !domainPredicate(t)) {
      return { t, x: NaN, y: NaN, z: NaN, valid: false };
    }
    const x = kx.eval1(t, params);
    const y = ky.eval1(t, params);
    const z = kz.eval1(t, params);
    const valid =
      Number.isFinite(x) &&
      Number.isFinite(y) &&
      Number.isFinite(z) &&
      Math.abs(x - ox) <= coordGuard &&
      Math.abs(y - oy) <= coordGuard &&
      Math.abs(z - oz) <= coordGuard;
    return { t, x, y, z, valid };
  };

  const tSpan = rawTMax - rawTMin;
  if (tSpan === 0) {
    if (strictMin || strictMax) return emptyResult();
    const s = evalAt(rawTMin);
    if (!s.valid || !isPointInsideBounds3D(s.x, s.y, s.z, bounds, maxSpan * 1e-6)) {
      return emptyResult();
    }
    return {
      positions: new Float32Array([s.x - ox, s.y - oy, s.z - oz]),
      paramValues: new Float32Array([s.t]),
      tangents: new Float32Array([0, 0, 0]),
      originOffset,
      pointCount: 1,
      breakCount: 0,
      isDegeneratePoint: true,
      seamClosed: false,
    };
  }

  // Nudge endpoints inward slightly for strict open intervals `{a < t < b}`
  const epsEdge = Math.max(tSpan * 1e-7, 1e-12);
  const tMin = strictMin ? rawTMin + epsEdge : rawTMin;
  const tMax = strictMax ? rawTMax - epsEdge : rawTMax;
  if (tMin >= tMax) return emptyResult();

  const effSpan = tMax - tMin;
  const chordTol = maxSpan * 0.004;
  const sinBendTol = Math.sin((6 * Math.PI) / 180);
  const cosBendTolSq = 1 - sinBendTol * sinBendTol;
  const dtMin = Math.max(effSpan / 65536, 1e-12 * Math.max(1, Math.abs(tMin), Math.abs(tMax)));

  const computeTangent = (t: number, centerSample?: CurveSample): [number, number, number] => {
    const h = Math.max(effSpan * 1e-5, 1e-7 * Math.max(1, Math.abs(t)));
    const tL = Math.max(tMin, t - h);
    const tR = Math.min(tMax, t + h);
    const sL = tL === t && centerSample ? centerSample : evalAt(tL);
    const sR = tR === t && centerSample ? centerSample : evalAt(tR);
    if (sL.valid && sR.valid && tR > tL) {
      const inv = 1 / (tR - tL);
      return [(sR.x - sL.x) * inv, (sR.y - sL.y) * inv, (sR.z - sL.z) * inv];
    }
    if (centerSample?.valid && sR.valid && tR > t) {
      const inv = 1 / (tR - t);
      return [(sR.x - centerSample.x) * inv, (sR.y - centerSample.y) * inv, (sR.z - centerSample.z) * inv];
    }
    if (centerSample?.valid && sL.valid && t > tL) {
      const inv = 1 / (t - tL);
      return [(centerSample.x - sL.x) * inv, (centerSample.y - sL.y) * inv, (centerSample.z - sL.z) * inv];
    }
    return [0, 0, 0];
  };

  // Seed grid used both for adaptive recursion and robust median segment length baseline
  const nSeeds = Math.max(8, Math.min(seedSegments, Math.max(8, Math.floor(maxPoints / 2))));
  const seeds: CurveSample[] = new Array(nSeeds + 1);
  for (let i = 0; i <= nSeeds; i++) {
    seeds[i] = evalAt(tMin + (i / nSeeds) * effSpan);
  }

  const seedDists: number[] = [];
  for (let i = 0; i < nSeeds; i++) {
    const a = seeds[i];
    const b = seeds[i + 1];
    if (a.valid && b.valid) {
      seedDists.push(Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z));
    }
  }
  seedDists.sort((a, b) => a - b);
  const medianSeedDist =
    seedDists.length > 0 ? seedDists[Math.floor(seedDists.length * 0.5)] : 0;

  const rawSamples: (CurveSample | null)[] = [];
  let lastWasBreak = true;
  let budgetLeft = Math.max(4, maxPoints);

  const pushSample = (s: CurveSample): void => {
    if (!s.valid) {
      pushBreak();
      return;
    }
    if (budgetLeft <= 0) return;
    rawSamples.push(s);
    lastWasBreak = false;
    budgetLeft--;
  };

  const pushBreak = (): void => {
    if (!lastWasBreak) {
      rawSamples.push(null);
      lastWasBreak = true;
    }
  };

  const bisectBoundary = (
    a: CurveSample,
    b: CurveSample
  ): { validEdge: CurveSample | null } => {
    let lo = a;
    let hi = b;
    for (let it = 0; it < 14; it++) {
      const midT = 0.5 * (lo.t + hi.t);
      if (midT === lo.t || midT === hi.t) break;
      const mid = evalAt(midT);
      if (mid.valid === lo.valid) {
        lo = mid;
      } else {
        hi = mid;
      }
    }
    return { validEdge: lo.valid ? lo : hi.valid ? hi : null };
  };

  const bisectJumpOrPole = (
    a: CurveSample,
    b: CurveSample
  ): { isDiscontinuity: boolean; left: CurveSample; right: CurveSample } => {
    const origDist = Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
    let lo = a;
    let hi = b;
    for (let it = 0; it < 16; it++) {
      const dt = hi.t - lo.t;
      if (dt <= dtMin) break;
      const midT = 0.5 * (lo.t + hi.t);
      if (midT === lo.t || midT === hi.t) break;
      const mid = evalAt(midT);
      if (!mid.valid) {
        return { isDiscontinuity: true, left: lo, right: hi };
      }
      const dL = Math.hypot(mid.x - lo.x, mid.y - lo.y, mid.z - lo.z);
      const dR = Math.hypot(hi.x - mid.x, hi.y - mid.y, hi.z - mid.z);
      if (dL >= dR) {
        hi = mid;
      } else {
        lo = mid;
      }
    }
    const finalDist = Math.hypot(hi.x - lo.x, hi.y - lo.y, hi.z - lo.z);
    // Discontinuity if the gap fails to shrink to 0 (finite step jump or pole blowup)
    const isDiscontinuity =
      (origDist > 1e-12 && finalDist > 0.25 * origDist && finalDist > maxSpan * 1e-4) ||
      finalDist > maxSpan * 2.0;
    return { isDiscontinuity, left: lo, right: hi };
  };

  const subdivide = (
    a: CurveSample,
    b: CurveSample,
    depth: number,
    minReserve = 0
  ): void => {
    if (budgetLeft <= 0) return;

    const canRecurse = depth < maxDepth && budgetLeft - minReserve > 2;
    const depthDiv = 1 << Math.min(depth, 20);
    const localBaseline =
      medianSeedDist > 1e-12 ? medianSeedDist / depthDiv : maxSpan / (nSeeds * depthDiv);

    if (!a.valid && !b.valid) {
      pushBreak();
      return;
    }

    // Domain boundary transition (NaN <-> finite): 14-step bisection
    if (a.valid !== b.valid) {
      const { validEdge } = bisectBoundary(a, b);
      if (a.valid) {
        if (validEdge) pushSample(validEdge);
        pushBreak();
      } else {
        pushBreak();
        if (validEdge) {
          pushSample(validEdge);
          if (validEdge.t < b.t) {
            if (canRecurse) {
              subdivide(validEdge, b, depth + 1, minReserve);
            } else {
              pushSample(b);
            }
          }
        } else {
          pushSample(b);
        }
      }
      return;
    }

    const dAB = Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
    const midT = 0.5 * (a.t + b.t);
    if (midT === a.t || midT === b.t || b.t - a.t <= dtMin) {
      const midCheck = evalAt(midT);
      if (!midCheck.valid || dAB > Math.max(localBaseline * 6, maxSpan * 0.5)) {
        pushBreak();
      } else {
        pushSample(b);
      }
      return;
    }

    const mid = evalAt(midT);

    // Tier (a): asymptote / non-finite midpoint divergence
    if (!mid.valid) {
      if (canRecurse) {
        subdivide(a, mid, depth + 1, minReserve);
        subdivide(mid, b, depth + 1, minReserve);
      } else {
        pushBreak();
      }
      return;
    }

    const dAM = Math.hypot(mid.x - a.x, mid.y - a.y, mid.z - a.z);
    const dMB = Math.hypot(b.x - mid.x, b.y - mid.y, b.z - mid.z);
    const maxHalf = Math.max(dAM, dMB);
    const minHalf = Math.min(dAM, dMB);

    // Check Tier (a) branch-flipping divergence OR Tier (b) finite step jump
    const isDivergentMid = dAB > 1e-12 && maxHalf > 2.2 * dAB && maxHalf > maxSpan * 0.05;
    const isSpikeVsMedian = dAB > localBaseline * 4.0 && dAB > maxSpan * 1e-3;
    const isAsymmetricStep =
      maxHalf > maxSpan * 1e-3 && minHalf < 0.08 * maxHalf && maxHalf > localBaseline * 2.5;

    if (isDivergentMid || isSpikeVsMedian || isAsymmetricStep) {
      const refined = bisectJumpOrPole(a, b);
      if (refined.isDiscontinuity) {
        if (refined.left.valid && refined.left.t > a.t) {
          pushSample(refined.left);
        }
        pushBreak();
        if (refined.right.valid) {
          pushSample(refined.right);
        }
        if (b.t > refined.right.t) {
          pushSample(b);
        }
        return;
      }
      // Smooth fast curve (e.g. 40*cos(10*t)) — keep continuous and subdivide normally!
      if (canRecurse) {
        subdivide(a, mid, depth + 1, minReserve);
        subdivide(mid, b, depth + 1, minReserve);
        return;
      }
      pushSample(mid);
      pushSample(b);
      return;
    }

    // Standard adaptive chord + bend-angle curvature check
    const vx = b.x - a.x;
    const vy = b.y - a.y;
    const vz = b.z - a.z;
    const abLenSq = vx * vx + vy * vy + vz * vz;

    const wx = mid.x - a.x;
    const wy = mid.y - a.y;
    const wz = mid.z - a.z;
    const cx = wy * vz - wz * vy;
    const cy = wz * vx - wx * vz;
    const cz = wx * vy - wy * vx;
    const dPerp = abLenSq > 1e-24 ? Math.sqrt(cx * cx + cy * cy + cz * cz) / Math.sqrt(abLenSq) : dAM;

    const ux = b.x - mid.x;
    const uy = b.y - mid.y;
    const uz = b.z - mid.z;
    const len1Sq = wx * wx + wy * wy + wz * wz;
    const len2Sq = ux * ux + uy * uy + uz * uz;
    const dot = wx * ux + wy * uy + wz * uz;
    const cosSq =
      len1Sq > 1e-24 && len2Sq > 1e-24 ? (dot > 0 ? (dot * dot) / (len1Sq * len2Sq) : 0) : 1;

    if (canRecurse && (dPerp > chordTol || cosSq < cosBendTolSq)) {
      subdivide(a, mid, depth + 1, minReserve);
      subdivide(mid, b, depth + 1, minReserve);
    } else {
      if (depth >= maxDepth && dAB > Math.max(localBaseline * 3.5, maxSpan * 1e-3)) {
        const refined = bisectJumpOrPole(a, b);
        if (refined.isDiscontinuity) {
          if (refined.left.valid && refined.left.t > a.t) {
            pushSample(refined.left);
          }
          pushBreak();
          if (refined.right.valid) {
            pushSample(refined.right);
          }
          if (b.t > refined.right.t) {
            pushSample(b);
          }
          return;
        }
      }
      pushSample(mid);
      pushSample(b);
    }
  };

  if (seeds[0].valid) {
    pushSample(seeds[0]);
  }
  for (let i = 0; i < nSeeds && budgetLeft > 0; i++) {
    const minReserve = 2 * (nSeeds - 1 - i);
    subdivide(seeds[i], seeds[i + 1], 0, minReserve);
  }

  // Extract valid points for degenerate constant-curve & seam-closure checks
  let firstValidIdx = -1;
  let lastValidIdx = -1;
  let finiteCount = 0;
  for (let i = 0; i < rawSamples.length; i++) {
    if (rawSamples[i] !== null) {
      if (firstValidIdx === -1) firstValidIdx = i;
      lastValidIdx = i;
      finiteCount++;
    }
  }
  if (firstValidIdx === -1) return emptyResult();

  const firstS = rawSamples[firstValidIdx]!;
  let maxDispFromFirst = 0;
  for (let i = firstValidIdx + 1; i <= lastValidIdx; i++) {
    const s = rawSamples[i];
    if (!s) continue;
    const d = Math.hypot(s.x - firstS.x, s.y - firstS.y, s.z - firstS.z);
    if (d > maxDispFromFirst) maxDispFromFirst = d;
  }

  if (maxDispFromFirst <= maxSpan * 1e-6) {
    if (!isPointInsideBounds3D(firstS.x, firstS.y, firstS.z, bounds, maxSpan * 1e-6)) {
      return emptyResult();
    }
    return {
      positions: new Float32Array([firstS.x - ox, firstS.y - oy, firstS.z - oz]),
      paramValues: new Float32Array([firstS.t]),
      tangents: new Float32Array([0, 0, 0]),
      originOffset,
      pointCount: 1,
      breakCount: 0,
      isDegeneratePoint: true,
      seamClosed: false,
    };
  }

  // Seam closure when loop endpoints meet within 1e-4 * maxSpan
  let seamClosed = false;
  const lastS = rawSamples[lastValidIdx]!;
  if (
    finiteCount >= 3 &&
    firstValidIdx === 0 &&
    lastValidIdx === rawSamples.length - 1
  ) {
    const endDist = Math.hypot(lastS.x - firstS.x, lastS.y - firstS.y, lastS.z - firstS.z);
    if (endDist < maxSpan * 1e-4) {
      rawSamples[lastValidIdx] = { ...lastS, x: firstS.x, y: firstS.y, z: firstS.z };
      seamClosed = true;
    }
  }

  // Clip every segment via Liang–Barsky in Float64, interpolate t & tangent, and write Float32 arrays
  const posOut: number[] = [];
  const tOut: number[] = [];
  const tanOut: number[] = [];
  let pointCount = 0;
  let breakCount = 0;
  let prevSample: CurveSample | null = null;
  let prevTan: [number, number, number] = [0, 0, 0];
  let outBroken = true;

  const pushVertex = (
    x: number,
    y: number,
    z: number,
    tVal: number,
    tx: number,
    ty: number,
    tz: number
  ): void => {
    if (pointCount >= maxPoints) return;
    posOut.push(x - ox, y - oy, z - oz);
    tOut.push(tVal);
    tanOut.push(tx, ty, tz);
    pointCount++;
    outBroken = false;
  };

  const pushOutBreak = (): void => {
    if (!outBroken) {
      posOut.push(NaN, NaN, NaN);
      tOut.push(NaN);
      tanOut.push(NaN, NaN, NaN);
      breakCount++;
      outBroken = true;
    }
  };

  for (let i = 0; i < rawSamples.length && pointCount < maxPoints; i++) {
    const cur = rawSamples[i];
    if (cur === null) {
      pushOutBreak();
      prevSample = null;
      continue;
    }
    const curTan = computeTangent(cur.t, cur);
    if (prevSample !== null) {
      const clipped = clipSegment3DLiangBarsky(
        prevSample.x,
        prevSample.y,
        prevSample.z,
        cur.x,
        cur.y,
        cur.z,
        bounds
      );
      if (!clipped) {
        pushOutBreak();
      } else {
        if (outBroken) {
          const entryT = prevSample.t + clipped.t0 * (cur.t - prevSample.t);
          const entryTan: [number, number, number] = [
            prevTan[0] + clipped.t0 * (curTan[0] - prevTan[0]),
            prevTan[1] + clipped.t0 * (curTan[1] - prevTan[1]),
            prevTan[2] + clipped.t0 * (curTan[2] - prevTan[2]),
          ];
          pushVertex(
            clipped.ax,
            clipped.ay,
            clipped.az,
            entryT,
            entryTan[0],
            entryTan[1],
            entryTan[2]
          );
        }
        const exitT = prevSample.t + clipped.t1 * (cur.t - prevSample.t);
        const exitTan: [number, number, number] = [
          prevTan[0] + clipped.t1 * (curTan[0] - prevTan[0]),
          prevTan[1] + clipped.t1 * (curTan[1] - prevTan[1]),
          prevTan[2] + clipped.t1 * (curTan[2] - prevTan[2]),
        ];
        pushVertex(
          clipped.bx,
          clipped.by,
          clipped.bz,
          exitT,
          exitTan[0],
          exitTan[1],
          exitTan[2]
        );
        if (clipped.t1 < 1.0 - 1e-12) {
          pushOutBreak();
        }
      }
    }
    prevSample = cur;
    prevTan = curTan;
  }

  return {
    positions: new Float32Array(posOut),
    paramValues: new Float32Array(tOut),
    tangents: new Float32Array(tanOut),
    originOffset,
    pointCount,
    breakCount,
    isDegeneratePoint: false,
    seamClosed,
  };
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
