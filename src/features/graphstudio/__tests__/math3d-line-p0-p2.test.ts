/**
 * Vitest Automated Test Suite — GraphStudio 3D Line P0–P2.
 *
 * Covers:
 * - Parser & classifier: scientific notation, domain restrictions, 1-var 3D tuples,
 *   implicit multiplication (`2t`, `sin t`), `\vec{r}(t)`, `round(t)`, negative/reversed/empty domains
 * - Adaptive parametric 3D sampler: tight helix, chirp, `sin(1/t)` hard cap (`<= 4096`)
 * - 2-tier discontinuity detection (`1/t`, `tan(t)`, `floor(t)`, `round(t)`, `sign(t)`, piecewise),
 *   14-step domain boundary bisection (`sqrt(t)`, `ln(t)`), smooth fast curve `40*cos(10*t)` continuity
 * - Exact Liang–Barsky 3D bounding-box clipping & removal of `1e5` cap
 * - Far-from-origin Float64->Float32 origin shift (`TC-40`), micro `1e-6` scale, scientific tick labels,
 *   `Equal Aspect` vs `Box Fit` scene transform
 * - Degenerate constant curve `(1, 1, 1)` fallback & closed-loop seam closure
 * - Outlier-resistant 5%–95% `computeAutoFitBounds3D`
 * - JIT AST complexity / depth / big-operator safety guards (`TC-36`)
 * - URL codec round-trip (`lineWidth`, `lineStyle`, `paramRange`, `viewport3D`, `aspectMode3D`)
 *   and `SharePublishModal` >2000-char warning
 * - Derivative button filtering in SSR `ExpressionSidebar`
 */
import { h } from 'preact';
import renderToString from 'preact-render-to-string';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import enDict from '../i18n/en.json';

vi.mock('../scripts/i18n-client', () => ({
  t: (key: string): string => (enDict as Record<string, string>)[key] ?? key,
}));

vi.mock('@shared/firebase/config', () => ({
  isFirebaseConfigured: false,
  db: null,
}));

vi.mock('@shared/firebase/app', () => ({
  getFirebaseApp: () => null,
}));

vi.mock('@shared/paste/crypto', () => ({
  encrypt: vi.fn(),
  decrypt: vi.fn(),
  generateKey: vi.fn(),
  keyToString: vi.fn(() => 'k'),
  keyFromString: vi.fn(),
}));

vi.mock('@shared/paste/payload', () => ({
  encodePayload: vi.fn(),
  decodePayload: vi.fn(),
}));

vi.mock('@shared/paste/store', () => ({
  createPaste: vi.fn(),
  fetchPaste: vi.fn(),
  updatePaste: vi.fn(),
}));

vi.mock('@shared/paste-share/history', () => ({
  createDocStore: () => ({
    getDocs: () => [],
    saveDoc: () => {},
    removeDoc: () => {},
  }),
}));

import {
  compileJet2Kernel,
  compileMultivarKernel,
  MAX_AST_DEPTH,
  validateAstComplexity,
} from '../core/calculus/jit-compiler';
import {
  clipSegment3DLiangBarsky,
  sampleParametricCurve3DAdaptive,
} from '../core/geometry3d/parametric-mesher';
import {
  classifyLatexExpression,
  parseNumericOrConstExpr,
} from '../core/parser/ast-classifier';
import { formatExpressionForKatex } from '../core/parser/cortex-setup';
import { computeNiceStep, formatTickLabel } from '../renderers/math3d/axes-box';
import {
  computeAutoFitBounds3D,
  createSceneTransform,
  DEFAULT_VIEWPORT_3D,
  formatMath3DObjectLabel,
  mathToSceneThree,
  sceneThreeToMath,
} from '../renderers/math3d/three-types';
import {
  clearManualSnapshotFromLocalStorage,
  loadManualSnapshotFromLocalStorage,
  loadStateFromLocalStorage,
  MANUAL_SAVE_STORAGE_KEY_V2,
  saveManualSnapshotToLocalStorage,
  STORAGE_KEY_V2,
} from '../state/local-persistence';
import { createInitialGraphState, graphStore } from '../state/store';
import {
  decodeStateFromUrlHashSync,
  encodeStateToUrlHashSync,
  MAX_STATELESS_URL_CHARS,
} from '../state/url-codec';
import type { MathJsonExpr } from '../types/math';
import type { Math3DCurvePacket, Viewport3DBounds } from '../types/state';
import { ExpressionSidebar } from '../ui/ExpressionSidebar';
import { SharePublishModal } from '../ui/SharePublishModal';
import { executeComputeJob } from '../worker/compute.worker';

function compileCurve(latex: string, varName = 't') {
  const cls = classifyLatexExpression(latex);
  expect(cls.valid).toBe(true);
  expect(cls.plotKind).toBe('parametric_curve_3d');
  const [kx, ky, kz] = cls.tupleComponents!.map((c) => compileMultivarKernel(c, [varName]));
  return { cls, kx, ky, kz };
}

