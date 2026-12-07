/**
 * Standard LaTeX & Cortex ComputeEngine Adapter Test Suite:
 * - First-class `\sqrt[n]{x}` (1D & 3D, real odd roots for x < 0, Jet2 derivatives, symbolic diff)
 * - Trig powers (`\sin^2(x) + \cos^2(x)`), bare trig/log/frac (`\sin x`, `\frac 1 2 x`)
 * - Inverse trig (`\sin^{-1}(x)`, `\cos^{-1}(x)`, `\tan^{-1}(x)`)
 * - Subscripted logs (`\log_2(x)`, `\log_{10}(x)`, `\log_b(x)`)
 * - Rounding, absolute value bars, factorials, binomials, big operators, and `\begin{cases}`
 * - Invalid LaTeX rejection
 */
import { describe, expect, it } from 'vitest';
import {
  compileJet2Kernel,
  compileMultivarKernel,
} from '../core/calculus/jit-compiler';
import {
  mathJsonToLatex,
  symbolicDiff,
} from '../core/calculus/symbolic-diff';
import { classifyLatexExpression } from '../core/parser/ast-classifier';
import { parseLatexToMathJson } from '../core/parser/cortex-setup';
import { DEFAULT_VIEWPORT_3D } from '../renderers/math3d/three-types';
import { createInitialGraphState } from '../state/store';
import { executeComputeJob } from '../worker/compute.worker';

