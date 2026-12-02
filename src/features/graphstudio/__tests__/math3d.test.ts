/**
 * Comprehensive 3D Math Graphing Test Suite (Phases 1–3):
 * - Parser & AST classifier for explicit 3D, parametric 3D curves/surfaces, implicit 3D, points, vectors
 * - Multivariable JIT compiler (eval1/2/3, fillGrid2D, fillGrid3D)
 * - Explicit surface mesher, Parametric curve/surface meshers, Surface Nets implicit mesher
 * - Math Z-up <-> Three.js Y-up coordinate math & camera presets
 * - Worker execution in `math_3d` mode + Transferable ArrayBuffer extraction
 * - 6 curated 3D templates (M3D-01..M3D-06), 3D quick formulas, URL codec round-trip & backward compatibility
 * - SSR `renderToString` smoke tests verifying zero Three.js runtime execution on server
 */
import { createRef, h } from 'preact';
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

vi.mock('@shared/paste-share/history', () => ({
  createDocStore: () => ({
    getDocs: () => [],
    saveDoc: () => {},
    removeDoc: () => {},
  }),
}));

import { compileMultivarKernel } from '../core/calculus/jit-compiler';
import { meshExplicitSurface } from '../core/geometry3d/explicit-surface-mesher';
import { meshImplicitSurfaceNets } from '../core/geometry3d/implicit-surface-nets';
import {
  meshParametricSurface3D,
  sampleParametricCurve3D,
} from '../core/geometry3d/parametric-mesher';
import { classifyLatexExpression } from '../core/parser/ast-classifier';
import { parseLatexToMathJson } from '../core/parser/cortex-setup';
import {
  isMath3DTemplateId,
  isMathTemplateId,
  MATH_3D_TEMPLATES,
  MATH_TEMPLATES,
  QUICK_FORMULA_3D_GROUP,
} from '../extensions/templates';
import {
  computeCameraPreset,
  DEFAULT_VIEWPORT_3D,
  mathToThree,
  threeToMath,
} from '../renderers/math3d/three-types';
import { createInitialGraphState, graphStore } from '../state/store';
import { decodeStateFromUrlHashSync, encodeStateToUrlHashSync } from '../state/url-codec';
import { CommunityGalleryDrawer } from '../ui/CommunityGalleryDrawer';
import { DualViewportPanel } from '../ui/DualViewportPanel';
import { ExpressionSidebar } from '../ui/ExpressionSidebar';
import { Math3DViewport } from '../ui/Math3DViewport';
import { ToolbarSubheader } from '../ui/ToolbarSubheader';
import { executeComputeJob } from '../worker/compute.worker';
import { createDoubleBufferPool } from '../worker/double-buffer';
import { createInteractiveLodController, LOD_SETTLE_DELAY_MS } from '../worker/interactive-lod';