describe('P0 — Parser & Classifier 3D Line Fixes', () => {
  it('parses scientific notation without splitting `1e-6` into `1e - 6` while preserving `2e-x`', () => {
    const c1 = classifyLatexExpression('r(t) = (1e-6 \\cdot t, 1e+6, 2.5E-4 \\cdot t)');
    expect(c1.valid).toBe(true);
    expect(c1.plotKind).toBe('parametric_curve_3d');
    const [kx, ky, kz] = c1.tupleComponents!.map((c) => compileMultivarKernel(c, ['t']));
    expect(kx.eval1(1, {})).toBeCloseTo(1e-6, 12);
    expect(ky.eval1(0, {})).toBeCloseTo(1e6, 4);
    expect(kz.eval1(2, {})).toBeCloseTo(5e-4, 12);

    const katexStr = formatExpressionForKatex('1e-6 + 2.5E+4');
    expect(katexStr).toContain('1 \\times 10^{-6}');
    expect(katexStr).toContain('2.5 \\times 10^{+4}');

    // Ensure `2e-x` still parses as `2 * e - x`, not scientific notation
    const c2 = classifyLatexExpression('y = 2e-x');
    expect(c2.valid).toBe(true);
    const k2 = compileMultivarKernel(c2.stabilizedExpr, ['x']);
    expect(k2.eval1(1, {})).toBeCloseTo(2 * Math.E - 1, 10);
  });

  it('classifies 3D tuples with 1 free variable (`s`, `u`, `theta`, `k`) as parametric_curve_3d', () => {
    const sCurve = classifyLatexExpression('(\\cos(s), \\sin(s), s)');
    expect(sCurve.valid).toBe(true);
    expect(sCurve.plotKind).toBe('parametric_curve_3d');
    expect(sCurve.independentVars).toEqual(['s']);
    expect(sCurve.symbols.filter((sym) => sym.role === 'param')).toHaveLength(0);

    const uCurve = classifyLatexExpression('(\\cos(u), \\sin(u), u)');
    expect(uCurve.valid).toBe(true);
    expect(uCurve.plotKind).toBe('parametric_curve_3d');
    expect(uCurve.independentVars).toEqual(['u']);

    const thetaCurve = classifyLatexExpression('(\\cos(\\theta), \\sin(\\theta), \\theta / 2)');
    expect(thetaCurve.valid).toBe(true);
    expect(thetaCurve.plotKind).toBe('parametric_curve_3d');
    expect(thetaCurve.independentVars).toEqual(['theta']);

    const kCurve = classifyLatexExpression('(\\cos(k), \\sin(k), k)');
    expect(kCurve.valid).toBe(true);
    expect(kCurve.plotKind).toBe('parametric_curve_3d');
    expect(kCurve.independentVars).toEqual(['k']);

    // Static point stays point_3d
    const pt = classifyLatexExpression('P = (1, 2, 3)');
    expect(pt.valid).toBe(true);
    expect(pt.plotKind).toBe('point_3d');
  });

  it('supports domain restriction syntax `{a <= t <= b}`, strict `{a < t < b}`, negative/reversed/empty domains', () => {
    const closed = classifyLatexExpression('(\\cos(t), \\sin(t), t) \\{0 \\le t \\le 20\\}');
    expect(closed.valid).toBe(true);
    expect(closed.plotKind).toBe('parametric_curve_3d');
    expect(closed.domainRange).toEqual([0, 20]);
    expect(closed.domainStrictMin).toBeUndefined();
    expect(closed.domainStrictMax).toBeUndefined();

    const open = classifyLatexExpression('(\\cos(t), \\sin(t), t) \\{-\\pi < t < \\pi\\}');
    expect(open.valid).toBe(true);
    expect(open.domainRange?.[0]).toBeCloseTo(-Math.PI, 10);
    expect(open.domainRange?.[1]).toBeCloseTo(Math.PI, 10);
    expect(open.domainStrictMin).toBe(true);
    expect(open.domainStrictMax).toBe(true);

    const neg = classifyLatexExpression('(t, t^2, 0) \\{-10 <= t <= -2\\}');
    expect(neg.valid).toBe(true);
    expect(neg.domainRange).toEqual([-10, -2]);

    const reversed = classifyLatexExpression('(t, 0, 0) \\{5 <= t <= -2\\}');
    expect(reversed.valid).toBe(false);
    expect(reversed.errorMessage).toMatch(/Invalid domain/i);

    const emptyStrict = classifyLatexExpression('(t, 0, 0) \\{3 < t < 3\\}');
    expect(emptyStrict.valid).toBe(false);
    expect(emptyStrict.errorMessage).toMatch(/Empty domain/i);

    const singlePoint = classifyLatexExpression('(t, 1, 2) \\{3 <= t <= 3\\}');
    expect(singlePoint.valid).toBe(true);
    expect(singlePoint.domainRange).toEqual([3, 3]);
  });

  it('handles implicit multiplication (`2t`, `sin t`, `cos 2t`) and LaTeX `\\vec{r}(t)`', () => {
    const vecCurve = classifyLatexExpression('\\vec{r}(t) = (\\cos t, \\sin t, 2t)');
    expect(vecCurve.valid).toBe(true);
    expect(vecCurve.plotKind).toBe('parametric_curve_3d');
    expect(vecCurve.independentVars).toEqual(['t']);
    expect(vecCurve.isVector3D).toBeUndefined();
    const [kx, ky, kz] = vecCurve.tupleComponents!.map((c) => compileMultivarKernel(c, ['t']));
    expect(kx.eval1(Math.PI / 3, {})).toBeCloseTo(0.5, 10);
    expect(ky.eval1(Math.PI / 6, {})).toBeCloseTo(0.5, 10);
    expect(kz.eval1(3, {})).toBeCloseTo(6, 10);

    const mulTrig = classifyLatexExpression('(cos 2t, sin t, 0)');
    expect(mulTrig.valid).toBe(true);
    const [mx, my] = mulTrig.tupleComponents!.map((c) => compileMultivarKernel(c, ['t']));
    expect(mx.eval1(Math.PI / 4, {})).toBeCloseTo(0, 10);
    expect(my.eval1(Math.PI / 2, {})).toBeCloseTo(1, 10);

    const roundCls = classifyLatexExpression('(t, round(t), 0)');
    expect(roundCls.valid).toBe(true);
    expect(roundCls.plotKind).toBe('parametric_curve_3d');
  });
});