describe('Standard LaTeX via @cortex-js/compute-engine Adapter', () => {
  it('supports \\sqrt[n]{x} in 1D (positive, zero, odd negative branches, Jet2 derivative, symbolic diff)', () => {
    const cls = classifyLatexExpression('\\sqrt[n]{x}');
    expect(cls.valid).toBe(true);
    expect(cls.plotKind).toBe('curve_2d');
    expect(cls.symbols.find((s) => s.name === 'x')?.role).toBe('data_var');
    expect(cls.symbols.find((s) => s.name === 'n')?.role).toBe('hyperparam');

    const kernel = compileJet2Kernel(cls.stabilizedExpr, 'x');

    // Even root n = 2
    expect(kernel.evalJet2(9, { n: 2 }).v).toBeCloseTo(3, 8);
    expect(Number.isNaN(kernel.evalJet2(-4, { n: 2 }).v)).toBe(true);

    // Odd root n = 3 (positive, negative, zero, and derivative at both +8 and -8)
    const jPos = kernel.evalJet2(8, { n: 3 });
    expect(jPos.v).toBeCloseTo(2, 8);
    expect(jPos.d1).toBeCloseTo((1 / 3) * Math.pow(8, -2 / 3), 8);

    const jNeg = kernel.evalJet2(-8, { n: 3 });
    expect(jNeg.v).toBeCloseTo(-2, 8);
    expect(jNeg.d1).toBeCloseTo(1 / 12, 8);

    const jZero = kernel.evalJet2(0, { n: 3 });
    expect(jZero.v).toBe(0);
    expect(jZero.d1).toBe(0);

    // Higher odd root n = 5 & even root n = 4
    expect(kernel.evalJet2(-32, { n: 5 }).v).toBeCloseTo(-2, 8);
    expect(kernel.evalJet2(16, { n: 4 }).v).toBeCloseTo(2, 8);
    expect(Number.isNaN(kernel.evalJet2(-16, { n: 4 }).v)).toBe(true);

    // Symbolic diff & LaTeX round-trip
    expect(mathJsonToLatex(['NthRoot', 'x', 'n'])).toBe('\\sqrt[n]{x}');
    const derivLatex = mathJsonToLatex(symbolicDiff(cls.stabilizedExpr, 'x'));
    expect(derivLatex).toContain('n');
  });

  it('supports \\sqrt[n]{x^2 + y^2} inside 3D surfaces and meshes in worker', () => {
    const cls = classifyLatexExpression('z = \\sin(\\sqrt[n]{x^2 + y^2})');
    expect(cls.valid).toBe(true);
    expect(cls.plotKind).toBe('explicit_3d');
    expect(cls.independentVars).toEqual(['x', 'y']);
    expect(cls.symbols.filter((s) => s.role !== 'data_var').map((s) => s.name)).toEqual(['n']);

    const mv = compileMultivarKernel(cls.stabilizedExpr, ['x', 'y']);
    expect(mv.eval2(3, 4, { n: 2 })).toBeCloseTo(Math.sin(5), 6);
    expect(mv.eval2(0, 8, { n: 3 })).toBeCloseTo(Math.sin(4), 6);

    const init = createInitialGraphState('T-00');
    const res = executeComputeJob({
      type: 'EVALUATE_FRAME',
      seq: 1,
      expressions: [
        {
          id: 'nth-3d',
          latex: 'z = \\sin(\\sqrt[n]{x^2 + y^2})',
          kind: 'plot',
          label: 'z',
          color: '#f97316',
          visible: true,
          lineStyle: 'solid',
          lineWidth: 2.5,
          showFirstDerivative: true,
          showSecondDerivative: false,
          fitLoss: false,
        },
      ],
      paramValues: { n: 3 },
      paramBounds: {},
      symbolOverrides: {},
      subgradConvention: 'zero',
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
      graphDimension: '3d',
      viewMode: 'inference',
      viewport3D: DEFAULT_VIEWPORT_3D,
    });

    const pkt = res.math3DPackets?.[0];
    expect(pkt?.kind).toBe('surface');
    if (pkt?.kind === 'surface') {
      expect(pkt.positions.length).toBeGreaterThan(300);
      expect(pkt.indices.length).toBeGreaterThan(300);
      expect(pkt.partialDxLatex).toBeDefined();
      expect(pkt.partialDyLatex).toBeDefined();
    }
  });

  it('parses and evaluates trig powers, bare LaTeX commands, and inverse trig functions', () => {
    const trigId = parseLatexToMathJson('\\sin^2(x) + \\cos^2(x)');
    expect(trigId.valid).toBe(true);
    const kTrig = compileJet2Kernel(trigId.expr, 'x');
    for (const x of [-5, -1.7, 0, 1.2, 4.5]) {
      expect(kTrig.evalJet2(x, {}).v).toBeCloseTo(1, 10);
      expect(kTrig.evalJet2(x, {}).d1).toBeCloseTo(0, 10);
    }

    const bare = parseLatexToMathJson('\\sin x + \\cos 2x + \\frac 1 2 x');
    expect(bare.valid).toBe(true);
    const kBare = compileJet2Kernel(bare.expr, 'x');
    expect(kBare.evalJet2(1, {}).v).toBeCloseTo(Math.sin(1) + Math.cos(2) + 0.5, 10);

    const inv = parseLatexToMathJson('\\sin^{-1}(x) + \\cos^{-1}(x) + \\tan^{-1}(x)');
    expect(inv.valid).toBe(true);
    const kInv = compileJet2Kernel(inv.expr, 'x');
    expect(kInv.evalJet2(0.5, {}).v).toBeCloseTo(Math.PI / 2 + Math.atan(0.5), 8);
  });

  it('parses subscripted logs, floor/ceil/lvert, factorials, binomials, sums, and cases', () => {
    const log2Res = parseLatexToMathJson('\\log_2(x)');
    expect(log2Res.valid).toBe(true);
    expect(compileJet2Kernel(log2Res.expr, 'x').evalJet2(8, {}).v).toBeCloseTo(3, 10);

    const log10Res = parseLatexToMathJson('\\log_{10}(x)');
    expect(log10Res.valid).toBe(true);
    expect(compileJet2Kernel(log10Res.expr, 'x').evalJet2(100, {}).v).toBeCloseTo(2, 10);

    const logBRes = parseLatexToMathJson('\\log_b(x)');
    expect(logBRes.valid).toBe(true);
    expect(compileJet2Kernel(logBRes.expr, 'x').evalJet2(9, { b: 3 }).v).toBeCloseTo(2, 10);

    const roundRes = parseLatexToMathJson('\\lfloor x \\rfloor + \\lceil x \\rceil + \\lvert x - 2 \\rvert');
    expect(roundRes.valid).toBe(true);
    expect(compileJet2Kernel(roundRes.expr, 'x').evalJet2(1.3, {}).v).toBeCloseTo(1 + 2 + 0.7, 10);

    const factRes = parseLatexToMathJson('x! + (x + 1)!');
    expect(factRes.valid).toBe(true);
    expect(compileJet2Kernel(factRes.expr, 'x').evalJet2(3, {}).v).toBeCloseTo(6 + 24, 6);

    const binomRes = parseLatexToMathJson('\\binom{n}{k}');
    expect(binomRes.valid).toBe(true);
    expect(compileJet2Kernel(binomRes.expr, 'x').evalJet2(0, { n: 5, k: 2 }).v).toBeCloseTo(10, 6);

    const sumFactRes = parseLatexToMathJson('\\sum_{i=1}^{5} \\frac{x^i}{i!}');
    expect(sumFactRes.valid).toBe(true);
    const expectedTaylor = 1 + 1 / 2 + 1 / 6 + 1 / 24 + 1 / 120;
    expect(compileJet2Kernel(sumFactRes.expr, 'x').evalJet2(1, {}).v).toBeCloseTo(expectedTaylor, 10);

    const casesRes = parseLatexToMathJson('\\begin{cases} -x & x < 0 \\\\ x^2 & x \\ge 0 \\end{cases}');
    expect(casesRes.valid).toBe(true);
    const kCases = compileJet2Kernel(casesRes.expr, 'x');
    expect(kCases.evalJet2(-3, {}).v).toBeCloseTo(3, 10);
    expect(kCases.evalJet2(3, {}).v).toBeCloseTo(9, 10);

    const casesCommaRes = parseLatexToMathJson('\\begin{cases} -x, & x < 0 \\\\ x^2, & \\text{otherwise} \\end{cases}');
    expect(casesCommaRes.valid).toBe(true);
    const kCasesComma = compileJet2Kernel(casesCommaRes.expr, 'x');
    expect(kCasesComma.evalJet2(-4, {}).v).toBeCloseTo(4, 10);
    expect(kCasesComma.evalJet2(4, {}).v).toBeCloseTo(16, 10);
  });

  it('rejects invalid LaTeX commands and unclosed radicals cleanly', () => {
    expect(parseLatexToMathJson('\\totallyUnknownMacro{x}').valid).toBe(false);
    expect(parseLatexToMathJson('\\sqrt[3]{').valid).toBe(false);
  });
});