describe('3D Parser & AST Classifier (Phases 1–3)', () => {
  it('classifies explicit 3D surfaces z = f(x,y) and f(x,y) = ... without creating sliders for x or y', () => {
    const c1 = classifyLatexExpression('z = a \\cdot \\sin(x) \\cdot \\cos(y)');
    expect(c1.valid).toBe(true);
    expect(c1.plotKind).toBe('explicit_3d');
    expect(c1.independentVars).toEqual(['x', 'y']);
    const sliderSyms1 = c1.symbols.filter((s) => s.role === 'param' || s.role === 'hyperparam');
    expect(sliderSyms1.map((s) => s.name)).toEqual(['a']);

    const c2 = classifyLatexExpression('f(x, y) = x^2 - y^2');
    expect(c2.valid).toBe(true);
    expect(c2.plotKind).toBe('explicit_3d');
    expect(c2.independentVars).toEqual(['x', 'y']);
    expect(c2.symbols.every((s) => s.role === 'data_var')).toBe(true);

    // Bare sin(x)*cos(y): 2D unless prefer3D is enabled
    const cBare2D = classifyLatexExpression('\\sin(x) \\cdot \\cos(y)');
    expect(cBare2D.plotKind).toBe('curve_2d');
    const cBare3D = classifyLatexExpression('\\sin(x) \\cdot \\cos(y)', {}, undefined, undefined, {
      prefer3D: true,
    });
    expect(cBare3D.plotKind).toBe('explicit_3d');
    expect(cBare3D.symbols.every((s) => s.role === 'data_var')).toBe(true);

    // Constant z-plane z = c
    const cPlane = classifyLatexExpression('z = c');
    expect(cPlane.valid).toBe(true);
    expect(cPlane.plotKind).toBe('explicit_3d');
    expect(cPlane.symbols.map((s) => s.name)).toEqual(['c']);
  });

  it('classifies parametric 3D curves, parametric 3D surfaces, 3D points, and 3D vectors', () => {
    const curve = classifyLatexExpression(
      'r(t) = (a \\cdot \\cos(t), a \\cdot \\sin(t), 0.3 \\cdot t)'
    );
    expect(curve.valid).toBe(true);
    expect(curve.plotKind).toBe('parametric_curve_3d');
    expect(curve.independentVars).toEqual(['t']);
    expect(curve.tupleComponents?.length).toBe(3);
    expect(curve.symbols.find((s) => s.name === 't')?.role).toBe('data_var');
    expect(curve.symbols.find((s) => s.name === 'a')?.role).toBe('param');

    const surf = classifyLatexExpression(
      'S(u, v) = ((R + r \\cdot \\cos(v)) \\cdot \\cos(u), (R + r \\cdot \\cos(v)) \\cdot \\sin(u), r \\cdot \\sin(v))'
    );
    expect(surf.valid).toBe(true);
    expect(surf.plotKind).toBe('parametric_surface_3d');
    expect(surf.independentVars).toEqual(['u', 'v']);
    expect(surf.tupleComponents?.length).toBe(3);
    expect(surf.symbols.find((s) => s.name === 'u')?.role).toBe('data_var');
    expect(surf.symbols.find((s) => s.name === 'v')?.role).toBe('data_var');
    expect(surf.symbols.find((s) => s.name === 'R')?.role).toBe('param');
    expect(surf.symbols.find((s) => s.name === 'r')?.role).toBe('param');

    const bareSurf = classifyLatexExpression('(u, v, u^2 - v^2)');
    expect(bareSurf.valid).toBe(true);
    expect(bareSurf.plotKind).toBe('parametric_surface_3d');
    expect(bareSurf.independentVars).toEqual(['u', 'v']);

    const pt = classifyLatexExpression('P = (a, 2, -1)');
    expect(pt.valid).toBe(true);
    expect(pt.plotKind).toBe('point_3d');
    expect(pt.tupleComponents?.length).toBe(3);
    expect(pt.symbols.map((s) => s.name)).toEqual(['a']);

    const vecFn = classifyLatexExpression('vec(1, 2, c)');
    expect(vecFn.valid).toBe(true);
    expect(vecFn.plotKind).toBe('vector_3d');
    expect(vecFn.isVector3D).toBe(true);
    expect(vecFn.symbols.map((s) => s.name)).toEqual(['c']);

    const vecAssign = classifyLatexExpression('\\vec{v} = (a, 0, 3)');
    expect(vecAssign.valid).toBe(true);
    expect(vecAssign.plotKind).toBe('vector_3d');
    expect(vecAssign.isVector3D).toBe(true);
    expect(vecAssign.symbols.map((s) => s.name)).toEqual(['a']);
  });

  it('classifies implicit 3D equations F(x,y,z)=0 while keeping non-spatial constraints unaffected', () => {
    const sphere = classifyLatexExpression('x^2 + y^2 + z^2 = a^2');
    expect(sphere.valid).toBe(true);
    expect(sphere.plotKind).toBe('implicit_3d');
    expect(sphere.isImplicitRelation).toBe(true);
    expect(sphere.independentVars).toEqual(['x', 'y', 'z']);
    expect(Array.isArray(sphere.stabilizedExpr) && sphere.stabilizedExpr[0]).toBe('Subtract');
    expect(sphere.symbols.filter((s) => s.role !== 'data_var').map((s) => s.name)).toEqual(['a']);

    // Self-referencing z on both sides -> implicit_3d (NOT explicit_3d)
    const selfZ = classifyLatexExpression('z = x^2 + y^2 + z^2');
    expect(selfZ.valid).toBe(true);
    expect(selfZ.plotKind).toBe('implicit_3d');

    // Non-spatial constraint a + b = 1 stays Equal & NOT implicit_3d (preserves latex-importer)
    const constraint = classifyLatexExpression('a + b = 1');
    expect(constraint.valid).toBe(true);
    expect(constraint.plotKind).toBe('curve_2d');
    expect(constraint.isImplicitRelation).toBe(false);
    expect(Array.isArray(constraint.expr) && constraint.expr[0]).toBe('Equal');

    // Cylinder x^2 + y^2 = 4 in prefer3D mode
    const cyl = classifyLatexExpression('x^2 + y^2 = 4', {}, undefined, undefined, {
      prefer3D: true,
    });
    expect(cyl.valid).toBe(true);
    expect(cyl.plotKind).toBe('implicit_3d');

    // Spatial implicit equations with x or y on LHS (x = y^2 + z^2, y = x^2 - z^2)
    const impX = classifyLatexExpression('x = y^2 + z^2');
    expect(impX.valid).toBe(true);
    expect(impX.plotKind).toBe('implicit_3d');
    expect(impX.symbols.every((s) => s.role === 'data_var')).toBe(true);

    const impY = classifyLatexExpression('y = x^2 - z^2');
    expect(impY.valid).toBe(true);
    expect(impY.plotKind).toBe('implicit_3d');
    expect(impY.symbols.every((s) => s.role === 'data_var')).toBe(true);

    // Non-standard parametric parameter names: r(s) and S(\theta, \phi)
    const paramS = classifyLatexExpression('r(s) = (s, s^2, s^3)');
    expect(paramS.valid).toBe(true);
    expect(paramS.plotKind).toBe('parametric_curve_3d');
    expect(paramS.independentVars).toEqual(['s']);
    expect(paramS.symbols.find((sym) => sym.name === 's')?.role).toBe('data_var');

    const paramSphere = classifyLatexExpression(
      'S(\\theta, \\phi) = (\\cos(\\theta) \\cdot \\sin(\\phi), \\sin(\\theta) \\cdot \\sin(\\phi), \\cos(\\phi))'
    );
    expect(paramSphere.valid).toBe(true);
    expect(paramSphere.plotKind).toBe('parametric_surface_3d');
    expect(paramSphere.independentVars).toEqual(['theta', 'phi']);
    expect(paramSphere.symbols.every((sym) => sym.role === 'data_var')).toBe(true);
  });
});