describe('P0/P1 — Adaptive Sampler, 2-Tier Discontinuities, Clipping & Extreme Scales', () => {
  it('clips 3D segments accurately with Liang–Barsky and enforces no `1e5` cap (including 90,000 & 1e6)', () => {
    const box: Viewport3DBounds = { xMin: -5, xMax: 5, yMin: -5, yMax: 5, zMin: -5, zMax: 5 };
    const hit = clipSegment3DLiangBarsky(-10, 0, 0, 10, 0, 0, box);
    expect(hit).not.toBeNull();
    expect(hit!.ax).toBeCloseTo(-5, 10);
    expect(hit!.bx).toBeCloseTo(5, 10);
    expect(hit!.t0).toBeCloseTo(0.25, 10);
    expect(hit!.t1).toBeCloseTo(0.75, 10);

    const miss = clipSegment3DLiangBarsky(6, 6, 0, 10, 10, 0, box);
    expect(miss).toBeNull();

    // Macro curve at 1e6 and 90,000 must NOT be dropped or exhibit Float32 quantization jitter
    for (const offset of [1e6, 90_000]) {
      const macroBox: Viewport3DBounds = {
        xMin: offset - 5,
        xMax: offset + 5,
        yMin: offset - 5,
        yMax: offset + 5,
        zMin: -5,
        zMax: 5,
      };
      const { kx, ky, kz } = compileCurve(`r(t) = (${offset} + \\cos(t), ${offset} + \\sin(t), t)`);
      const res = sampleParametricCurve3DAdaptive(kx, ky, kz, {}, [-3, 3], { bounds: macroBox });
      expect(res.pointCount).toBeGreaterThan(30);
      expect(res.originOffset).toEqual([offset, offset, 0]);
      for (let i = 0; i < res.positions.length; i += 3) {
        const lx = res.positions[i];
        const ly = res.positions[i + 1];
        if (!Number.isFinite(lx)) continue;
        expect(Math.abs(Math.hypot(lx, ly) - 1)).toBeLessThan(1e-4);
      }
    }

    // Pure macro helix (1e6*cos(t), 1e6*sin(t), 1e6*t) in [-2e6, 2e6]^3
    const pureMacroBox: Viewport3DBounds = {
      xMin: -2e6,
      xMax: 2e6,
      yMin: -2e6,
      yMax: 2e6,
      zMin: -2e6,
      zMax: 2e6,
    };
    const pureMacro = compileCurve('r(t) = (1e6 \\cdot \\cos(t), 1e6 \\cdot \\sin(t), 1e6 \\cdot t)');
    const pureMacroRes = sampleParametricCurve3DAdaptive(
      pureMacro.kx,
      pureMacro.ky,
      pureMacro.kz,
      {},
      [-1, 1],
      { bounds: pureMacroBox }
    );
    expect(pureMacroRes.pointCount).toBeGreaterThan(20);

    // Pure micro helix (1e-6*cos(t), 1e-6*sin(t), 1e-6*t) in [-2e-6, 2e-6]^3
    const pureMicroBox: Viewport3DBounds = {
      xMin: -2e-6,
      xMax: 2e-6,
      yMin: -2e-6,
      yMax: 2e-6,
      zMin: -2e-6,
      zMax: 2e-6,
    };
    const pureMicro = compileCurve('r(t) = (1e-6 \\cdot \\cos(t), 1e-6 \\cdot \\sin(t), 1e-6 \\cdot t)');
    const pureMicroRes = sampleParametricCurve3DAdaptive(
      pureMicro.kx,
      pureMicro.ky,
      pureMicro.kz,
      {},
      [-1, 1],
      { bounds: pureMicroBox }
    );
    expect(pureMicroRes.pointCount).toBeGreaterThan(20);
  });

  it('adaptively refines tight helix (TC-03), Lissajous (TC-04), chirp, and caps `sin(1/t)` at <= 4096 points', () => {
    const tight = compileCurve('r(t) = (3 \\cdot \\cos(20 \\cdot t), 3 \\cdot \\sin(20 \\cdot t), 0.3 \\cdot t - 2)');
    const tightRes = sampleParametricCurve3DAdaptive(tight.kx, tight.ky, tight.kz, {}, [0, 4 * Math.PI], {
      bounds: DEFAULT_VIEWPORT_3D,
      maxDepth: 6,
      maxPoints: 4096,
    });
    expect(tightRes.pointCount).toBeGreaterThan(600);
    expect(tightRes.pointCount).toBeLessThanOrEqual(4096);

    const lissajous = compileCurve(
      'r(t) = (3 \\cdot \\sin(7 \\cdot t + 0.5), 3 \\cdot \\sin(11 \\cdot t), 3 \\cdot \\sin(13 \\cdot t))'
    );
    const lissRes = sampleParametricCurve3DAdaptive(
      lissajous.kx,
      lissajous.ky,
      lissajous.kz,
      {},
      [0, 4 * Math.PI],
      { bounds: DEFAULT_VIEWPORT_3D, maxDepth: 6, maxPoints: 4096 }
    );
    expect(lissRes.pointCount).toBeGreaterThan(400);
    expect(lissRes.pointCount).toBeLessThanOrEqual(4096);

    const chirp = compileCurve('r(t) = (t, \\sin(t^2), \\cos(t^2))');
    const chirpRes = sampleParametricCurve3DAdaptive(chirp.kx, chirp.ky, chirp.kz, {}, [0, 5], {
      bounds: DEFAULT_VIEWPORT_3D,
      maxDepth: 6,
      maxPoints: 4096,
    });
    expect(chirpRes.pointCount).toBeGreaterThan(150);
    expect(chirpRes.pointCount).toBeLessThanOrEqual(4096);

    const { kx, ky, kz } = compileCurve('r(t) = (t, \\sin(1 / t), 0)');
    const t0 = performance.now();
    const res = sampleParametricCurve3DAdaptive(kx, ky, kz, {}, [-2, 2], {
      bounds: DEFAULT_VIEWPORT_3D,
      maxDepth: 6,
      maxPoints: 4096,
    });
    const elapsedMs = performance.now() - t0;
    expect(res.pointCount).toBeGreaterThan(100);
    expect(res.pointCount).toBeLessThanOrEqual(4096);
    expect(elapsedMs).toBeLessThan(200);
  });

  it('splits 2-tier discontinuities (`1/t`, `tan(t)`, `floor(t)`, `round(t)`, `sign(t)`, piecewise) while keeping `40*cos(10*t)` continuous', () => {
    const box5: Viewport3DBounds = { xMin: -5, xMax: 5, yMin: -5, yMax: 5, zMin: -5, zMax: 5 };

    for (const expr of [
      '(t, 1 / t, 0)',
      '(t, \\tan(t), 0)',
      '(t, floor(t), 0)',
      '(t, round(t), 0)',
      '(t, sign(t), 0)',
      'r(t) = (t - 6, abs(t - 6), sign(sin(3 * t)))',
      'r(t) = (t - 6, round(t), sin(t))',
      '(t, {t < 0: -1, t >= 0: 1}, 0)',
    ]) {
      const { kx, ky, kz } = compileCurve(expr);
      const tRange: [number, number] = expr.includes('t - 6') ? [2, 10] : [-4, 4];
      const res = sampleParametricCurve3DAdaptive(kx, ky, kz, {}, tRange, { bounds: box5 });
      expect(res.pointCount).toBeGreaterThan(10);
      expect(res.breakCount).toBeGreaterThanOrEqual(1);
      // Verify no NaN-free consecutive segment jumps across a step in floor/round/sign/piecewise
      if (
        expr.includes('floor') ||
        expr.includes('round') ||
        expr.includes('sign') ||
        expr.includes('{t < 0')
      ) {
        const jumpAxis = expr.includes('sign(sin') ? 2 : 1;
        for (let i = 0; i + 5 < res.positions.length; i += 3) {
          const v0 = res.positions[i + jumpAxis];
          const v1 = res.positions[i + 3 + jumpAxis];
          if (Number.isFinite(v0) && Number.isFinite(v1)) {
            expect(Math.abs(v1 - v0)).toBeLessThan(0.5);
          }
        }
      }
    }

    // Domain boundary bisection for sqrt(t) and ln(t)
    const sqrtC = compileCurve('(t, \\sqrt{t}, 0)');
    const sqrtRes = sampleParametricCurve3DAdaptive(sqrtC.kx, sqrtC.ky, sqrtC.kz, {}, [-2, 4], {
      bounds: box5,
    });
    expect(sqrtRes.pointCount).toBeGreaterThan(10);
    let firstFiniteX = NaN;
    for (let i = 0; i < sqrtRes.positions.length; i += 3) {
      if (Number.isFinite(sqrtRes.positions[i])) {
        firstFiniteX = sqrtRes.positions[i];
        break;
      }
    }
    expect(firstFiniteX).toBeGreaterThanOrEqual(0);
    expect(firstFiniteX).toBeLessThan(0.01);

    const lnC = compileCurve('(t, \\ln(t), 0)');
    const lnRes = sampleParametricCurve3DAdaptive(lnC.kx, lnC.ky, lnC.kz, {}, [-2, 4], {
      bounds: box5,
    });
    expect(lnRes.pointCount).toBeGreaterThan(10);
    let firstLnX = NaN;
    for (let i = 0; i < lnRes.positions.length; i += 3) {
      if (Number.isFinite(lnRes.positions[i])) {
        firstLnX = lnRes.positions[i];
        break;
      }
    }
    expect(firstLnX).toBeGreaterThan(0);
    expect(firstLnX).toBeLessThan(0.05);

    // Smooth fast curve `40*cos(10*t)` must remain continuous (0 NaN breaks inside wide box)
    const wideBox: Viewport3DBounds = {
      xMin: -50,
      xMax: 50,
      yMin: -50,
      yMax: 50,
      zMin: -5,
      zMax: 5,
    };
    const fastC = compileCurve('(t, 40 \\cdot \\cos(10 \\cdot t), 0)');
    const fastRes = sampleParametricCurve3DAdaptive(fastC.kx, fastC.ky, fastC.kz, {}, [0, 2], {
      bounds: wideBox,
    });
    expect(fastRes.pointCount).toBeGreaterThan(50);
    expect(fastRes.breakCount).toBe(0);
  });

  it('handles degenerate constant curve `(1, 1, 1)` fallback and closes loop seams', () => {
    const constC = classifyLatexExpression('r(t) = (1, 1, 1)');
    expect(constC.valid).toBe(true);
    const [cx, cy, cz] = constC.tupleComponents!.map((c) => compileMultivarKernel(c, ['t']));
    const constRes = sampleParametricCurve3DAdaptive(cx, cy, cz, {}, [0, 10], {
      bounds: DEFAULT_VIEWPORT_3D,
    });
    expect(constRes.isDegeneratePoint).toBe(true);
    expect(constRes.pointCount).toBe(1);

    const loopC = compileCurve('r(t) = (2 \\cdot \\cos(t), 2 \\cdot \\sin(t), 0)');
    const loopRes = sampleParametricCurve3DAdaptive(loopC.kx, loopC.ky, loopC.kz, {}, [0, 2 * Math.PI], {
      bounds: DEFAULT_VIEWPORT_3D,
    });
    expect(loopRes.seamClosed).toBe(true);
    const n = loopRes.positions.length;
    expect(loopRes.positions[n - 3]).toBeCloseTo(loopRes.positions[0], 5);
    expect(loopRes.positions[n - 2]).toBeCloseTo(loopRes.positions[1], 5);
  });

  it('supports micro `1e-6` scales, scientific tick labels, and `Equal Aspect` vs `Box Fit` transforms', () => {
    const microSpan = 2e-6;
    const step = computeNiceStep(microSpan);
    expect(step).toBeGreaterThan(0);
    expect(step).toBeLessThan(1e-5);
    expect(formatTickLabel(1e-6, microSpan)).toMatch(/1e-6/);
    expect(formatTickLabel(2.5e6, 1e6)).toMatch(/2\.5e6/);
    expect(formatTickLabel(0, microSpan)).toBe('0');

    const aniso: Viewport3DBounds = {
      xMin: -100,
      xMax: 100,
      yMin: -0.01,
      yMax: 0.01,
      zMin: -5,
      zMax: 5,
    };
    const xfEqual = createSceneTransform(aniso, 'equal');
    expect(xfEqual.scale[0]).toBeCloseTo(xfEqual.scale[1], 12);
    expect(xfEqual.scale[1]).toBeCloseTo(xfEqual.scale[2], 12);

    const xfFit = createSceneTransform(aniso, 'box_fit');
    expect(xfFit.sceneHalfExtent).toEqual([5, 5, 5]);
    const pMath: [number, number, number] = [50, 0.005, -2.5];
    const pRound = sceneThreeToMath(...mathToSceneThree(...pMath, xfFit), xfFit);
    expect(pRound[0]).toBeCloseTo(pMath[0], 8);
    expect(pRound[1]).toBeCloseTo(pMath[1], 10);
    expect(pRound[2]).toBeCloseTo(pMath[2], 8);
  });

  it('computes outlier-resistant 5%–95% Auto-Fit Bounds', () => {
    const pts: number[] = [];
    for (let i = 0; i < 100; i++) {
      // 96 points clustered in [-2, 2], 4 extreme asymptote spikes at ±1000
      const spike = i < 2 ? -1000 : i >= 98 ? 1000 : ((i - 50) / 24);
      pts.push(spike, spike * 0.5, -spike * 0.25);
    }
    const pkt: Math3DCurvePacket = {
      kind: 'curve',
      exprId: 'c1',
      color: '#f97316',
      visible: true,
      lineWidth: 2.6,
      positions: new Float32Array(pts),
    };
    const fitted = computeAutoFitBounds3D([pkt]);
    expect(fitted).not.toBeNull();
    expect(fitted!.xMin).toBeGreaterThan(-5);
    expect(fitted!.xMax).toBeLessThan(5);
  });
});