describe('Multivariable JIT Compiler & 3D Geometry Meshers', () => {
  it('evaluates eval1, eval2, eval3, fillGrid2D, and fillGrid3D accurately with hoisted parameters', () => {
    const parsed = parseLatexToMathJson('a * x^2 + b * y - z');
    expect(parsed.valid).toBe(true);
    const k = compileMultivarKernel(parsed.expr, ['x', 'y', 'z']);

    expect(k.eval3(2, 3, 5, { a: 2, b: 4 })).toBeCloseTo(2 * 4 + 4 * 3 - 5, 10);
    expect(k.eval2(2, 3, { a: 2, b: 4 })).toBeCloseTo(2 * 4 + 4 * 3, 10);

    const xs = new Float64Array([-1, 0, 1]);
    const ys = new Float64Array([-2, 2]);
    const out2D = new Float64Array(6);
    k.fillGrid2D(xs, ys, { a: 3, b: 0.5 }, out2D);
    // j=0 (y=-2): x=-1 -> 3 - 1 = 2; x=0 -> -1; x=1 -> 2
    expect(out2D[0]).toBeCloseTo(2, 10);
    expect(out2D[1]).toBeCloseTo(-1, 10);
    expect(out2D[2]).toBeCloseTo(2, 10);
    // j=1 (y=2): x=0 -> 1
    expect(out2D[4]).toBeCloseTo(1, 10);

    const zs = new Float64Array([0, 10]);
    const out3D = new Float64Array(12);
    k.fillGrid3D(xs, ys, zs, { a: 1, b: 1 }, out3D);
    // k=1 (z=10), j=1 (y=2), i=2 (x=1) -> 1 + 2 - 10 = -7
    expect(out3D[1 * 6 + 1 * 3 + 2]).toBeCloseTo(-7, 10);
  });

  it('meshes explicit 3D surfaces with accurate normals, NaN domain rims, and pole filtering', () => {
    // 1. Paraboloid z = x^2 + y^2
    const p1 = classifyLatexExpression('z = x^2 + y^2');
    const k1 = compileMultivarKernel(p1.stabilizedExpr, ['x', 'y']);
    const m1 = meshExplicitSurface(
      k1,
      {},
      { xMin: -2, xMax: 2, yMin: -2, yMax: 2, zMin: -1, zMax: 8 },
      21,
      21
    );
    expect(m1.indices.length).toBeGreaterThan(0);
    // Center vertex (i=10, j=10) is (0, 0, 0) with normal (0, 0, 1)
    const midIdx = 10 * 21 + 10;
    expect(m1.positions[midIdx * 3]).toBeCloseTo(0, 5);
    expect(m1.positions[midIdx * 3 + 1]).toBeCloseTo(0, 5);
    expect(m1.positions[midIdx * 3 + 2]).toBeCloseTo(0, 5);
    expect(m1.normals[midIdx * 3]).toBeCloseTo(0, 2);
    expect(m1.normals[midIdx * 3 + 1]).toBeCloseTo(0, 2);
    expect(m1.normals[midIdx * 3 + 2]).toBeCloseTo(1, 2);

    // 2. Hemisphere with NaN outside disk: z = sqrt(4 - x^2 - y^2)
    const p2 = classifyLatexExpression('z = \\sqrt{4 - x^2 - y^2}');
    const k2 = compileMultivarKernel(p2.stabilizedExpr, ['x', 'y']);
    const m2 = meshExplicitSurface(
      k2,
      {},
      { xMin: -3, xMax: 3, yMin: -3, yMax: 3, zMin: -1, zMax: 3 },
      32,
      32
    );
    expect(m2.indices.length).toBeGreaterThan(0);
    for (let t = 0; t < m2.indices.length; t++) {
      const vi = m2.indices[t];
      expect(Number.isFinite(m2.positions[vi * 3 + 2])).toBe(true);
      expect(m2.positions[vi * 3 + 2]).toBeGreaterThanOrEqual(0);
    }

    // 3. Pole surface z = 1 / (x^2 + y^2 - 1): no extreme vertical wall triangles
    const p3 = classifyLatexExpression('z = \\frac{1}{x^2 + y^2 - 1}');
    const k3 = compileMultivarKernel(p3.stabilizedExpr, ['x', 'y']);
    const m3 = meshExplicitSurface(k3, {}, DEFAULT_VIEWPORT_3D, 36, 36);
    expect(m3.indices.length).toBeGreaterThan(0);
    for (let t = 0; t + 2 < m3.indices.length; t += 3) {
      const za = m3.positions[m3.indices[t] * 3 + 2];
      const zb = m3.positions[m3.indices[t + 1] * 3 + 2];
      const zc = m3.positions[m3.indices[t + 2] * 3 + 2];
      expect(Math.max(Math.abs(za - zb), Math.abs(zb - zc), Math.abs(zc - za))).toBeLessThan(20);
    }
  });

  it('samples parametric 3D curves (with NaN breaks) and meshes parametric 3D surfaces', () => {
    const helix = classifyLatexExpression('r(t) = (2 * \\cos(t), 2 * \\sin(t), 0.5 * t)');
    const [kx, ky, kz] = helix.tupleComponents!.map((c) => compileMultivarKernel(c, ['t']));
    const pts = sampleParametricCurve3D(kx, ky, kz, {}, [0, 2 * Math.PI], 64);
    expect(pts.length).toBe((64 + 1) * 3);
    for (let i = 0; i < pts.length; i += 3) {
      expect(Math.hypot(pts[i], pts[i + 1])).toBeCloseTo(2, 4);
    }

    // Discontinuity in parametric curve inserts NaN break
    const disc = classifyLatexExpression('(t, 1 / t, 0)');
    const [dx, dy, dz] = disc.tupleComponents!.map((c) => compileMultivarKernel(c, ['t']));
    const discPts = sampleParametricCurve3D(dx, dy, dz, {}, [-2, 2], 40);
    let hasNaNBreak = false;
    for (let i = 0; i < discPts.length; i += 3) {
      if (Number.isNaN(discPts[i])) hasNaNBreak = true;
    }
    expect(hasNaNBreak).toBe(true);

    // Torus parametric surface
    const torus = classifyLatexExpression(
      'S(u, v) = ((3 + \\cos(v)) \\cdot \\cos(u), (3 + \\cos(v)) \\cdot \\sin(u), \\sin(v))'
    );
    const [tx, ty, tz] = torus.tupleComponents!.map((c) => compileMultivarKernel(c, ['u', 'v']));
    const tMesh = meshParametricSurface3D(
      tx,
      ty,
      tz,
      {},
      [0, 2 * Math.PI],
      [0, 2 * Math.PI],
      24,
      24
    );
    expect(tMesh.indices.length).toBeGreaterThan(0);
    for (let i = 0; i < tMesh.positions.length; i += 3) {
      const rxy = Math.hypot(tMesh.positions[i], tMesh.positions[i + 1]);
      const minorR = Math.hypot(rxy - 3, tMesh.positions[i + 2]);
      expect(minorR).toBeCloseTo(1, 3);
    }
  });

  it('extracts accurate implicit 3D isosurfaces via Surface Nets and handles empty fields cleanly', () => {
    // Sphere x^2 + y^2 + z^2 = 4 (radius 2)
    const sp = classifyLatexExpression('x^2 + y^2 + z^2 = 4');
    const kSp = compileMultivarKernel(sp.stabilizedExpr, ['x', 'y', 'z']);
    const mSp = meshImplicitSurfaceNets(
      kSp,
      {},
      { xMin: -3, xMax: 3, yMin: -3, yMax: 3, zMin: -3, zMax: 3 },
      24
    );
    expect(mSp.positions.length).toBeGreaterThan(100);
    expect(mSp.indices.length).toBeGreaterThan(100);
    for (let i = 0; i < mSp.positions.length; i += 3) {
      const x = mSp.positions[i];
      const y = mSp.positions[i + 1];
      const z = mSp.positions[i + 2];
      const r = Math.hypot(x, y, z);
      expect(Math.abs(r - 2)).toBeLessThan(0.12);
      // Outward unit normal aligns with radial vector
      const nx = mSp.normals[i];
      const ny = mSp.normals[i + 1];
      const nz = mSp.normals[i + 2];
      expect(Math.hypot(nx, ny, nz)).toBeCloseTo(1, 3);
      const dot = (x * nx + y * ny + z * nz) / r;
      expect(dot).toBeGreaterThan(0.95);
    }

    // Empty isosurface x^2 + y^2 + z^2 + 5 = 0 -> 0 vertices, no crash
    const empty = classifyLatexExpression('x^2 + y^2 + z^2 = -5');
    const kEmpty = compileMultivarKernel(empty.stabilizedExpr, ['x', 'y', 'z']);
    const mEmpty = meshImplicitSurfaceNets(kEmpty, {}, DEFAULT_VIEWPORT_3D, 16);
    expect(mEmpty.positions.length).toBe(0);
    expect(mEmpty.indices.length).toBe(0);

    // Implicit surface with NaN origin singularity: ln(x^2 + y^2 + z^2) = 1 -> sphere of radius sqrt(e) ≈ 1.6487
    const lnSphere = classifyLatexExpression('\\ln(x^2 + y^2 + z^2) = 1');
    expect(lnSphere.valid).toBe(true);
    expect(lnSphere.plotKind).toBe('implicit_3d');
    const kLn = compileMultivarKernel(lnSphere.stabilizedExpr, ['x', 'y', 'z']);
    const mLn = meshImplicitSurfaceNets(
      kLn,
      {},
      { xMin: -3, xMax: 3, yMin: -3, yMax: 3, zMin: -3, zMax: 3 },
      24
    );
    expect(mLn.positions.length).toBeGreaterThan(100);
    const expectedR = Math.sqrt(Math.E);
    for (let i = 0; i < mLn.positions.length; i += 3) {
      const r = Math.hypot(mLn.positions[i], mLn.positions[i + 1], mLn.positions[i + 2]);
      expect(Math.abs(r - expectedR)).toBeLessThan(0.15);
    }

    // Implicit equation with coordinate-plane poles: 1/x + 1/y + 1/z = 1 must not emit pole walls at x=0/y=0/z=0
    const poleImp = classifyLatexExpression('\\frac{1}{x} + \\frac{1}{y} + \\frac{1}{z} = 1');
    expect(poleImp.valid).toBe(true);
    const kPole = compileMultivarKernel(poleImp.stabilizedExpr, ['x', 'y', 'z']);
    const mPole = meshImplicitSurfaceNets(
      kPole,
      {},
      { xMin: -3, xMax: 3, yMin: -3, yMax: 3, zMin: -3, zMax: 3 },
      20
    );
    expect(mPole.positions.length).toBeGreaterThan(0);
    for (let i = 0; i < mPole.positions.length; i += 3) {
      const x = mPole.positions[i];
      const y = mPole.positions[i + 1];
      const z = mPole.positions[i + 2];
      // Every retained vertex must satisfy |F(x,y,z)| finite and not sit right on a coordinate pole
      expect(Math.min(Math.abs(x), Math.abs(y), Math.abs(z))).toBeGreaterThan(1e-4);
      const residual = Math.abs(1 / x + 1 / y + 1 / z - 1);
      expect(Number.isFinite(residual)).toBe(true);
      expect(residual).toBeLessThan(12);
    }
  });
});

describe('Coordinate Mapping, Compute Worker, Transferables, Templates & URL Codec', () => {
  beforeEach(() => {
    graphStore.getState().selectTemplate('T-00');
  });

  it('preserves right-handedness and exact round-trip for Math Z-up <-> Three.js Y-up', () => {
    const sample: [number, number, number] = [2.5, -3.1, 4.7];
    const t3 = mathToThree(...sample);
    const back = threeToMath(...t3);
    expect(back[0]).toBeCloseTo(sample[0], 10);
    expect(back[1]).toBeCloseTo(sample[1], 10);
    expect(back[2]).toBeCloseTo(sample[2], 10);

    // Check right-handed cross product: eX × eY == eZ in Three.js space
    const ex = mathToThree(1, 0, 0);
    const ey = mathToThree(0, 1, 0);
    const ez = mathToThree(0, 0, 1);
    const cross = [
      ex[1] * ey[2] - ex[2] * ey[1],
      ex[2] * ey[0] - ex[0] * ey[2],
      ex[0] * ey[1] - ex[1] * ey[0],
    ];
    expect(cross[0]).toBeCloseTo(ez[0], 10);
    expect(cross[1]).toBeCloseTo(ez[1], 10);
    expect(cross[2]).toBeCloseTo(ez[2], 10);

    for (const preset of ['iso', 'xy', 'xz', 'yz', 'reset'] as const) {
      const cam = computeCameraPreset(preset, DEFAULT_VIEWPORT_3D);
      expect(cam.position.every(Number.isFinite)).toBe(true);
      expect(cam.target).toEqual([0, 0, 0]);
    }
  });

  it('executes worker in math_3d mode for all 3D kinds, skips ML loss grid, computes partials & extracts transferables', () => {
    const base = createInitialGraphState('T-00');
    const res = executeComputeJob({
      type: 'EVALUATE_FRAME',
      seq: 1,
      rightViewportMode: 'math_3d',
      viewMode: 'optimization',
      viewport3D: DEFAULT_VIEWPORT_3D,
      expressions: [
        {
          id: 'e1',
          latex: 'z = a \\cdot x^2 + y',
          color: '#f97316',
          visible: true,
          showFirstDerivative: false,
          showSecondDerivative: false,
        },
        {
          id: 'e2',
          latex: 'r(t) = (\\cos(t), \\sin(t), 0.2 \\cdot t)',
          color: '#3b82f6',
          visible: true,
          showFirstDerivative: false,
          showSecondDerivative: false,
        },
        {
          id: 'e3',
          latex: 'S(u, v) = (\\cos(u), \\sin(u), v)',
          color: '#10b981',
          visible: true,
          showFirstDerivative: false,
          showSecondDerivative: false,
        },
        {
          id: 'e4',
          latex: 'x^2 + y^2 + z^2 = 9',
          color: '#a855f7',
          visible: true,
          showFirstDerivative: false,
          showSecondDerivative: false,
        },
        {
          id: 'e5',
          latex: 'P = (1, 2, 3)',
          color: '#ec4899',
          visible: true,
          showFirstDerivative: false,
          showSecondDerivative: false,
        },
        {
          id: 'e6',
          latex: '\\vec{v} = (2, -1, 4)',
          color: '#06b6d4',
          visible: true,
          showFirstDerivative: false,
          showSecondDerivative: false,
        },
        {
          id: 'e7',
          latex: '\\sin(x)',
          color: '#eab308',
          visible: true,
          showFirstDerivative: false,
          showSecondDerivative: false,
        },
        {
          id: 'e8',
          latex: '1 + * )',
          color: '#ef4444',
          visible: true,
          showFirstDerivative: false,
          showSecondDerivative: false,
        },
      ],
      paramValues: { a: 0.5 },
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

    // ML loss grid skipped in math_3d mode
    expect(res.lossGrid.length).toBe(0);
    expect(res.trajectories.adam.length).toBe(0);
    expect(res.math3DPackets?.length).toBe(8);

    const pkts = res.math3DPackets!;
    expect(pkts[0].kind).toBe('surface');
    if (pkts[0].kind === 'surface') {
      expect(pkts[0].indices.length).toBeGreaterThan(0);
      expect(pkts[0].partialDxLatex).toBeTruthy();
      expect(pkts[0].partialDyLatex).toBe('1');
    }
    expect(pkts[1].kind).toBe('curve');
    expect(pkts[2].kind).toBe('surface');
    expect(pkts[3].kind).toBe('surface');
    expect(pkts[4]).toMatchObject({ kind: 'point', position: [1, 2, 3] });
    expect(pkts[5]).toMatchObject({ kind: 'vector', origin: [0, 0, 0], direction: [2, -1, 4] });
    expect(pkts[6].kind).toBe('curve'); // Lifted 2D sin(x) onto z = 0
    if (pkts[6].kind === 'curve') {
      expect(pkts[6].positions.length).toBeGreaterThan(12);
      expect(pkts[6].positions[2]).toBe(0);
    }
    expect(pkts[7].kind).toBe('error');

    // Transferables pool includes all 3D typed-array ArrayBuffers with no duplicates
    const pool = createDoubleBufferPool();
    const transferables = pool.extractTransferables(res);
    expect(transferables.length).toBeGreaterThanOrEqual(10);
    expect(new Set(transferables).size).toBe(transferables.length);

    // Lifted 2D curves with large y values (e.g. x^3 - 3x reaching y=110 at x=5) stay clipped inside bounds3D
    const clipRes = executeComputeJob({
      type: 'EVALUATE_FRAME',
      seq: 2,
      rightViewportMode: 'math_3d',
      viewMode: 'optimization',
      viewport3D: { xMin: -5, xMax: 5, yMin: -5, yMax: 5, zMin: -5, zMax: 5 },
      expressions: [
        {
          id: 'cubic',
          latex: 'x^3 - 3 \\cdot x',
          color: '#f97316',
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
    const cubicPkt = clipRes.math3DPackets?.[0];
    expect(cubicPkt?.kind).toBe('curve');
    if (cubicPkt?.kind === 'curve') {
      expect(cubicPkt.positions.length).toBeGreaterThan(12);
      for (let i = 0; i < cubicPkt.positions.length; i += 3) {
        const py = cubicPkt.positions[i + 1];
        if (Number.isFinite(py)) {
          expect(py).toBeGreaterThanOrEqual(-5.001);
          expect(py).toBeLessThanOrEqual(5.001);
        }
      }
    }
  });

  it('validates all 6 3D templates (M3D-01..M3D-06), 3D quick formulas, and math template defaults', () => {
    expect(MATH_3D_TEMPLATES.length).toBe(6);
    expect(createInitialGraphState('T-00').rightViewportMode).toBe('math_3d');
    for (const tpl of MATH_TEMPLATES) {
      expect(createInitialGraphState(tpl.id).rightViewportMode).toBe('math_3d');
    }

    for (const tpl of MATH_3D_TEMPLATES) {
      expect(isMathTemplateId(tpl.id)).toBe(true);
      expect(isMath3DTemplateId(tpl.id)).toBe(true);
      const init = createInitialGraphState(tpl.id);
      expect(init.rightViewportMode).toBe('math_3d');
      expect(init.viewMode).toBe('optimization');
      const paramValues: Record<string, number> = {};
      for (const [k, sl] of Object.entries(init.sliders)) {
        paramValues[k] = sl.value;
      }
      const res = executeComputeJob({
        type: 'EVALUATE_FRAME',
        seq: 1,
        rightViewportMode: init.rightViewportMode,
        viewMode: init.viewMode,
        viewport3D: init.viewport3D,
        expressions: init.expressions,
        paramValues,
        symbolOverrides: init.symbolOverrides,
        subgradConvention: init.subgradConvention,
        leftViewport: init.leftViewport,
        rightViewport: init.rightViewport,
        screenWidth: 640,
        screenHeight: 480,
        dataPoints: [],
        lossKind: init.lossKind,
        regularizationKind: init.regularizationKind,
        regularizationRadius: init.regularizationRadius,
        batchNormEnabled: false,
        optimizerRace: init.optimizerRace,
        hoveredDataPointId: null,
      });
      expect(res.math3DPackets?.length).toBe(init.expressions.length);
      for (const p of res.math3DPackets!) {
        expect(p.kind).not.toBe('error');
      }
    }

    for (const qf of QUICK_FORMULA_3D_GROUP.items) {
      expect(
        classifyLatexExpression(qf.latex, {}, undefined, undefined, { prefer3D: true }).valid
      ).toBe(true);
    }
  });

  it('round-trips 3D state in #v2.dr.* URL codec within 2,000 chars and preserves backward compatibility', () => {
    const st = createInitialGraphState('M3D-03');
    st.viewport3D = { xMin: -6, xMax: 6, yMin: -6, yMax: 6, zMin: -3, zMax: 3 };
    st.camera3D = { position: [8, -9, 6], target: [0, 0, 1], projection: 'orthographic' };
    st.show3DAxes = true;
    st.show3DBox = false;
    st.show3DGrid = true;
    st.show3DProbe = true;
    st.expressions[0].surfaceOpacity = 0.65;
    st.expressions[0].surfaceShading = 'wireframe';
    st.expressions[0].showContours = true;
    st.expressions[0].showWireframe = false;
    st.expressions[0].paramRange = [0, 3.14];
    st.expressions[0].paramRangeV = [-1, 1];

    const hash = encodeStateToUrlHashSync(st);
    expect(hash.length).toBeLessThan(2000);

    const decoded = decodeStateFromUrlHashSync(hash, createInitialGraphState('T-00'));
    expect(decoded).not.toBeNull();
    expect(decoded!.rightViewportMode).toBe('math_3d');
    expect(decoded!.viewport3D).toEqual(st.viewport3D);
    expect(decoded!.camera3D).toEqual(st.camera3D);
    expect(decoded!.show3DAxes).toBe(true);
    expect(decoded!.show3DBox).toBe(false);
    expect(decoded!.show3DGrid).toBe(true);
    expect(decoded!.show3DProbe).toBe(true);
    expect(decoded!.expressions[0].surfaceOpacity).toBeCloseTo(0.65, 3);
    expect(decoded!.expressions[0].surfaceShading).toBe('wireframe');
    expect(decoded!.expressions[0].showContours).toBe(true);
    expect(decoded!.expressions[0].showWireframe).toBe(false);
    expect(decoded!.expressions[0].paramRange).toEqual([0, 3.14]);
    expect(decoded!.expressions[0].paramRangeV).toEqual([-1, 1]);

    // Backward compatibility: pure ML state produces no 3D fields and decodes cleanly
    const mlState = createInitialGraphState('T-01');
    const mlHash = encodeStateToUrlHashSync(mlState);
    const mlDecoded = decodeStateFromUrlHashSync(mlHash, createInitialGraphState('T-00'));
    expect(mlDecoded).not.toBeNull();
    expect(mlDecoded!.rightViewportMode).toBe('loss_surface');
    expect(mlDecoded!.viewport3D).toBeUndefined();
    expect(mlDecoded!.camera3D).toBeUndefined();
  });
});

describe('SSR renderToString Smoke Tests for 3D UI Components', () => {
  it('renders Math3DViewport, DualViewportPanel, ToolbarSubheader, ExpressionSidebar & CommunityGalleryDrawer in Node SSR without Three.js runtime', () => {
    graphStore.getState().selectTemplate('M3D-01');
    const exprId = graphStore.getState().graph.expressions[0].id;
    graphStore.getState().toggleExpressionProp(exprId, 'showFirstDerivative');
    graphStore.getState().setMath3DProbe({
      exprId,
      label: 'Wave z(x, y)',
      color: '#f97316',
      x: 1,
      y: 0.5,
      z: 1.2,
      nx: 0.1,
      ny: -0.2,
      nz: 0.97,
      dzdx: -0.103,
      dzdy: 0.206,
    });

    const math3dRef = createRef<HTMLCanvasElement>();
    const leftRef = createRef<HTMLCanvasElement>();
    const rightGlRef = createRef<HTMLCanvasElement>();
    const rightOverlayRef = createRef<HTMLCanvasElement>();

    const m3dHtml = renderToString(
      h(Math3DViewport, {
        storeState: graphStore.getState(),
        isDark: true,
        width: 640,
        height: 480,
        dpr: 2,
        canvasRef: math3dRef,
      })
    );
    expect(m3dHtml).toContain('data-testid="math3d-canvas"');
    expect(m3dHtml).toContain(enDict.math3d_preset_iso);
    expect(m3dHtml).toContain(enDict.math3d_proj_persp);
    expect(m3dHtml).toContain('∂z/∂x');

    const dualHtml = renderToString(
      h(DualViewportPanel, {
        storeState: graphStore.getState(),
        isDark: false,
        leftCanvasRef: leftRef,
        rightGlCanvasRef: rightGlRef,
        rightOverlayCanvasRef: rightOverlayRef,
        rightMath3DCanvasRef: math3dRef,
      })
    );
    expect(dualHtml).toContain('data-testid="math3d-canvas"');

    const toolbarHtml = renderToString(
      h(ToolbarSubheader, {
        storeState: graphStore.getState(),
        sidebarOpen: true,
        onToggleSidebar: () => {},
        onExportPng: () => {},
        onToast: () => {},
      })
    );
    expect(toolbarHtml).toContain(enDict.view_optimization_math3d);

    const sidebarHtml = renderToString(
      h(ExpressionSidebar, {
        storeState: graphStore.getState(),
        visibleSection: 'all',
      })
    );
    expect(sidebarHtml).toContain(enDict.math3d_badge_surface);
    expect(sidebarHtml).toContain('katex');

    graphStore.getState().setGalleryDrawerOpen(true, 'examples');
    const galleryHtml = renderToString(
      h(CommunityGalleryDrawer, {
        storeState: graphStore.getState(),
        onToast: () => {},
      })
    );
    expect(galleryHtml).toContain(enDict.gallery_cat_3d);
    expect(galleryHtml).toContain(enDict.m3d01_title);
    graphStore.getState().setGalleryDrawerOpen(false);

    // Clearing probe on resetToBlankCanvas and loadFullState
    expect(graphStore.getState().math3DProbe).not.toBeNull();
    graphStore.getState().resetToBlankCanvas();
    expect(graphStore.getState().math3DProbe).toBeNull();
    graphStore.getState().setMath3DProbe({
      exprId,
      color: '#f97316',
      x: 0,
      y: 0,
      z: 0,
      nx: 0,
      ny: 0,
      nz: 1,
    });
    graphStore.getState().loadFullState(createInitialGraphState('M3D-02'));
    expect(graphStore.getState().math3DProbe).toBeNull();
  });
});

describe('Atomic 3D Auto-Switch, Single-Step Undo & Implicit LOD', () => {
  beforeEach(() => {
    graphStore.getState().selectTemplate('T-00');
  });

  it('auto-switches to dual/3D on addExpression & updateExpressionLatex and reverts cleanly in 1 Undo step', () => {
    // 1. T-00 starts in 2D ('inference') with 2 visible 2D curves
    const init = graphStore.getState();
    expect(init.graph.viewMode).toBe('inference');
    expect(init.graph.expressions.length).toBe(2);
    const undoDepth0 = init.undoStack.length;

    // Adding a 3D expression alongside visible 2D curves switches atomically to 'dual' + 'math_3d'
    init.addExpression('z = a \\cdot \\sin(x) \\cdot \\cos(y)', 'Wave 3D');
    const afterAdd = graphStore.getState();
    expect(afterAdd.graph.viewMode).toBe('dual');
    expect(afterAdd.graph.rightViewportMode).toBe('math_3d');
    expect(afterAdd.graph.expressions.length).toBe(3);
    expect(afterAdd.undoStack.length).toBe(undoDepth0 + 1);

    // Single Ctrl+Z cleanly undoes BOTH the added expression AND the viewport switch
    afterAdd.undo();
    const afterUndoAdd = graphStore.getState();
    expect(afterUndoAdd.graph.viewMode).toBe('inference');
    expect(afterUndoAdd.graph.expressions.length).toBe(2);

    // Redo restores both in 1 step
    afterUndoAdd.redo();
    expect(graphStore.getState().graph.viewMode).toBe('dual');
    expect(graphStore.getState().graph.expressions.length).toBe(3);
    graphStore.getState().undo();

    // 2. Manual updateExpressionLatex on expr-2 (with expr-1 still visible 2D) -> 'dual' + 1-step Undo
    const expr2Id = graphStore.getState().graph.expressions[1].id;
    const origExpr2Latex = graphStore.getState().graph.expressions[1].latex;
    const undoDepth1 = graphStore.getState().undoStack.length;
    graphStore
      .getState()
      .updateExpressionLatex(expr2Id, 'r(t) = (\\cos(t), \\sin(t), 0.3 \\cdot t)');
    expect(graphStore.getState().graph.viewMode).toBe('dual');
    expect(graphStore.getState().graph.rightViewportMode).toBe('math_3d');
    expect(graphStore.getState().undoStack.length).toBe(undoDepth1 + 1);

    graphStore.getState().undo();
    expect(graphStore.getState().graph.viewMode).toBe('inference');
    expect(graphStore.getState().graph.expressions[1].latex).toBe(origExpr2Latex);

    // 3. No visible 2D curves left -> auto-switches to full 3D ('optimization') + 1-step Undo
    graphStore.getState().clearAllExpressions();
    expect(graphStore.getState().graph.viewMode).toBe('inference');
    const undoDepth2 = graphStore.getState().undoStack.length;
    graphStore.getState().addExpression('x^2 + y^2 + z^2 = 9', 'Sphere');
    expect(graphStore.getState().graph.viewMode).toBe('optimization');
    expect(graphStore.getState().graph.rightViewportMode).toBe('math_3d');
    expect(graphStore.getState().undoStack.length).toBe(undoDepth2 + 1);

    graphStore.getState().undo();
    expect(graphStore.getState().graph.viewMode).toBe('inference');
    expect(graphStore.getState().graph.expressions.length).toBe(0);

    // 4. Editing a single expression from 2D to 3D with no other visible 2D curves -> 'optimization'
    graphStore.getState().addExpression('\\sin(x)', 'f(x)');
    expect(graphStore.getState().graph.viewMode).toBe('inference');
    const soleId = graphStore.getState().graph.expressions[0].id;
    const undoDepth3 = graphStore.getState().undoStack.length;
    graphStore.getState().updateExpressionLatex(soleId, 'z = x^2 - y^2');
    expect(graphStore.getState().graph.viewMode).toBe('optimization');
    expect(graphStore.getState().graph.rightViewportMode).toBe('math_3d');
    expect(graphStore.getState().undoStack.length).toBe(undoDepth3 + 1);

    graphStore.getState().undo();
    expect(graphStore.getState().graph.viewMode).toBe('inference');
    expect(graphStore.getState().graph.expressions[0].latex).toBe('\\sin(x)');

    // 5. Edge cases: notes and invalid partial formulas must NOT auto-switch
    graphStore.getState().addExpressionsBatch([{ latex: 'z = x^2 + y^2', kind: 'note' }]);
    expect(graphStore.getState().graph.viewMode).toBe('inference');
    const noteId = graphStore.getState().graph.expressions[1].id;
    graphStore.getState().updateExpressionLatex(noteId, 'x^2 + y^2 + z^2 = 4');
    expect(graphStore.getState().graph.viewMode).toBe('inference');

    graphStore.getState().updateExpressionLatex(soleId, 'z = \\sin(');
    expect(graphStore.getState().graph.viewMode).toBe('inference');

    // 6. ML template (rightViewportMode === 'loss_surface', viewMode === 'dual') switches right pane to 'math_3d' atomically
    graphStore.getState().selectTemplate('T-01');
    expect(graphStore.getState().graph.rightViewportMode).toBe('loss_surface');
    expect(graphStore.getState().graph.viewMode).toBe('dual');
    const undoDepthMl = graphStore.getState().undoStack.length;
    graphStore.getState().addExpression('\\vec{v} = (2, 1, 3)', 'v');
    expect(graphStore.getState().graph.rightViewportMode).toBe('math_3d');
    expect(graphStore.getState().graph.viewMode).toBe('dual');
    expect(graphStore.getState().undoStack.length).toBe(undoDepthMl + 1);

    graphStore.getState().undo();
    expect(graphStore.getState().graph.rightViewportMode).toBe('loss_surface');
    expect(graphStore.getState().graph.viewMode).toBe('dual');
  });

  it('uses coarser adaptive LOD (res 20) for implicit 3D surfaces when interactive=true vs full res (32)', () => {
    const gyroid = createInitialGraphState('M3D-06');
    const baseReq = {
      type: 'EVALUATE_FRAME' as const,
      seq: 1,
      rightViewportMode: gyroid.rightViewportMode,
      viewMode: gyroid.viewMode,
      viewport3D: gyroid.viewport3D,
      expressions: gyroid.expressions,
      paramValues: { a: gyroid.sliders['a']?.value ?? 0 },
      symbolOverrides: gyroid.symbolOverrides,
      subgradConvention: gyroid.subgradConvention,
      leftViewport: gyroid.leftViewport,
      rightViewport: gyroid.rightViewport,
      screenWidth: 640,
      screenHeight: 480,
      dataPoints: [],
      lossKind: gyroid.lossKind,
      regularizationKind: gyroid.regularizationKind,
      regularizationRadius: gyroid.regularizationRadius,
      batchNormEnabled: false,
      optimizerRace: gyroid.optimizerRace,
      hoveredDataPointId: null,
    };

    const fullRes = executeComputeJob({ ...baseReq, seq: 1, interactive: false });
    const fastRes = executeComputeJob({ ...baseReq, seq: 2, interactive: true });

    const fullPkt = fullRes.math3DPackets?.[0];
    const fastPkt = fastRes.math3DPackets?.[0];
    expect(fullPkt?.kind).toBe('surface');
    expect(fastPkt?.kind).toBe('surface');

    if (fullPkt?.kind === 'surface' && fastPkt?.kind === 'surface') {
      expect(fastPkt.positions.length).toBeGreaterThan(100);
      expect(fastPkt.indices.length).toBeGreaterThan(100);
      expect(fastPkt.positions.length).toBeLessThan(fullPkt.positions.length);
      expect(fastPkt.indices.length).toBeLessThan(fullPkt.indices.length);
    }
  });

  it('auto-switches atomically for every 3D quick formula, bare f(x,y) coexistence, and note-to-math conversion', () => {
    // Every item in QUICK_FORMULA_3D_GROUP triggers atomic 3D switch + 1-step Undo from T-00
    for (const qf of QUICK_FORMULA_3D_GROUP.items) {
      graphStore.getState().selectTemplate('T-00');
      const undoBefore = graphStore.getState().undoStack.length;
      graphStore.getState().addExpression(qf.latex, qf.label);
      expect(graphStore.getState().graph.rightViewportMode).toBe('math_3d');
      expect(graphStore.getState().graph.viewMode).toBe('dual');
      expect(graphStore.getState().undoStack.length).toBe(undoBefore + 1);
      graphStore.getState().undo();
      expect(graphStore.getState().graph.viewMode).toBe('inference');
      expect(graphStore.getState().graph.expressions.length).toBe(2);
    }

    // Bare f(x, y) becomes explicit_3d once math_3d is active, so adding another 3D expr switches to full 'optimization' (not empty 'dual')
    graphStore.getState().selectTemplate('T-00');
    graphStore.getState().clearAllExpressions();
    graphStore.getState().addExpression('\\sin(x) \\cdot \\cos(y)', 'bare');
    expect(graphStore.getState().graph.viewMode).toBe('inference');
    graphStore.getState().addExpression('z = x^2 + y^2', 'paraboloid');
    expect(graphStore.getState().graph.rightViewportMode).toBe('math_3d');
    expect(graphStore.getState().graph.viewMode).toBe('optimization');

    // Converting a note containing a 3D formula into 'plot' atomically reveals 3D + 1-step Undo
    graphStore.getState().selectTemplate('T-00');
    graphStore.getState().clearAllExpressions();
    graphStore.getState().addExpressionsBatch([{ latex: 'z = x^2 - y^2', kind: 'note' }]);
    const noteId = graphStore.getState().graph.expressions[0].id;
    expect(graphStore.getState().graph.viewMode).toBe('inference');
    const undoBeforeConvert = graphStore.getState().undoStack.length;
    graphStore.getState().setExpressionKind(noteId, 'plot');
    expect(graphStore.getState().graph.rightViewportMode).toBe('math_3d');
    expect(graphStore.getState().graph.viewMode).toBe('optimization');
    expect(graphStore.getState().undoStack.length).toBe(undoBeforeConvert + 1);
    graphStore.getState().undo();
    expect(graphStore.getState().graph.viewMode).toBe('inference');
    expect(graphStore.getState().graph.expressions[0].kind).toBe('note');
  });

  it('drives interactive LOD lifecycle cleanly across scrubbing, 150ms settle, pointerup, playback, and once-mode end', () => {
    vi.useFakeTimers();
    try {
      let fakeNow = 0;
      const calls: Array<{ interactive: boolean; a: number }> = [];
      const controller = createInteractiveLodController({
        now: () => fakeNow,
        getLatestGraph: () => graphStore.getState().graph,
        dispatch: (g, interactive) => {
          calls.push({ interactive, a: g.sliders['a']?.value ?? 0 });
        },
      });

      const scheduleFromStore = (nonSliderChanged = false): void => {
        const st = graphStore.getState();
        controller.schedule(st.graph, st.sliderScrubbing, nonSliderChanged);
      };

      // 1. Initial mount on M3D-06 (Gyroid) -> full res (interactive: false)
      graphStore.getState().selectTemplate('M3D-06');
      scheduleFromStore(true);
      expect(calls).toEqual([{ interactive: false, a: 0 }]);

      // 2. Single discrete stepSliderByDelta even at t = 10ms (< 180ms from mount!) -> full res immediately
      fakeNow = 10;
      graphStore.getState().stepSliderByDelta('a', 1);
      scheduleFromStore(false);
      expect(calls.length).toBe(2);
      expect(calls[1].interactive).toBe(false);
      vi.advanceTimersByTime(LOD_SETTLE_DELAY_MS + 50);
      expect(calls.length).toBe(2); // No spurious settle timer

      // 3. Range slider scrubbing (setSliderValue(..., false)) drops to interactive on tick 1 and settles after 150ms
      fakeNow = 1000;
      graphStore.getState().setSliderValue('a', 0.4, false);
      scheduleFromStore(false);
      expect(calls[calls.length - 1]).toEqual({ interactive: true, a: 0.4 });

      fakeNow = 1016;
      graphStore.getState().setSliderValue('a', 0.6, false);
      scheduleFromStore(false);
      expect(calls[calls.length - 1]).toEqual({ interactive: true, a: 0.6 });

      // Pausing drag without pointerup triggers a single settle dispatch at 150ms
      vi.advanceTimersByTime(LOD_SETTLE_DELAY_MS - 1);
      expect(calls.length).toBe(4);
      vi.advanceTimersByTime(1);
      expect(calls.length).toBe(5);
      expect(calls[4]).toEqual({ interactive: false, a: 0.6 });

      // Releasing pointer (setSliderValue(..., true)) with same value AFTER settle skips redundant full-res compute
      fakeNow = 1200;
      graphStore.getState().setSliderValue('a', 0.6, true);
      scheduleFromStore(false);
      expect(calls.length).toBe(5);

      // 4. Releasing pointer BEFORE 150ms immediately settles to interactive: false and cancels pending timer
      fakeNow = 2000;
      graphStore.getState().setSliderValue('a', 0.9, false);
      scheduleFromStore(false);
      expect(calls[calls.length - 1]).toEqual({ interactive: true, a: 0.9 });

      fakeNow = 2030;
      graphStore.getState().setSliderValue('a', 0.9, true);
      scheduleFromStore(false);
      expect(calls[calls.length - 1]).toEqual({ interactive: false, a: 0.9 });
      const countAfterEarlyRelease = calls.length;
      vi.advanceTimersByTime(LOD_SETTLE_DELAY_MS + 50);
      expect(calls.length).toBe(countAfterEarlyRelease);

      // 5. Playback (playing: true) -> interactive: true; Pause -> immediate interactive: false
      fakeNow = 3000;
      graphStore
        .getState()
        .updateSliderBounds('a', { playing: true, loopMode: 'once', value: 1.49 });
      scheduleFromStore(false);
      expect(calls[calls.length - 1].interactive).toBe(true);

      // Final playback frame hitting max in 'once' mode (playing: true -> false + value change) immediately sharpens
      fakeNow = 3016;
      graphStore.getState().stepPlayingSliders(0.05);
      expect(graphStore.getState().graph.sliders['a'].playing).toBe(false);
      scheduleFromStore(false);
      expect(calls[calls.length - 1].interactive).toBe(false);
      const countAfterOnceEnd = calls.length;
      vi.advanceTimersByTime(LOD_SETTLE_DELAY_MS + 50);
      expect(calls.length).toBe(countAfterOnceEnd);

      // 6. Inactive 3D mode (2D 'inference') never drops to interactive LOD
      graphStore.getState().selectTemplate('T-00');
      scheduleFromStore(true);
      fakeNow = 4000;
      graphStore.getState().setSliderValue('a', 1.5, false);
      scheduleFromStore(false);
      expect(calls[calls.length - 1].interactive).toBe(false);

      // 7. dispose() cancels any pending settle timer cleanly
      graphStore.getState().selectTemplate('M3D-06');
      scheduleFromStore(true);
      fakeNow = 5000;
      graphStore.getState().setSliderValue('a', 0.2, false);
      scheduleFromStore(false);
      const countBeforeDispose = calls.length;
      controller.dispose();
      vi.advanceTimersByTime(LOD_SETTLE_DELAY_MS + 50);
      expect(calls.length).toBe(countBeforeDispose);
    } finally {
      vi.useRealTimers();
    }
  });
});