describe('P2 — JIT Safety Guards, URL Codec Round-Trip & Derivative Button Filtering', () => {
  beforeEach(() => {
    graphStore.getState().selectTemplate('T-00');
  });

  it('enforces AST node limit, nesting depth limit, and big-operator bounds (`TC-36`)', () => {
    let deep: MathJsonExpr = 'x';
    for (let i = 0; i < MAX_AST_DEPTH + 10; i++) {
      deep = ['Sin', deep];
    }
    expect(() => validateAstComplexity(deep)).toThrow(/depth/i);
    expect(() => compileJet2Kernel(deep)).toThrow(/depth/i);

    // Balanced binary AST tree: depth = 11 (< MAX_AST_DEPTH), nodes = 2047 (> MAX_AST_NODES)
    const buildBalancedTree = (depth: number): MathJsonExpr =>
      depth <= 0 ? 'x' : ['Add', buildBalancedTree(depth - 1), buildBalancedTree(depth - 1)];
    const wide = buildBalancedTree(11);
    expect(() => validateAstComplexity(wide)).toThrow(/nodes/i);

    // Nested \sum bomb returns clean invalid classification instead of hanging
    const sumBomb = classifyLatexExpression(
      '\\sum_{i=1}^{50} \\sum_{j=1}^{50} (x + i + j)'
    );
    expect(sumBomb.valid).toBe(false);
    expect(sumBomb.errorMessage).toMatch(/complexity|terms|nodes/i);

    // Worker also catches compilation errors safely
    const base = createInitialGraphState('T-00');
    const res = executeComputeJob({
      type: 'EVALUATE_FRAME',
      seq: 1,
      graphDimension: '3d',
      viewMode: 'inference',
      viewport3D: DEFAULT_VIEWPORT_3D,
      expressions: [
        {
          id: 'bad-sum',
          latex: '\\sum_{i=1}^{50} \\sum_{j=1}^{50} (x + i + j)',
          color: '#ef4444',
          visible: true,
          showFirstDerivative: false,
          showSecondDerivative: false,
        },
      ],
      paramValues: {},
      symbolOverrides: {},
      subgradConvention: 'zero',
      leftViewport: base.leftViewport,
      rightViewport: base.rightViewport,
      screenWidth: 640,
      screenHeight: 480,
      dataPoints: [],
      lossKind: 'mse',
      regularizationKind: 'none',
      regularizationRadius: 1.5,
      batchNormEnabled: false,
      optimizerRace: base.optimizerRace,
      hoveredDataPointId: null,
    });
    expect(res.math3DPackets?.[0].kind).toBe('error');
  });

  it('round-trips lineWidth, lineStyle, paramRange, viewport3D, and aspectMode3D in URL codec and warns over 2000 chars', () => {
    const st = createInitialGraphState('M3D-04');
    st.expressions[0].lineWidth = 4.2;
    st.expressions[0].lineStyle = 'dashed';
    st.expressions[0].paramRange = [-0.001, 0.001];
    st.viewport3D = { xMin: -0.001, xMax: 0.001, yMin: 1e6 - 2, yMax: 1e6 + 2, zMin: -5, zMax: 5 };
    st.aspectMode3D = 'box_fit';

    const hash = encodeStateToUrlHashSync(st);
    const decoded = decodeStateFromUrlHashSync(hash, createInitialGraphState('T-00'));
    expect(decoded).not.toBeNull();
    expect(decoded!.expressions[0].lineWidth).toBe(4.2);
    expect(decoded!.expressions[0].lineStyle).toBe('dashed');
    expect(decoded!.expressions[0].paramRange).toEqual([-0.001, 0.001]);
    expect(decoded!.viewport3D).toEqual(st.viewport3D);
    expect(decoded!.aspectMode3D).toBe('box_fit');

    // Confirm >2000-char warning renders cleanly AND 85-expression high-entropy state round-trips (TC-29)
    expect(MAX_STATELESS_URL_CHARS).toBe(2000);
    const bloated = createInitialGraphState('T-00');
    bloated.graphDimension = '3d';
    let seed = 0x12345678;
    const rand = (): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0xffffffff;
    };
    bloated.expressions = Array.from({ length: 85 }, (_, i) => {
      const c1 = (rand() * 19.7 + 0.3).toFixed(4);
      const c2 = (rand() * 17.3 - 8.1).toFixed(4);
      const tag = Math.floor(rand() * 1e9).toString(36);
      return {
        id: `b-${i}-${tag}`,
        latex: `r(t) = (${c1}*\\cos(t + ${c2}), ${c1}*\\sin(t), ${(rand() * 5).toFixed(4)}*t)`,
        color: '#f97316',
        visible: true,
        showFirstDerivative: false,
        showSecondDerivative: false,
        label: `Curve_${i}_${tag}`,
      };
    });
    const bloatedHash = encodeStateToUrlHashSync(bloated);
    expect(bloatedHash.length).toBeGreaterThan(2000);
    const bloatedDecoded = decodeStateFromUrlHashSync(bloatedHash, createInitialGraphState('T-00'));
    expect(bloatedDecoded).not.toBeNull();
    expect(bloatedDecoded!.expressions).toHaveLength(85);
    expect(bloatedDecoded!.graphDimension).toBe('3d');

    graphStore.getState().loadFullState(bloated, false);
    graphStore.getState().setShareModalOpen(true);
    const modalHtml = renderToString(
      h(SharePublishModal, {
        storeState: graphStore.getState(),
        onToast: () => {},
        initialTab: 'stateless',
      })
    );
    expect(modalHtml).toContain('data-testid="share-url-length-warning"');
    expect(modalHtml).toContain(enDict.share_tab_stateless);
    graphStore.getState().setShareModalOpen(false);
  });

  it('covers DEF-01..DEF-15 regressions and TC-11/TC-37 lifted 2D non-regression', () => {
    // DEF-01: manual browser save isolated from auto-save key
    const storageBacking = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => storageBacking.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storageBacking.set(k, v);
      },
      removeItem: (k: string) => {
        storageBacking.delete(k);
      },
    });
    try {
      const saved3D = createInitialGraphState('M3D-04');
      expect(saveManualSnapshotToLocalStorage(saved3D)).toBe(true);
      expect(storageBacking.has(MANUAL_SAVE_STORAGE_KEY_V2)).toBe(true);
      // Simulate clean reload + blank auto-save overwriting STORAGE_KEY_V2
      const blank = createInitialGraphState('T-00');
      storageBacking.set(STORAGE_KEY_V2, JSON.stringify(blank));
      expect(loadStateFromLocalStorage()?.activeTemplateId).toBe('T-00');
      expect(loadManualSnapshotFromLocalStorage()?.activeTemplateId).toBe('M3D-04');
      expect(loadManualSnapshotFromLocalStorage()?.graphDimension).toBe('3d');
      expect(clearManualSnapshotFromLocalStorage()).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }

    // DEF-08 & DEF-09: symbolic constant expression parser + reversed/degenerate executeComputeJob
    expect(parseNumericOrConstExpr('-4\\pi')).toBeCloseTo(-4 * Math.PI, 10);
    expect(parseNumericOrConstExpr('2*pi')).toBeCloseTo(2 * Math.PI, 10);
    expect(parseNumericOrConstExpr('-0.001')).toBe(-0.001);
    expect(parseNumericOrConstExpr('not_a_number')).toBeNull();

    const base3d = createInitialGraphState('T-00');
    const edgeRes = executeComputeJob({
      type: 'EVALUATE_FRAME',
      seq: 2,
      graphDimension: '3d',
      viewMode: 'inference',
      viewport3D: DEFAULT_VIEWPORT_3D,
      expressions: [
        {
          id: 'rev',
          latex: 'r(t) = (t, 0, 0)',
          color: '#f97316',
          visible: true,
          showFirstDerivative: false,
          showSecondDerivative: false,
          paramRange: [10, 2],
        },
        {
          id: 'deg',
          latex: 'r(t) = (t, 1, 2)',
          color: '#3b82f6',
          visible: true,
          showFirstDerivative: false,
          showSecondDerivative: false,
          paramRange: [2, 2],
        },
        {
          id: 'imp',
          latex: 'r(t) = (2t, t^2, sin t)',
          color: '#10b981',
          visible: true,
          showFirstDerivative: false,
          showSecondDerivative: false,
        },
      ],
      paramValues: {},
      symbolOverrides: {},
      subgradConvention: 'zero',
      leftViewport: base3d.leftViewport,
      rightViewport: base3d.rightViewport,
      screenWidth: 640,
      screenHeight: 480,
      dataPoints: [],
      lossKind: 'mse',
      regularizationKind: 'none',
      regularizationRadius: 1.5,
      batchNormEnabled: false,
      optimizerRace: base3d.optimizerRace,
      hoveredDataPointId: null,
    });
    expect(edgeRes.math3DPackets?.[0].kind).toBe('error');
    const degPkt = edgeRes.math3DPackets?.[1];
    expect(degPkt?.kind).toBe('curve');
    if (degPkt?.kind === 'curve') expect(degPkt.isDegeneratePoint).toBe(true);
    expect(edgeRes.math3DPackets?.[2].kind).toBe('curve');

    // DEF-10: Persp <-> Ortho recorded in Undo stack; orbit position drag is not
    graphStore.getState().selectTemplate('M3D-04');
    const undoBefore = graphStore.getState().undoStack.length;
    graphStore.getState().setCamera3D({
      position: [12, -10, 8],
      target: [0, 0, 0],
      projection: 'perspective',
    });
    expect(graphStore.getState().undoStack.length).toBe(undoBefore);
    graphStore.getState().setCamera3D({
      position: [12, -10, 8],
      target: [0, 0, 0],
      projection: 'orthographic',
    });
    expect(graphStore.getState().undoStack.length).toBe(undoBefore + 1);
    graphStore.getState().undo();
    expect(graphStore.getState().graph.camera3D?.projection).toBe('perspective');

    // DEF-12: 50 simultaneous 3D curves warm edit stays within < 4.0ms worker budget
    const exprs50 = Array.from({ length: 50 }, (_, i) => ({
      id: `stress-${i}`,
      latex: `r(t) = (${(1 + i * 0.05).toFixed(2)}*\\cos(t), ${(1 + i * 0.05).toFixed(2)}*\\sin(t), 0.1*t)`,
      color: '#f97316',
      visible: true,
      showFirstDerivative: false,
      showSecondDerivative: false,
    }));
    const req50 = {
      type: 'EVALUATE_FRAME' as const,
      seq: 10,
      graphDimension: '3d' as const,
      viewMode: 'inference' as const,
      viewport3D: DEFAULT_VIEWPORT_3D,
      expressions: exprs50,
      paramValues: {},
      symbolOverrides: {},
      subgradConvention: 'zero' as const,
      leftViewport: base3d.leftViewport,
      rightViewport: base3d.rightViewport,
      screenWidth: 640,
      screenHeight: 480,
      dataPoints: [],
      lossKind: 'mse' as const,
      regularizationKind: 'none' as const,
      regularizationRadius: 1.5,
      batchNormEnabled: false,
      optimizerRace: base3d.optimizerRace,
      hoveredDataPointId: null,
    };
    executeComputeJob(req50); // Prime kernel & curve caches
    const warm50 = executeComputeJob({
      ...req50,
      seq: 11,
      expressions: exprs50.map((e, i) =>
        i === 49 ? { ...e, latex: 'r(t) = (3.5*cos(t), 3.5*sin(t), 0.2*t)' } : e
      ),
    });
    expect(warm50.math3DPackets).toHaveLength(50);
    expect(warm50.computeDurationMs).toBeLessThan(4.0);

    // DEF-13: clean vector label & unnamed point label (never raw `\vec{v}` or `f_5(x)`)
    expect(formatMath3DObjectLabel(undefined, 'vector_3d', '\\vec{v} = (2, 3, 2)')).toBe('v\u20D7');
    expect(formatMath3DObjectLabel('\\vec{v}', 'vector_3d', '\\vec{v} = (2, 3, 2)')).toBe('v\u20D7');
    expect(formatMath3DObjectLabel(undefined, 'point_3d', '(1, -2, 3)', [1, -2, 3])).toBe(
      'P(1, -2, 3)'
    );

    // DEF-14: multiple r(t) curves do NOT show Shadowed or + Reuse, while duplicate scalar f(x) does
    graphStore.getState().selectTemplate('T-00');
    graphStore.getState().clearAllExpressions();
    graphStore.getState().addExpression('r(t) = (2*cos(t), 2*sin(t), 0.2*t)');
    graphStore.getState().addExpression('r(t) = (3*cos(t), 3*sin(t), -0.2*t)');
    const multiCurveHtml = renderToString(
      h(ExpressionSidebar, { storeState: graphStore.getState(), visibleSection: 'all' })
    );
    expect(multiCurveHtml).not.toContain(enDict.fn_overridden_badge);
    expect(multiCurveHtml).not.toContain('+ Reuse');

    graphStore.getState().clearAllExpressions();
    graphStore.getState().addExpression('f(x) = x^2');
    graphStore.getState().addExpression('f(x) = x^3');
    const dupScalarHtml = renderToString(
      h(ExpressionSidebar, { storeState: graphStore.getState(), visibleSection: 'all' })
    );
    expect(dupScalarHtml).toContain(enDict.fn_overridden_badge);

    // DEF-15: Clear All resets stale example title (e.g. Gyroid)
    graphStore.getState().selectTemplate('M3D-06');
    expect(graphStore.getState().graph.title.toLowerCase()).toContain('gyroid');
    graphStore.getState().clearAllExpressions();
    expect(graphStore.getState().graph.title.toLowerCase()).not.toContain('gyroid');

    // TC-11 / TC-37 non-regression: lifted 2D curves (1/x, tan(x), floor(x)) in 3D split cleanly
    const liftedRes = executeComputeJob({
      ...req50,
      seq: 12,
      expressions: [
        {
          id: 'l-inv',
          latex: 'y = 1/x',
          color: '#f97316',
          visible: true,
          showFirstDerivative: false,
          showSecondDerivative: false,
        },
        {
          id: 'l-tan',
          latex: 'y = tan(x)',
          color: '#3b82f6',
          visible: true,
          showFirstDerivative: false,
          showSecondDerivative: false,
        },
        {
          id: 'l-floor',
          latex: 'y = floor(x)',
          color: '#10b981',
          visible: true,
          showFirstDerivative: false,
          showSecondDerivative: false,
        },
      ],
    });
    for (const pkt of liftedRes.math3DPackets ?? []) {
      expect(pkt.kind).toBe('curve');
      if (pkt.kind !== 'curve') continue;
      let breaks = 0;
      for (let i = 0; i < pkt.positions.length; i += 3) {
        if (!Number.isFinite(pkt.positions[i])) breaks++;
      }
      expect(breaks).toBeGreaterThanOrEqual(1);
    }
  });

  it('hides 1st/2nd derivative buttons on 3D curves/points/vectors/surfaces and shows `∂z` only on explicit_3d', () => {
    graphStore.getState().selectTemplate('M3D-04');
    const curveHtml = renderToString(
      h(ExpressionSidebar, { storeState: graphStore.getState(), visibleSection: 'all' })
    );
    expect(curveHtml).not.toContain('Toggle 1st Derivative');
    expect(curveHtml).not.toContain("r'");
    expect(curveHtml).not.toContain("P'");
    expect(curveHtml).not.toContain("v'");
    expect(curveHtml).not.toContain('∂z');

    graphStore.getState().selectTemplate('M3D-03');
    const paramSurfHtml = renderToString(
      h(ExpressionSidebar, { storeState: graphStore.getState(), visibleSection: 'all' })
    );
    expect(paramSurfHtml).not.toContain("S'");
    expect(paramSurfHtml).not.toContain('Toggle 1st Derivative');

    graphStore.getState().selectTemplate('M3D-01');
    const explicitHtml = renderToString(
      h(ExpressionSidebar, { storeState: graphStore.getState(), visibleSection: 'all' })
    );
    expect(explicitHtml).toContain('∂z');
    expect(explicitHtml).not.toContain("z'(x) (dashed)");
    expect(explicitHtml).toContain(enDict.math3d_partial_deriv_tooltip);

    // 2D curve keeps its derivative button
    graphStore.getState().selectTemplate('T-00');
    graphStore.getState().clearAllExpressions();
    graphStore.getState().addExpression('\\sin(x)', 'f(x)');
    const c2dHtml = renderToString(
      h(ExpressionSidebar, { storeState: graphStore.getState(), visibleSection: 'all' })
    );
    expect(c2dHtml).toContain('Toggle 1st Derivative');
  });
});
