/**
 * Unboxed Scalar Register JIT Compiler with CSE [FR-2.3, FR-2.4, NFR-1].
 *
 * Compiles a stabilized MathJsonExpr AST into:
 * 1. `evaluateJet2(x, params, out)` — computes (v, d1, d2, branchMask, discMask)
 *    using flat local registers (v0, d1_0, d2_0, bm0, dm0) inside a V8 closure
 *    with ZERO heap object allocations per sample.
 * 2. `evaluateScalar(x, params)` — fast scalar closure for 3D surfaces and vector fields.
 */
import type { Jet2Tuple, MathJsonExpr, SubgradConvention } from '../../types/math';
import {
  applyStabilityPass,
  type StabilityPassOptions,
} from '../parser/stability-pass';
import { SafeMathRuntime } from './safe-math-runtime';

export interface CompiledJet2Kernel {
  /** Evaluates Jet2 at independent variable `x` into a reusable 5-float buffer `out` */
  evalInto: (
    x: number,
    params: Record<string, number>,
    out: Float64Array,
    convention?: SubgradConvention,
    diracTau?: number
  ) => void;
  /** Convenience wrapper returning a Jet2Tuple */
  evalJet2: (
    x: number,
    params: Record<string, number>,
    convention?: SubgradConvention,
    diracTau?: number
  ) => Jet2Tuple;
  /** Ultra-fast scalar-only evaluation */
  evalScalar: (x: number, params: Record<string, number>) => number;
}

export const MAX_AST_NODES = 1500;
export const MAX_AST_DEPTH = 48;

export function validateAstComplexity(
  ast: MathJsonExpr,
  limits: { maxNodes?: number; maxDepth?: number } = {}
): { nodeCount: number; maxDepth: number } {
  const maxNodes = limits.maxNodes ?? MAX_AST_NODES;
  const maxDepth = limits.maxDepth ?? MAX_AST_DEPTH;
  let nodeCount = 0;
  let observedMaxDepth = 0;

  const stack: Array<{ node: MathJsonExpr; depth: number }> = [{ node: ast, depth: 1 }];
  while (stack.length > 0) {
    const { node, depth } = stack.pop()!;
    nodeCount++;
    if (nodeCount > maxNodes) {
      throw new Error(
        `Expression exceeds maximum complexity limit (${maxNodes} AST nodes)`
      );
    }
    if (depth > observedMaxDepth) observedMaxDepth = depth;
    if (depth > maxDepth) {
      throw new Error(
        `Expression exceeds maximum nesting depth limit (${maxDepth})`
      );
    }
    if (Array.isArray(node)) {
      for (let i = 1; i < node.length; i++) {
        stack.push({ node: node[i], depth: depth + 1 });
      }
    }
  }

  return { nodeCount, maxDepth: observedMaxDepth };
}

export function compileJet2Kernel(
  rawAst: MathJsonExpr,
  indepVar = 'x',
  stabilityOptions?: StabilityPassOptions
): CompiledJet2Kernel {
  validateAstComplexity(rawAst);
  const ast = applyStabilityPass(rawAst, stabilityOptions);
  validateAstComplexity(ast);

  // Common Subexpression Elimination (CSE) table
  const cseMap = new Map<string, number>();
  const statements: string[] = [];
  const scalarStatements: string[] = [];
  let regCounter = 0;
  let bitCounter = 1;

  function emitNode(node: MathJsonExpr): number {
    const key = JSON.stringify(node);
    const cached = cseMap.get(key);
    if (cached !== undefined) return cached;

    const id = regCounter++;

    if (typeof node === 'number') {
      const lit = Number.isFinite(node) ? String(node) : 'NaN';
      statements.push(`const v${id} = ${lit}, d1_${id} = 0.0, d2_${id} = 0.0, bm${id} = 0, dm${id} = 0;`);
      scalarStatements.push(`const v${id} = ${lit};`);
      cseMap.set(key, id);
      return id;
    }

    if (typeof node === 'string') {
      if (node === 'ExponentialE') {
        statements.push(`const v${id} = ${Math.E}, d1_${id} = 0.0, d2_${id} = 0.0, bm${id} = 0, dm${id} = 0;`);
        scalarStatements.push(`const v${id} = ${Math.E};`);
      } else if (node === 'Pi') {
        statements.push(`const v${id} = ${Math.PI}, d1_${id} = 0.0, d2_${id} = 0.0, bm${id} = 0, dm${id} = 0;`);
        scalarStatements.push(`const v${id} = ${Math.PI};`);
      } else if (node === indepVar) {
        statements.push(`const v${id} = x, d1_${id} = 1.0, d2_${id} = 0.0, bm${id} = 0, dm${id} = 0;`);
        scalarStatements.push(`const v${id} = x;`);
      } else {
        statements.push(
          `const v${id} = (params[${JSON.stringify(node)}] ?? 1.0), d1_${id} = 0.0, d2_${id} = 0.0, bm${id} = 0, dm${id} = 0;`
        );
        scalarStatements.push(`const v${id} = (params[${JSON.stringify(node)}] ?? 1.0);`);
      }
      cseMap.set(key, id);
      return id;
    }

    if (!Array.isArray(node)) {
      statements.push(`const v${id} = 0.0, d1_${id} = 0.0, d2_${id} = 0.0, bm${id} = 0, dm${id} = 0;`);
      scalarStatements.push(`const v${id} = 0.0;`);
      return id;
    }

    const [head, ...args] = node;
    const childIds = args.map(emitNode);
    const nextBit = (): number => 1 << (bitCounter++ % 29);

    switch (head) {
      case 'Negate': {
        const a = childIds[0];
        statements.push(
          `const v${id} = -v${a}, d1_${id} = -d1_${a}, d2_${id} = -d2_${a}, bm${id} = bm${a}, dm${id} = dm${a};`
        );
        scalarStatements.push(`const v${id} = -v${a};`);
        break;
      }

      case 'Add': {
        const [a, b] = childIds;
        statements.push(
          `const v${id} = v${a} + v${b}, d1_${id} = d1_${a} + d1_${b}, d2_${id} = d2_${a} + d2_${b}, bm${id} = bm${a} | bm${b}, dm${id} = dm${a} | dm${b};`
        );
        scalarStatements.push(`const v${id} = v${a} + v${b};`);
        break;
      }

      case 'Subtract': {
        const [a, b] = childIds;
        statements.push(
          `const v${id} = v${a} - v${b}, d1_${id} = d1_${a} - d1_${b}, d2_${id} = d2_${a} - d2_${b}, bm${id} = bm${a} | bm${b}, dm${id} = dm${a} | dm${b};`
        );
        scalarStatements.push(`const v${id} = v${a} - v${b};`);
        break;
      }

      case 'Multiply': {
        const [a, b] = childIds;
        statements.push(
          `const v${id} = v${a} * v${b}, ` +
            `d1_${id} = d1_${a} * v${b} + v${a} * d1_${b}, ` +
            `d2_${id} = d2_${a} * v${b} + 2.0 * d1_${a} * d1_${b} + v${a} * d2_${b}, ` +
            `bm${id} = bm${a} | bm${b}, dm${id} = dm${a} | dm${b};`
        );
        scalarStatements.push(`const v${id} = v${a} * v${b};`);
        break;
      }

      case 'Divide': {
        const [a, b] = childIds;
        const bit = nextBit();
        // Mark pole discontinuity bit when denominator v_b changes sign!
        statements.push(
          `const inv_${id} = v${b} === 0.0 ? NaN : 1.0 / v${b}; ` +
            `const v${id} = v${a} * inv_${id}; ` +
            `const d1_${id} = (d1_${a} - v${id} * d1_${b}) * inv_${id}; ` +
            `const d2_${id} = (d2_${a} - 2.0 * d1_${id} * d1_${b} - v${id} * d2_${b}) * inv_${id}; ` +
            `const bm${id} = bm${a} | bm${b}; ` +
            `const dm${id} = dm${a} | dm${b} | (v${b} >= 0.0 ? ${bit} : 0);`
        );
        scalarStatements.push(`const v${id} = v${b} === 0.0 ? NaN : v${a} / v${b};`);
        break;
      }

      case 'Power': {
        const [a, b] = childIds;
        statements.push(
          `let v${id}, d1_${id}, d2_${id}, bm${id} = bm${a} | bm${b}, dm${id} = dm${a} | dm${b}; ` +
            `if (d1_${b} === 0.0 && d2_${b} === 0.0) { ` +
            `  v${id} = Math.pow(v${a}, v${b}); ` +
            `  const p1 = v${b} === 0.0 ? 0.0 : v${b} * Math.pow(v${a}, v${b} - 1.0); ` +
            `  const p2 = (v${b} === 0.0 || v${b} === 1.0) ? 0.0 : v${b} * (v${b} - 1.0) * Math.pow(v${a}, v${b} - 2.0); ` +
            `  d1_${id} = p1 * d1_${a}; ` +
            `  d2_${id} = p1 * d2_${a} + p2 * d1_${a} * d1_${a}; ` +
            `} else { ` +
            `  v${id} = Math.pow(v${a}, v${b}); ` +
            `  const lna = v${a} > 0.0 ? Math.log(v${a}) : NaN; ` +
            `  const u1 = d1_${b} * lna + (v${b} / v${a}) * d1_${a}; ` +
            `  d1_${id} = v${id} * u1; ` +
            `  d2_${id} = v${id} * (u1 * u1 + d2_${b} * lna + 2.0 * d1_${b} * d1_${a} / v${a} + v${b} * (d2_${a} * v${a} - d1_${a} * d1_${a}) / (v${a} * v${a})); ` +
            `}`
        );
        scalarStatements.push(`const v${id} = Math.pow(v${a}, v${b});`);
        break;
      }

      case 'Sin': {
        const a = childIds[0];
        statements.push(
          `const v${id} = Math.sin(v${a}), c_${id} = Math.cos(v${a}); ` +
            `const d1_${id} = c_${id} * d1_${a}, d2_${id} = c_${id} * d2_${a} - v${id} * d1_${a} * d1_${a}, bm${id} = bm${a}, dm${id} = dm${a};`
        );
        scalarStatements.push(`const v${id} = Math.sin(v${a});`);
        break;
      }

      case 'Cos': {
        const a = childIds[0];
        statements.push(
          `const v${id} = Math.cos(v${a}), s_${id} = Math.sin(v${a}); ` +
            `const d1_${id} = -s_${id} * d1_${a}, d2_${id} = -s_${id} * d2_${a} - v${id} * d1_${a} * d1_${a}, bm${id} = bm${a}, dm${id} = dm${a};`
        );
        scalarStatements.push(`const v${id} = Math.cos(v${a});`);
        break;
      }

      case 'Tan': {
        const a = childIds[0];
        const bit = nextBit();
        statements.push(
          `const c_${id} = Math.cos(v${a}), v${id} = Math.tan(v${a}), sec2_${id} = 1.0 / (c_${id} * c_${id}); ` +
            `const d1_${id} = sec2_${id} * d1_${a}, d2_${id} = sec2_${id} * d2_${a} + 2.0 * sec2_${id} * v${id} * d1_${a} * d1_${a}; ` +
            `const bm${id} = bm${a}, dm${id} = dm${a} | (c_${id} >= 0.0 ? ${bit} : 0);`
        );
        scalarStatements.push(`const v${id} = Math.tan(v${a});`);
        break;
      }

      case 'Cot': {
        const a = childIds[0];
        const bit = nextBit();
        statements.push(
          `const s_${id} = Math.sin(v${a}), c_${id} = Math.cos(v${a}), v${id} = s_${id} === 0.0 ? NaN : c_${id} / s_${id}, csc2_${id} = 1.0 / (s_${id} * s_${id}); ` +
            `const d1_${id} = -csc2_${id} * d1_${a}, d2_${id} = -csc2_${id} * d2_${a} + 2.0 * csc2_${id} * v${id} * d1_${a} * d1_${a}; ` +
            `const bm${id} = bm${a}, dm${id} = dm${a} | (s_${id} >= 0.0 ? ${bit} : 0);`
        );
        scalarStatements.push(`const v${id} = Math.sin(v${a}) === 0.0 ? NaN : Math.cos(v${a}) / Math.sin(v${a});`);
        break;
      }

      case 'Sec': {
        const a = childIds[0];
        const bit = nextBit();
        statements.push(
          `const c_${id} = Math.cos(v${a}), v${id} = c_${id} === 0.0 ? NaN : 1.0 / c_${id}, t_${id} = Math.tan(v${a}); ` +
            `const fp_${id} = v${id} * t_${id}, fpp_${id} = v${id} * (t_${id} * t_${id} + v${id} * v${id}); ` +
            `const d1_${id} = fp_${id} * d1_${a}, d2_${id} = fp_${id} * d2_${a} + fpp_${id} * d1_${a} * d1_${a}; ` +
            `const bm${id} = bm${a}, dm${id} = dm${a} | (c_${id} >= 0.0 ? ${bit} : 0);`
        );
        scalarStatements.push(`const v${id} = Math.cos(v${a}) === 0.0 ? NaN : 1.0 / Math.cos(v${a});`);
        break;
      }

      case 'Csc': {
        const a = childIds[0];
        const bit = nextBit();
        statements.push(
          `const s_${id} = Math.sin(v${a}), v${id} = s_${id} === 0.0 ? NaN : 1.0 / s_${id}, cot_${id} = Math.cos(v${a}) / s_${id}; ` +
            `const fp_${id} = -v${id} * cot_${id}, fpp_${id} = v${id} * (cot_${id} * cot_${id} + v${id} * v${id}); ` +
            `const d1_${id} = fp_${id} * d1_${a}, d2_${id} = fp_${id} * d2_${a} + fpp_${id} * d1_${a} * d1_${a}; ` +
            `const bm${id} = bm${a}, dm${id} = dm${a} | (s_${id} >= 0.0 ? ${bit} : 0);`
        );
        scalarStatements.push(`const v${id} = Math.sin(v${a}) === 0.0 ? NaN : 1.0 / Math.sin(v${a});`);
        break;
      }

      case 'Asin': {
        const a = childIds[0];
        const bit = nextBit();
        statements.push(
          `const v${id} = Math.abs(v${a}) <= 1.0 ? Math.asin(v${a}) : NaN; ` +
            `const q_${id} = 1.0 - v${a} * v${a}, fp_${id} = q_${id} > 1e-15 ? 1.0 / Math.sqrt(q_${id}) : NaN; ` +
            `const fpp_${id} = q_${id} > 1e-15 ? v${a} / (q_${id} * Math.sqrt(q_${id})) : NaN; ` +
            `const d1_${id} = fp_${id} * d1_${a}, d2_${id} = fp_${id} * d2_${a} + fpp_${id} * d1_${a} * d1_${a}; ` +
            `const bm${id} = bm${a}, dm${id} = dm${a} | (Math.abs(v${a}) <= 1.0 ? ${bit} : 0);`
        );
        scalarStatements.push(`const v${id} = Math.abs(v${a}) <= 1.0 ? Math.asin(v${a}) : NaN;`);
        break;
      }

      case 'Acos': {
        const a = childIds[0];
        const bit = nextBit();
        statements.push(
          `const v${id} = Math.abs(v${a}) <= 1.0 ? Math.acos(v${a}) : NaN; ` +
            `const q_${id} = 1.0 - v${a} * v${a}, fp_${id} = q_${id} > 1e-15 ? -1.0 / Math.sqrt(q_${id}) : NaN; ` +
            `const fpp_${id} = q_${id} > 1e-15 ? -v${a} / (q_${id} * Math.sqrt(q_${id})) : NaN; ` +
            `const d1_${id} = fp_${id} * d1_${a}, d2_${id} = fp_${id} * d2_${a} + fpp_${id} * d1_${a} * d1_${a}; ` +
            `const bm${id} = bm${a}, dm${id} = dm${a} | (Math.abs(v${a}) <= 1.0 ? ${bit} : 0);`
        );
        scalarStatements.push(`const v${id} = Math.abs(v${a}) <= 1.0 ? Math.acos(v${a}) : NaN;`);
        break;
      }

      case 'Atan': {
        const a = childIds[0];
        statements.push(
          `const v${id} = Math.atan(v${a}), fp_${id} = 1.0 / (1.0 + v${a} * v${a}), fpp_${id} = -2.0 * v${a} * fp_${id} * fp_${id}; ` +
            `const d1_${id} = fp_${id} * d1_${a}, d2_${id} = fp_${id} * d2_${a} + fpp_${id} * d1_${a} * d1_${a}, bm${id} = bm${a}, dm${id} = dm${a};`
        );
        scalarStatements.push(`const v${id} = Math.atan(v${a});`);
        break;
      }

      case 'Sinh': {
        const a = childIds[0];
        statements.push(
          `const v${id} = Math.sinh(v${a}), ch_${id} = Math.cosh(v${a}); ` +
            `const d1_${id} = ch_${id} * d1_${a}, d2_${id} = ch_${id} * d2_${a} + v${id} * d1_${a} * d1_${a}, bm${id} = bm${a}, dm${id} = dm${a};`
        );
        scalarStatements.push(`const v${id} = Math.sinh(v${a});`);
        break;
      }

      case 'Cosh': {
        const a = childIds[0];
        statements.push(
          `const v${id} = Math.cosh(v${a}), sh_${id} = Math.sinh(v${a}); ` +
            `const d1_${id} = sh_${id} * d1_${a}, d2_${id} = sh_${id} * d2_${a} + v${id} * d1_${a} * d1_${a}, bm${id} = bm${a}, dm${id} = dm${a};`
        );
        scalarStatements.push(`const v${id} = Math.cosh(v${a});`);
        break;
      }

      case 'Sinc': {
        const a = childIds[0];
        statements.push(
          `const v${id} = rt.sinc(v${a}), fp_${id} = rt.sincDeriv1(v${a}), fpp_${id} = rt.sincDeriv2(v${a}); ` +
            `const d1_${id} = fp_${id} * d1_${a}, d2_${id} = fp_${id} * d2_${a} + fpp_${id} * d1_${a} * d1_${a}, bm${id} = bm${a}, dm${id} = dm${a};`
        );
        scalarStatements.push(`const v${id} = rt.sinc(v${a});`);
        break;
      }

      case 'Exp': {
        const a = childIds[0];
        statements.push(
          `const v${id} = Math.exp(v${a}), d1_${id} = v${id} * d1_${a}, d2_${id} = v${id} * (d2_${a} + d1_${a} * d1_${a}), bm${id} = bm${a}, dm${id} = dm${a};`
        );
        scalarStatements.push(`const v${id} = Math.exp(v${a});`);
        break;
      }

      case 'Ln': {
        const a = childIds[0];
        const bit = nextBit();
        statements.push(
          `const v${id} = v${a} > 0.0 ? Math.log(v${a}) : NaN; ` +
            `const inv_${id} = v${a} > 0.0 ? 1.0 / v${a} : NaN; ` +
            `const d1_${id} = inv_${id} * d1_${a}, d2_${id} = inv_${id} * d2_${a} - inv_${id} * inv_${id} * d1_${a} * d1_${a}; ` +
            `const bm${id} = bm${a}, dm${id} = dm${a} | (v${a} > 0.0 ? ${bit} : 0);`
        );
        scalarStatements.push(`const v${id} = v${a} > 0.0 ? Math.log(v${a}) : NaN;`);
        break;
      }

      case 'Log10': {
        const a = childIds[0];
        const bit = nextBit();
        const invLn10 = 1.0 / Math.LN10;
        statements.push(
          `const v${id} = v${a} > 0.0 ? Math.log10(v${a}) : NaN; ` +
            `const fp_${id} = v${a} > 0.0 ? ${invLn10} / v${a} : NaN; ` +
            `const fpp_${id} = v${a} > 0.0 ? -${invLn10} / (v${a} * v${a}) : NaN; ` +
            `const d1_${id} = fp_${id} * d1_${a}, d2_${id} = fp_${id} * d2_${a} + fpp_${id} * d1_${a} * d1_${a}; ` +
            `const bm${id} = bm${a}, dm${id} = dm${a} | (v${a} > 0.0 ? ${bit} : 0);`
        );
        scalarStatements.push(`const v${id} = v${a} > 0.0 ? Math.log10(v${a}) : NaN;`);
        break;
      }

      case 'Log2': {
        const a = childIds[0];
        const bit = nextBit();
        const invLn2 = 1.0 / Math.LN2;
        statements.push(
          `const v${id} = v${a} > 0.0 ? Math.log2(v${a}) : NaN; ` +
            `const fp_${id} = v${a} > 0.0 ? ${invLn2} / v${a} : NaN; ` +
            `const fpp_${id} = v${a} > 0.0 ? -${invLn2} / (v${a} * v${a}) : NaN; ` +
            `const d1_${id} = fp_${id} * d1_${a}, d2_${id} = fp_${id} * d2_${a} + fpp_${id} * d1_${a} * d1_${a}; ` +
            `const bm${id} = bm${a}, dm${id} = dm${a} | (v${a} > 0.0 ? ${bit} : 0);`
        );
        scalarStatements.push(`const v${id} = v${a} > 0.0 ? Math.log2(v${a}) : NaN;`);
        break;
      }

      case 'Sqrt': {
        const a = childIds[0];
        const bit = nextBit();
        statements.push(
          `const v${id} = v${a} >= 0.0 ? Math.sqrt(v${a}) : NaN; ` +
            `const fp_${id} = v${id} > 1e-15 ? 0.5 / v${id} : 0.0; ` +
            `const fpp_${id} = v${id} > 1e-15 ? -0.25 / (v${a} * v${id}) : 0.0; ` +
            `const d1_${id} = fp_${id} * d1_${a}, d2_${id} = fp_${id} * d2_${a} + fpp_${id} * d1_${a} * d1_${a}; ` +
            `const bm${id} = bm${a} | (v${a} >= 0.0 ? ${bit} : 0), dm${id} = dm${a};`
        );
        scalarStatements.push(`const v${id} = v${a} >= 0.0 ? Math.sqrt(v${a}) : NaN;`);
        break;
      }

      case 'Cbrt': {
        const a = childIds[0];
        statements.push(
          `const v${id} = Math.cbrt(v${a}); ` +
            `const fp_${id} = Math.abs(v${id}) > 1e-12 ? 1.0 / (3.0 * v${id} * v${id}) : NaN; ` +
            `const fpp_${id} = Math.abs(v${id}) > 1e-12 ? -2.0 / (9.0 * v${a} * v${id} * v${id}) : NaN; ` +
            `const d1_${id} = fp_${id} * d1_${a}, d2_${id} = fp_${id} * d2_${a} + fpp_${id} * d1_${a} * d1_${a}; ` +
            `const bm${id} = bm${a}, dm${id} = dm${a};`
        );
        scalarStatements.push(`const v${id} = Math.cbrt(v${a});`);
        break;
      }

      case 'NthRoot': {
        const [a, b] = childIds;
        const bit = nextBit();
        statements.push(
          `let v${id} = NaN, d1_${id} = NaN, d2_${id} = NaN, bm${id} = bm${a} | bm${b}, dm${id} = dm${a} | dm${b}; ` +
            `if (v${b} !== 0.0 && Number.isFinite(v${b}) && Number.isFinite(v${a})) { ` +
            `  const rn_${id} = Math.round(v${b}); ` +
            `  const isOddInt_${id} = Math.abs(v${b} - rn_${id}) < 1e-9 && (Math.abs(rn_${id}) % 2 === 1); ` +
            `  if (v${a} >= 0.0) { v${id} = Math.pow(v${a}, 1.0 / v${b}); } ` +
            `  else if (isOddInt_${id}) { v${id} = -Math.pow(-v${a}, 1.0 / rn_${id}); } ` +
            `  bm${id} |= (v${a} >= 0.0 ? ${bit} : 0); ` +
            `  if (d1_${b} === 0.0 && d2_${b} === 0.0) { ` +
            `    if (Number.isFinite(v${id}) && Math.abs(v${a}) > 1e-15) { ` +
            `      const invN_${id} = 1.0 / v${b}; ` +
            `      const p1_${id} = invN_${id} * v${id} / v${a}; ` +
            `      const p2_${id} = invN_${id} * (invN_${id} - 1.0) * v${id} / (v${a} * v${a}); ` +
            `      d1_${id} = p1_${id} * d1_${a}; ` +
            `      d2_${id} = p1_${id} * d2_${a} + p2_${id} * d1_${a} * d1_${a}; ` +
            `    } else if (Number.isFinite(v${id})) { d1_${id} = 0.0; d2_${id} = 0.0; } ` +
            `  } else if (Number.isFinite(v${id}) && v${a} > 0.0) { ` +
            `    const invN_${id} = 1.0 / v${b}; ` +
            `    const invN1_${id} = -d1_${b} / (v${b} * v${b}); ` +
            `    const invN2_${id} = (-d2_${b} * v${b} + 2.0 * d1_${b} * d1_${b}) / (v${b} * v${b} * v${b}); ` +
            `    const lna_${id} = Math.log(v${a}); ` +
            `    const u1_${id} = invN1_${id} * lna_${id} + (invN_${id} / v${a}) * d1_${a}; ` +
            `    d1_${id} = v${id} * u1_${id}; ` +
            `    d2_${id} = v${id} * (u1_${id} * u1_${id} + invN2_${id} * lna_${id} + 2.0 * invN1_${id} * d1_${a} / v${a} + invN_${id} * (d2_${a} * v${a} - d1_${a} * d1_${a}) / (v${a} * v${a})); ` +
            `  } ` +
            `}`
        );
        scalarStatements.push(
          `let v${id} = NaN; ` +
            `if (v${b} !== 0.0 && Number.isFinite(v${b}) && Number.isFinite(v${a})) { ` +
            `  const rn_${id} = Math.round(v${b}); ` +
            `  if (v${a} >= 0.0) { v${id} = Math.pow(v${a}, 1.0 / v${b}); } ` +
            `  else if (Math.abs(v${b} - rn_${id}) < 1e-9 && (Math.abs(rn_${id}) % 2 === 1)) { v${id} = -Math.pow(-v${a}, 1.0 / rn_${id}); } ` +
            `}`
        );
        break;
      }

      case 'Tanh': {
        const a = childIds[0];
        statements.push(
          `const v${id} = Math.tanh(v${a}), sech2_${id} = 1.0 - v${id} * v${id}; ` +
            `const d1_${id} = sech2_${id} * d1_${a}, d2_${id} = sech2_${id} * d2_${a} - 2.0 * v${id} * sech2_${id} * d1_${a} * d1_${a}, bm${id} = bm${a}, dm${id} = dm${a};`
        );
        scalarStatements.push(`const v${id} = Math.tanh(v${a});`);
        break;
      }

      case 'Sigmoid':
      case 'SafeSigmoid': {
        const a = childIds[0];
        statements.push(
          `const v${id} = rt.safeSigmoid(v${a}), fp_${id} = rt.safeSigmoidDeriv1(v${a}), fpp_${id} = rt.safeSigmoidDeriv2(v${a}); ` +
            `const d1_${id} = fp_${id} * d1_${a}, d2_${id} = fp_${id} * d2_${a} + fpp_${id} * d1_${a} * d1_${a}, bm${id} = bm${a}, dm${id} = dm${a};`
        );
        scalarStatements.push(`const v${id} = rt.safeSigmoid(v${a});`);
        break;
      }

      case 'Softplus':
      case 'SafeSoftplus': {
        const a = childIds[0];
        statements.push(
          `const v${id} = rt.safeSoftplus(v${a}), fp_${id} = rt.safeSigmoid(v${a}), fpp_${id} = rt.safeSigmoidDeriv1(v${a}); ` +
            `const d1_${id} = fp_${id} * d1_${a}, d2_${id} = fp_${id} * d2_${a} + fpp_${id} * d1_${a} * d1_${a}, bm${id} = bm${a}, dm${id} = dm${a};`
        );
        scalarStatements.push(`const v${id} = rt.safeSoftplus(v${a});`);
        break;
      }

      case 'ReLU': {
        const a = childIds[0];
        const bit = nextBit();
        statements.push(
          `const v${id} = v${a} > 0.0 ? v${a} : 0.0; ` +
            `const fp_${id} = v${a} > 0.0 ? 1.0 : (v${a} < 0.0 ? 0.0 : h0); ` +
            `const fpp_${id} = rt.diracMollifier(v${a}, diracTau); ` +
            `const d1_${id} = fp_${id} * d1_${a}, d2_${id} = fp_${id} * d2_${a} + fpp_${id} * d1_${a} * d1_${a}; ` +
            `const bm${id} = bm${a} | (v${a} >= 0.0 ? ${bit} : 0), dm${id} = dm${a};`
        );
        scalarStatements.push(`const v${id} = v${a} > 0.0 ? v${a} : 0.0;`);
        break;
      }

      case 'LeakyReLU': {
        const a = childIds[0];
        const alphaId = childIds[1];
        const bit = nextBit();
        const alphaExpr = alphaId !== undefined ? `v${alphaId}` : '(params["alpha"] ?? 0.1)';
        statements.push(
          `const al_${id} = ${alphaExpr}; ` +
            `const v${id} = v${a} >= 0.0 ? v${a} : al_${id} * v${a}; ` +
            `const fp_${id} = v${a} > 0.0 ? 1.0 : (v${a} < 0.0 ? al_${id} : al_${id} + (1.0 - al_${id}) * h0); ` +
            `const fpp_${id} = (1.0 - al_${id}) * rt.diracMollifier(v${a}, diracTau); ` +
            `const d1_${id} = fp_${id} * d1_${a}, d2_${id} = fp_${id} * d2_${a} + fpp_${id} * d1_${a} * d1_${a}; ` +
            `const bm${id} = bm${a} | (v${a} >= 0.0 ? ${bit} : 0), dm${id} = dm${a};`
        );
        scalarStatements.push(`const v${id} = v${a} >= 0.0 ? v${a} : (${alphaExpr}) * v${a};`);
        break;
      }

      case 'ELU': {
        const a = childIds[0];
        const alphaId = childIds[1];
        const bit = nextBit();
        const alphaExpr = alphaId !== undefined ? `v${alphaId}` : '(params["alpha"] ?? 1.0)';
        statements.push(
          `const al_${id} = ${alphaExpr}; ` +
            `const v${id} = rt.elu(v${a}, al_${id}); ` +
            `const fp_${id} = v${a} >= 0.0 ? 1.0 : al_${id} * Math.exp(v${a}); ` +
            `const fpp_${id} = v${a} >= 0.0 ? 0.0 : al_${id} * Math.exp(v${a}); ` +
            `const d1_${id} = fp_${id} * d1_${a}, d2_${id} = fp_${id} * d2_${a} + fpp_${id} * d1_${a} * d1_${a}; ` +
            `const bm${id} = bm${a} | (v${a} >= 0.0 ? ${bit} : 0), dm${id} = dm${a};`
        );
        scalarStatements.push(`const v${id} = rt.elu(v${a}, ${alphaExpr});`);
        break;
      }

      case 'Swish': {
        const a = childIds[0];
        const betaId = childIds[1];
        const betaExpr = betaId !== undefined ? `v${betaId}` : '(params["beta"] ?? 1.0)';
        statements.push(
          `const bt_${id} = ${betaExpr}, z_${id} = bt_${id} * v${a}; ` +
            `const s_${id} = rt.safeSigmoid(z_${id}), sp_${id} = rt.safeSigmoidDeriv1(z_${id}), spp_${id} = rt.safeSigmoidDeriv2(z_${id}); ` +
            `const v${id} = v${a} * s_${id}; ` +
            `const fp_${id} = s_${id} + z_${id} * sp_${id}; ` +
            `const fpp_${id} = bt_${id} * (2.0 * sp_${id} + z_${id} * spp_${id}); ` +
            `const d1_${id} = fp_${id} * d1_${a}, d2_${id} = fp_${id} * d2_${a} + fpp_${id} * d1_${a} * d1_${a}, bm${id} = bm${a}, dm${id} = dm${a};`
        );
        scalarStatements.push(`const v${id} = rt.swish(v${a}, ${betaExpr});`);
        break;
      }

      case 'GELU': {
        const a = childIds[0];
        statements.push(
          `const v${id} = rt.gelu(v${a}), fp_${id} = rt.geluDeriv1(v${a}), fpp_${id} = rt.geluDeriv2(v${a}); ` +
            `const d1_${id} = fp_${id} * d1_${a}, d2_${id} = fp_${id} * d2_${a} + fpp_${id} * d1_${a} * d1_${a}, bm${id} = bm${a}, dm${id} = dm${a};`
        );
        scalarStatements.push(`const v${id} = rt.gelu(v${a});`);
        break;
      }

      case 'Abs': {
        const a = childIds[0];
        const bit = nextBit();
        statements.push(
          `const v${id} = Math.abs(v${a}); ` +
            `const fp_${id} = v${a} > 0.0 ? 1.0 : (v${a} < 0.0 ? -1.0 : 0.0); ` +
            `const fpp_${id} = 2.0 * rt.diracMollifier(v${a}, diracTau); ` +
            `const d1_${id} = fp_${id} * d1_${a}, d2_${id} = fp_${id} * d2_${a} + fpp_${id} * d1_${a} * d1_${a}; ` +
            `const bm${id} = bm${a} | (v${a} >= 0.0 ? ${bit} : 0), dm${id} = dm${a};`
        );
        scalarStatements.push(`const v${id} = Math.abs(v${a});`);
        break;
      }

      case 'Heaviside': {
        const a = childIds[0];
        const bit = nextBit();
        statements.push(
          `const v${id} = v${a} > 0.0 ? 1.0 : (v${a} < 0.0 ? 0.0 : h0); ` +
            `const fp_${id} = rt.diracMollifier(v${a}, diracTau); ` +
            `const d1_${id} = fp_${id} * d1_${a}, d2_${id} = 0.0; ` +
            `const bm${id} = bm${a}, dm${id} = dm${a} | (v${a} >= 0.0 ? ${bit} : 0);`
        );
        scalarStatements.push(`const v${id} = v${a} > 0.0 ? 1.0 : (v${a} < 0.0 ? 0.0 : 0.0);`);
        break;
      }

      case 'Sign': {
        const a = childIds[0];
        const bit = nextBit();
        statements.push(
          `const v${id} = v${a} > 0.0 ? 1.0 : (v${a} < 0.0 ? -1.0 : 0.0); ` +
            `const fp_${id} = 2.0 * rt.diracMollifier(v${a}, diracTau); ` +
            `const d1_${id} = fp_${id} * d1_${a}, d2_${id} = 0.0; ` +
            `const bm${id} = bm${a}, dm${id} = dm${a} | (v${a} >= 0.0 ? ${bit} : 0);`
        );
        scalarStatements.push(`const v${id} = v${a} > 0.0 ? 1.0 : (v${a} < 0.0 ? -1.0 : 0.0);`);
        break;
      }

      case 'DiracDelta': {
        const a = childIds[0];
        statements.push(
          `const v${id} = rt.diracMollifier(v${a}, diracTau); ` +
            `const s_${id} = rt.safeSigmoid(v${a} / diracTau); ` +
            `const fp_${id} = (s_${id} * (1.0 - s_${id}) * (1.0 - 2.0 * s_${id})) / (diracTau * diracTau); ` +
            `const d1_${id} = fp_${id} * d1_${a}, d2_${id} = 0.0, bm${id} = bm${a}, dm${id} = dm${a};`
        );
        scalarStatements.push(`const v${id} = rt.diracMollifier(v${a}, 0.04);`);
        break;
      }

      case 'Huber': {
        const a = childIds[0];
        const dId = childIds[1];
        const dExpr = dId !== undefined ? `Math.max(Math.abs(v${dId}), 1e-6)` : 'Math.max(Math.abs(params["delta"] ?? 1.0), 1e-6)';
        const bit = nextBit();
        const bit2 = nextBit();
        statements.push(
          `const dl_${id} = ${dExpr}, v${id} = rt.huber(v${a}, dl_${id}); ` +
            `const inQuad_${id} = Math.abs(v${a}) <= dl_${id}; ` +
            `const fp_${id} = inQuad_${id} ? v${a} : (v${a} > 0.0 ? dl_${id} : -dl_${id}); ` +
            `const fpp_${id} = inQuad_${id} ? 1.0 : 0.0; ` +
            `const d1_${id} = fp_${id} * d1_${a}, d2_${id} = fp_${id} * d2_${a} + fpp_${id} * d1_${a} * d1_${a}; ` +
            `const bm${id} = bm${a} | (v${a} >= -dl_${id} ? ${bit} : 0) | (v${a} >= dl_${id} ? ${bit2} : 0), dm${id} = dm${a};`
        );
        scalarStatements.push(`const v${id} = rt.huber(v${a}, ${dExpr});`);
        break;
      }

      case 'Hinge': {
        const a = childIds[0];
        const yId = childIds[1];
        const bit = nextBit();
        const yExpr = yId !== undefined ? `v${yId}` : '(params["y"] ?? 1.0)';
        statements.push(
          `const yy_${id} = ${yExpr}, m_${id} = 1.0 - yy_${id} * v${a}; ` +
            `const v${id} = m_${id} > 0.0 ? m_${id} : 0.0; ` +
            `const fp_${id} = m_${id} > 0.0 ? -yy_${id} : (m_${id} < 0.0 ? 0.0 : -yy_${id} * h0); ` +
            `const d1_${id} = fp_${id} * d1_${a}, d2_${id} = fp_${id} * d2_${a}; ` +
            `const bm${id} = bm${a} | (m_${id} >= 0.0 ? ${bit} : 0), dm${id} = dm${a};`
        );
        scalarStatements.push(`const v${id} = Math.max(0.0, 1.0 - (${yExpr}) * v${a});`);
        break;
      }

      case 'BCEWithLogits': {
        const [yId, zId] = childIds;
        statements.push(
          `const v${id} = rt.bceWithLogits(v${yId}, v${zId}); ` +
            `const fp_${id} = rt.bceWithLogitsDerivZ(v${yId}, v${zId}); ` +
            `const fpp_${id} = rt.safeSigmoidDeriv1(v${zId}); ` +
            `const d1_${id} = fp_${id} * d1_${zId} - v${zId} * d1_${yId}; ` +
            `const d2_${id} = fp_${id} * d2_${zId} + fpp_${id} * d1_${zId} * d1_${zId}; ` +
            `const bm${id} = bm${yId} | bm${zId}, dm${id} = dm${yId} | dm${zId};`
        );
        scalarStatements.push(`const v${id} = rt.bceWithLogits(v${yId}, v${zId});`);
        break;
      }

      case 'SafeSoftmax': {
        const zi = childIds[0];
        if (childIds.length === 2) {
          const z1 = childIds[1];
          statements.push(
            `const v${id} = rt.safeSoftmax(v${zi}, v${z1}); ` +
              `const fp_${id} = v${id} * (1.0 - v${id}); ` +
              `const fpp_${id} = fp_${id} * (1.0 - 2.0 * v${id}); ` +
              `const d1_${id} = fp_${id} * (d1_${zi} - d1_${z1}), d2_${id} = fp_${id} * (d2_${zi} - d2_${z1}) + fpp_${id} * (d1_${zi} - d1_${z1}) * (d1_${zi} - d1_${z1}); ` +
              `const bm${id} = bm${zi} | bm${z1}, dm${id} = dm${zi} | dm${z1};`
          );
          scalarStatements.push(`const v${id} = rt.safeSoftmax(v${zi}, v${z1});`);
        } else if (childIds.length === 3) {
          const z1 = childIds[1];
          const z2 = childIds[2];
          statements.push(
            `const v${id} = rt.safeSoftmax(v${zi}, v${z1}, v${z2}); ` +
              `const fp_${id} = v${id} * (1.0 - v${id}); ` +
              `const fpp_${id} = fp_${id} * (1.0 - 2.0 * v${id}); ` +
              `const d1_${id} = fp_${id} * d1_${zi}, d2_${id} = fp_${id} * d2_${zi} + fpp_${id} * d1_${zi} * d1_${zi}; ` +
              `const bm${id} = bm${zi}, dm${id} = dm${zi};`
          );
          scalarStatements.push(`const v${id} = rt.safeSoftmax(v${zi}, v${z1}, v${z2});`);
        } else {
          const z1 = childIds[1] ?? zi;
          const z2 = childIds[2] ?? zi;
          const z3 = childIds[3] ?? zi;
          const tauId = childIds[4];
          const tauExpr = tauId !== undefined ? `v${tauId}` : '(params["tau"] ?? 0.5)';
          statements.push(
            `const t_${id} = Math.max(Math.abs(${tauExpr}), 1e-9); ` +
              `const v${id} = rt.safeSoftmax(v${zi}, v${z1}, v${z2}, v${z3}, t_${id}); ` +
              `const fp_${id} = (v${id} * (1.0 - v${id})) / t_${id}; ` +
              `const fpp_${id} = (fp_${id} * (1.0 - 2.0 * v${id})) / t_${id}; ` +
              `const d1_${id} = fp_${id} * d1_${zi}, d2_${id} = fp_${id} * d2_${zi} + fpp_${id} * d1_${zi} * d1_${zi}; ` +
              `const bm${id} = bm${zi}, dm${id} = dm${zi};`
          );
          scalarStatements.push(
            `const v${id} = rt.safeSoftmax(v${zi}, v${z1}, v${z2}, v${z3}, ${tauExpr});`
          );
        }
        break;
      }

      case 'SafeXLogY': {
        const [xId, yId] = childIds;
        statements.push(
          `const v${id} = rt.safeXLogY(v${xId}, v${yId}); ` +
            `const sy_${id} = Math.max(v${yId}, 1e-15); ` +
            `const d1_${id} = (v${xId} === 0.0 && d1_${xId} === 0.0) ? 0.0 : (d1_${xId} * Math.log(sy_${id}) + (v${xId} / sy_${id}) * d1_${yId}); ` +
            `const d2_${id} = 0.0, bm${id} = bm${xId} | bm${yId}, dm${id} = dm${xId} | dm${yId};`
        );
        scalarStatements.push(`const v${id} = rt.safeXLogY(v${xId}, v${yId});`);
        break;
      }

      case 'BetaPdf': {
        const [thId, aId, bId] = childIds;
        statements.push(
          `const v${id} = rt.betaPdf(v${thId}, v${aId}, v${bId}); ` +
            `const th_${id} = Math.min(Math.max(v${thId}, 1e-6), 1.0 - 1e-6); ` +
            `const lp1_${id} = (v${aId} - 1.0) / th_${id} - (v${bId} - 1.0) / (1.0 - th_${id}); ` +
            `const lp2_${id} = -(v${aId} - 1.0) / (th_${id} * th_${id}) - (v${bId} - 1.0) / ((1.0 - th_${id}) * (1.0 - th_${id})); ` +
            `const d1_${id} = v${id} * lp1_${id} * d1_${thId}; ` +
            `const d2_${id} = v${id} * (lp1_${id} * d2_${thId} + (lp1_${id} * lp1_${id} + lp2_${id}) * d1_${thId} * d1_${thId}); ` +
            `const bm${id} = bm${thId}, dm${id} = dm${thId};`
        );
        scalarStatements.push(`const v${id} = rt.betaPdf(v${thId}, v${aId}, v${bId});`);
        break;
      }

      case 'Max': {
        const [a, b] = childIds;
        const bit = nextBit();
        statements.push(
          `const aGtB_${id} = v${a} >= v${b}; ` +
            `const v${id} = aGtB_${id} ? v${a} : v${b}; ` +
            `const d1_${id} = v${a} > v${b} ? d1_${a} : (v${a} < v${b} ? d1_${b} : h0 * d1_${a} + (1.0 - h0) * d1_${b}); ` +
            `const d2_${id} = (aGtB_${id} ? d2_${a} : d2_${b}) + Math.abs(d1_${a} - d1_${b}) * rt.diracMollifier(v${a} - v${b}, diracTau); ` +
            `const bm${id} = bm${a} | bm${b} | (aGtB_${id} ? ${bit} : 0), dm${id} = dm${a} | dm${b};`
        );
        scalarStatements.push(`const v${id} = v${a} >= v${b} ? v${a} : v${b};`);
        break;
      }

      case 'Min': {
        const [a, b] = childIds;
        const bit = nextBit();
        statements.push(
          `const aLtB_${id} = v${a} <= v${b}; ` +
            `const v${id} = aLtB_${id} ? v${a} : v${b}; ` +
            `const d1_${id} = v${a} < v${b} ? d1_${a} : (v${a} > v${b} ? d1_${b} : h0 * d1_${a} + (1.0 - h0) * d1_${b}); ` +
            `const d2_${id} = (aLtB_${id} ? d2_${a} : d2_${b}) - Math.abs(d1_${a} - d1_${b}) * rt.diracMollifier(v${a} - v${b}, diracTau); ` +
            `const bm${id} = bm${a} | bm${b} | (aLtB_${id} ? ${bit} : 0), dm${id} = dm${a} | dm${b};`
        );
        scalarStatements.push(`const v${id} = v${a} <= v${b} ? v${a} : v${b};`);
        break;
      }

      case 'Erf': {
        const a = childIds[0];
        statements.push(
          `const v${id} = rt.erf(v${a}); ` +
            `const fp_${id} = (2.0 / Math.sqrt(Math.PI)) * Math.exp(-v${a} * v${a}); ` +
            `const fpp_${id} = -2.0 * v${a} * fp_${id}; ` +
            `const d1_${id} = fp_${id} * d1_${a}, d2_${id} = fp_${id} * d2_${a} + fpp_${id} * d1_${a} * d1_${a}, bm${id} = bm${a}, dm${id} = dm${a};`
        );
        scalarStatements.push(`const v${id} = rt.erf(v${a});`);
        break;
      }

      case 'Floor': {
        const a = childIds[0];
        const bit = nextBit();
        statements.push(
          `const v${id} = Math.floor(v${a}), d1_${id} = 0.0, d2_${id} = 0.0, bm${id} = bm${a}, dm${id} = dm${a} | ((Math.floor(v${a}) & 1) !== 0 ? ${bit} : 0);`
        );
        scalarStatements.push(`const v${id} = Math.floor(v${a});`);
        break;
      }

      case 'Ceil': {
        const a = childIds[0];
        const bit = nextBit();
        statements.push(
          `const v${id} = Math.ceil(v${a}), d1_${id} = 0.0, d2_${id} = 0.0, bm${id} = bm${a}, dm${id} = dm${a} | ((Math.ceil(v${a}) & 1) !== 0 ? ${bit} : 0);`
        );
        scalarStatements.push(`const v${id} = Math.ceil(v${a});`);
        break;
      }

      case 'Round': {
        const a = childIds[0];
        const bit = nextBit();
        statements.push(
          `const v${id} = Math.round(v${a}), d1_${id} = 0.0, d2_${id} = 0.0, bm${id} = bm${a}, dm${id} = dm${a} | ((Math.round(v${a}) & 1) !== 0 ? ${bit} : 0);`
        );
        scalarStatements.push(`const v${id} = Math.round(v${a});`);
        break;
      }

      case 'Lgamma': {
        const a = childIds[0];
        const bit = nextBit();
        statements.push(
          `const v${id} = rt.lgamma(v${a}); ` +
            `const fp_${id} = v${a} > 1e-4 ? (rt.lgamma(v${a} + 1e-5) - rt.lgamma(v${a} - 1e-5)) / 2e-5 : NaN; ` +
            `const fpp_${id} = v${a} > 1e-4 ? (rt.lgamma(v${a} + 1e-4) - 2.0 * v${id} + rt.lgamma(v${a} - 1e-4)) / 1e-8 : NaN; ` +
            `const d1_${id} = fp_${id} * d1_${a}, d2_${id} = fp_${id} * d2_${a} + fpp_${id} * d1_${a} * d1_${a}; ` +
            `const bm${id} = bm${a}, dm${id} = dm${a} | (v${a} > 0.0 ? ${bit} : 0);`
        );
        scalarStatements.push(`const v${id} = rt.lgamma(v${a});`);
        break;
      }

      case 'Gamma': {
        const a = childIds[0];
        const bit = nextBit();
        statements.push(
          `const v${id} = rt.gamma(v${a}); ` +
            `const psi_${id} = v${a} > 1e-4 ? (rt.lgamma(v${a} + 1e-5) - rt.lgamma(v${a} - 1e-5)) / 2e-5 : NaN; ` +
            `const fp_${id} = v${id} * psi_${id}; ` +
            `const d1_${id} = fp_${id} * d1_${a}, d2_${id} = fp_${id} * d2_${a}; ` +
            `const bm${id} = bm${a}, dm${id} = dm${a} | (v${a} > 0.0 ? ${bit} : 0);`
        );
        scalarStatements.push(`const v${id} = rt.gamma(v${a});`);
        break;
      }

      case 'BCE': {
        const [yId, pId] = childIds;
        statements.push(
          `const v${id} = rt.bce(v${yId}, v${pId}); ` +
            `const cp_${id} = Math.min(Math.max(v${pId}, 1e-9), 1.0 - 1e-9); ` +
            `const fp_${id} = -v${yId} / cp_${id} + (1.0 - v${yId}) / (1.0 - cp_${id}); ` +
            `const fpp_${id} = v${yId} / (cp_${id} * cp_${id}) + (1.0 - v${yId}) / ((1.0 - cp_${id}) * (1.0 - cp_${id})); ` +
            `const d1_${id} = fp_${id} * d1_${pId}; ` +
            `const d2_${id} = fp_${id} * d2_${pId} + fpp_${id} * d1_${pId} * d1_${pId}; ` +
            `const bm${id} = bm${yId} | bm${pId}, dm${id} = dm${yId} | dm${pId};`
        );
        scalarStatements.push(`const v${id} = rt.bce(v${yId}, v${pId});`);
        break;
      }

      case 'Digamma': {
        const a = childIds[0];
        const bit = nextBit();
        statements.push(
          `const v${id} = v${a} > 1e-4 ? (rt.lgamma(v${a} + 1e-5) - rt.lgamma(v${a} - 1e-5)) / 2e-5 : NaN; ` +
            `const fp_${id} = v${a} > 1e-4 ? (rt.lgamma(v${a} + 1e-4) - 2.0 * rt.lgamma(v${a}) + rt.lgamma(v${a} - 1e-4)) / 1e-8 : NaN; ` +
            `const d1_${id} = fp_${id} * d1_${a}, d2_${id} = fp_${id} * d2_${a}; ` +
            `const bm${id} = bm${a}, dm${id} = dm${a} | (v${a} > 0.0 ? ${bit} : 0);`
        );
        scalarStatements.push(
          `const v${id} = v${a} > 1e-4 ? (rt.lgamma(v${a} + 1e-5) - rt.lgamma(v${a} - 1e-5)) / 2e-5 : NaN;`
        );
        break;
      }

      case 'Trigamma': {
        const a = childIds[0];
        const bit = nextBit();
        statements.push(
          `const v${id} = v${a} > 1e-4 ? (rt.lgamma(v${a} + 1e-4) - 2.0 * rt.lgamma(v${a}) + rt.lgamma(v${a} - 1e-4)) / 1e-8 : NaN; ` +
            `const d1_${id} = 0.0, d2_${id} = 0.0; ` +
            `const bm${id} = bm${a}, dm${id} = dm${a} | (v${a} > 0.0 ? ${bit} : 0);`
        );
        scalarStatements.push(
          `const v${id} = v${a} > 1e-4 ? (rt.lgamma(v${a} + 1e-4) - 2.0 * rt.lgamma(v${a}) + rt.lgamma(v${a} - 1e-4)) / 1e-8 : NaN;`
        );
        break;
      }

      case 'GELUDeriv1': {
        const a = childIds[0];
        statements.push(
          `const v${id} = rt.geluDeriv1(v${a}), fp_${id} = rt.geluDeriv2(v${a}); ` +
            `const fpp_${id} = (rt.geluDeriv2(v${a} + 1e-5) - rt.geluDeriv2(v${a} - 1e-5)) / 2e-5; ` +
            `const d1_${id} = fp_${id} * d1_${a}, d2_${id} = fp_${id} * d2_${a} + fpp_${id} * d1_${a} * d1_${a}, bm${id} = bm${a}, dm${id} = dm${a};`
        );
        scalarStatements.push(`const v${id} = rt.geluDeriv1(v${a});`);
        break;
      }

      case 'GELUDeriv2': {
        const a = childIds[0];
        statements.push(
          `const v${id} = rt.geluDeriv2(v${a}); ` +
            `const fp_${id} = (rt.geluDeriv2(v${a} + 1e-5) - rt.geluDeriv2(v${a} - 1e-5)) / 2e-5; ` +
            `const d1_${id} = fp_${id} * d1_${a}, d2_${id} = fp_${id} * d2_${a}, bm${id} = bm${a}, dm${id} = dm${a};`
        );
        scalarStatements.push(`const v${id} = rt.geluDeriv2(v${a});`);
        break;
      }

      case 'Less':
      case 'LessEqual':
      case 'Greater':
      case 'GreaterEqual':
      case 'Equal':
      case 'NotEqual': {
        const [a, b] = childIds;
        const bit = nextBit();
        const cmpExpr =
          head === 'Less'
            ? `(v${a} < v${b})`
            : head === 'LessEqual'
              ? `(v${a} <= v${b})`
              : head === 'Greater'
                ? `(v${a} > v${b})`
                : head === 'GreaterEqual'
                  ? `(v${a} >= v${b})`
                  : head === 'Equal'
                    ? `(Math.abs(v${a} - v${b}) <= 1e-9)`
                    : `(Math.abs(v${a} - v${b}) > 1e-9)`;
        statements.push(
          `const v${id} = ${cmpExpr} ? 1.0 : 0.0, d1_${id} = 0.0, d2_${id} = 0.0, ` +
            `bm${id} = bm${a} | bm${b} | (v${id} > 0.5 ? ${bit} : 0), dm${id} = dm${a} | dm${b};`
        );
        scalarStatements.push(`const v${id} = ${cmpExpr} ? 1.0 : 0.0;`);
        break;
      }

      case 'And':
      case 'Or': {
        const bit = nextBit();
        const joinOp = head === 'And' ? ' && ' : ' || ';
        const boolExpr =
          childIds.length > 0
            ? childIds.map((c) => `(v${c} > 0.5)`).join(joinOp)
            : 'false';
        const bmOr = childIds.length > 0 ? childIds.map((c) => `bm${c}`).join(' | ') : '0';
        const dmOr = childIds.length > 0 ? childIds.map((c) => `dm${c}`).join(' | ') : '0';
        statements.push(
          `const v${id} = (${boolExpr}) ? 1.0 : 0.0, d1_${id} = 0.0, d2_${id} = 0.0, ` +
            `bm${id} = ${bmOr} | (v${id} > 0.5 ? ${bit} : 0), dm${id} = ${dmOr};`
        );
        scalarStatements.push(`const v${id} = (${boolExpr}) ? 1.0 : 0.0;`);
        break;
      }

      case 'Piecewise': {
        const numPairs = Math.floor(childIds.length / 2);
        const hasDefault = childIds.length % 2 === 1;
        const defaultId = hasDefault ? childIds[childIds.length - 1] : -1;
        const allCondBm =
          numPairs > 0
            ? Array.from({ length: numPairs }, (_, k) => `bm${childIds[2 * k]}`).join(' | ')
            : '0';

        let jetCode = `let v${id} = NaN, d1_${id} = NaN, d2_${id} = NaN, bm${id} = ${allCondBm}, dm${id} = 0; `;
        let scalarCode = `let v${id} = NaN; `;

        for (let k = 0; k < numPairs; k++) {
          const cId = childIds[2 * k];
          const valId = childIds[2 * k + 1];
          const brBit = nextBit();
          const prefix = k === 0 ? 'if' : 'else if';
          jetCode +=
            `${prefix} (v${cId} > 0.5) { ` +
            `v${id} = v${valId}; d1_${id} = d1_${valId}; d2_${id} = d2_${valId}; ` +
            `bm${id} = (${allCondBm}) | bm${valId} | ${brBit}; dm${id} = dm${cId} | dm${valId}; } `;
          scalarCode += `${prefix} (v${cId} > 0.5) { v${id} = v${valId}; } `;
        }

        if (hasDefault && defaultId >= 0) {
          const defBit = nextBit();
          const prefix = numPairs > 0 ? 'else' : '';
          jetCode +=
            `${prefix} { v${id} = v${defaultId}; d1_${id} = d1_${defaultId}; d2_${id} = d2_${defaultId}; ` +
            `bm${id} = (${allCondBm}) | bm${defaultId} | ${defBit}; dm${id} = dm${defaultId}; }`;
          scalarCode += `${prefix} { v${id} = v${defaultId}; }`;
        }

        statements.push(jetCode);
        scalarStatements.push(scalarCode);
        break;
      }

      default: {
        const a = childIds[0] ?? 0;
        const argList = childIds.map((cid) => `v${cid}`).join(', ');
        const fnNameLit = JSON.stringify(head);
        statements.push(
          `const v${id} = rt.evalPluginFn(${fnNameLit}, ${argList}); ` +
            `const fp_${id} = rt.evalPluginDeriv1(${fnNameLit}, v${a}); ` +
            `const fpp_${id} = rt.evalPluginDeriv2(${fnNameLit}, v${a}); ` +
            `const d1_${id} = fp_${id} * d1_${a}, d2_${id} = fp_${id} * d2_${a} + fpp_${id} * d1_${a} * d1_${a}, bm${id} = bm${a}, dm${id} = dm${a};`
        );
        scalarStatements.push(`const v${id} = rt.evalPluginFn(${fnNameLit}, ${argList});`);
        break;
      }
    }

    cseMap.set(key, id);
    return id;
  }

  const rootId = emitNode(ast);
  statements.push(
    `out[0] = v${rootId}; out[1] = d1_${rootId}; out[2] = d2_${rootId}; out[3] = bm${rootId}; out[4] = dm${rootId};`
  );
  scalarStatements.push(`return v${rootId};`);

  const rawJetFn = new Function(
    'rt',
    'x',
    'params',
    'h0',
    'diracTau',
    'out',
    `"use strict";\n${statements.join('\n')}`
  ) as (
    rt: typeof SafeMathRuntime,
    x: number,
    params: Record<string, number>,
    h0: number,
    diracTau: number,
    out: Float64Array
  ) => void;

  const rawScalarFn = new Function(
    'rt',
    'x',
    'params',
    `"use strict";\n${scalarStatements.join('\n')}`
  ) as (rt: typeof SafeMathRuntime, x: number, params: Record<string, number>) => number;

  const scratch = new Float64Array(5);

  return {
    evalInto(x, params, out, convention = 'zero', diracTau = 0.04) {
      const h0 = convention === 'symmetric' ? 0.5 : 0.0;
      rawJetFn(SafeMathRuntime, x, params, h0, diracTau, out);
    },
    evalJet2(x, params, convention = 'zero', diracTau = 0.04) {
      const h0 = convention === 'symmetric' ? 0.5 : 0.0;
      rawJetFn(SafeMathRuntime, x, params, h0, diracTau, scratch);
      return {
        v: scratch[0],
        d1: scratch[1],
        d2: scratch[2],
        branchMask: scratch[3],
        discMask: scratch[4],
      };
    },
    evalScalar(x, params) {
      return rawScalarFn(SafeMathRuntime, x, params);
    },
  };
}

export interface CompiledMultivarKernel {
  readonly vars: readonly string[];
  /** Evaluate scalar f(v0, params) */
  eval1: (v0: number, params: Record<string, number>) => number;
  /** Evaluate scalar f(v0, v1, params) */
  eval2: (v0: number, v1: number, params: Record<string, number>) => number;
  /** Evaluate scalar f(v0, v1, v2, params) */
  eval3: (v0: number, v1: number, v2: number, params: Record<string, number>) => number;
  /** Tight zero-allocation 2D grid evaluation into `out` (length = xs.length * ys.length, index = j * nx + i) */
  fillGrid2D: (
    xs: Float64Array,
    ys: Float64Array,
    params: Record<string, number>,
    out: Float64Array
  ) => void;
  /** Tight zero-allocation 3D grid evaluation into `out` (length = nx * ny * nz, index = (k * ny + j) * nx + i) */
  fillGrid3D: (
    xs: Float64Array,
    ys: Float64Array,
    zs: Float64Array,
    params: Record<string, number>,
    out: Float64Array
  ) => void;
}

/**
 * Compiles a stabilized multivariable MathJsonExpr AST into a fast unboxed scalar kernel
 * supporting 1, 2, or 3 independent variables (`t`, `x,y`, `u,v`, `x,y,z`) with CSE and
 * hoisted parameter lookups for flat typed-array 2D/3D grid sweeps.
 */
export function compileMultivarKernel(
  rawAst: MathJsonExpr,
  vars: readonly string[],
  stabilityOptions?: StabilityPassOptions
): CompiledMultivarKernel {
  validateAstComplexity(rawAst);
  const ast = applyStabilityPass(rawAst, stabilityOptions);
  validateAstComplexity(ast);
  const varIndexMap = new Map<string, number>();
  for (let i = 0; i < vars.length; i++) {
    varIndexMap.set(vars[i], i);
  }

  const paramIndexMap = new Map<string, number>();
  const paramNames: string[] = [];
  const getParamReg = (name: string): string => {
    let idx = paramIndexMap.get(name);
    if (idx === undefined) {
      idx = paramNames.length;
      paramIndexMap.set(name, idx);
      paramNames.push(name);
    }
    return `p${idx}`;
  };

  const cseMap = new Map<string, number>();
  const bodyStatements: string[] = [];
  let regCounter = 0;

  function emitScalarNode(node: MathJsonExpr): number {
    const key = JSON.stringify(node);
    const cached = cseMap.get(key);
    if (cached !== undefined) return cached;

    const id = regCounter++;

    if (typeof node === 'number') {
      const lit = Number.isFinite(node) ? String(node) : 'NaN';
      bodyStatements.push(`const v${id} = ${lit};`);
      cseMap.set(key, id);
      return id;
    }

    if (typeof node === 'string') {
      if (node === 'ExponentialE') {
        bodyStatements.push(`const v${id} = ${Math.E};`);
      } else if (node === 'Pi') {
        bodyStatements.push(`const v${id} = ${Math.PI};`);
      } else if (varIndexMap.has(node)) {
        const vi = varIndexMap.get(node)!;
        bodyStatements.push(`const v${id} = _v${vi};`);
      } else {
        bodyStatements.push(`const v${id} = ${getParamReg(node)};`);
      }
      cseMap.set(key, id);
      return id;
    }

    if (!Array.isArray(node)) {
      bodyStatements.push(`const v${id} = 0.0;`);
      return id;
    }

    const [head, ...args] = node;
    const c = args.map(emitScalarNode);

    switch (head) {
      case 'Negate':
        bodyStatements.push(`const v${id} = -v${c[0]};`);
        break;
      case 'Add':
        bodyStatements.push(`const v${id} = v${c[0]} + v${c[1]};`);
        break;
      case 'Subtract':
        bodyStatements.push(`const v${id} = v${c[0]} - v${c[1]};`);
        break;
      case 'Multiply':
        bodyStatements.push(`const v${id} = v${c[0]} * v${c[1]};`);
        break;
      case 'Divide':
        bodyStatements.push(`const v${id} = v${c[1]} === 0.0 ? NaN : v${c[0]} / v${c[1]};`);
        break;
      case 'Power':
        bodyStatements.push(`const v${id} = Math.pow(v${c[0]}, v${c[1]});`);
        break;
      case 'Sin':
        bodyStatements.push(`const v${id} = Math.sin(v${c[0]});`);
        break;
      case 'Cos':
        bodyStatements.push(`const v${id} = Math.cos(v${c[0]});`);
        break;
      case 'Tan':
        bodyStatements.push(`const v${id} = Math.tan(v${c[0]});`);
        break;
      case 'Cot':
        bodyStatements.push(
          `const v${id} = Math.sin(v${c[0]}) === 0.0 ? NaN : Math.cos(v${c[0]}) / Math.sin(v${c[0]});`
        );
        break;
      case 'Sec':
        bodyStatements.push(
          `const v${id} = Math.cos(v${c[0]}) === 0.0 ? NaN : 1.0 / Math.cos(v${c[0]});`
        );
        break;
      case 'Csc':
        bodyStatements.push(
          `const v${id} = Math.sin(v${c[0]}) === 0.0 ? NaN : 1.0 / Math.sin(v${c[0]});`
        );
        break;
      case 'Asin':
        bodyStatements.push(`const v${id} = Math.abs(v${c[0]}) <= 1.0 ? Math.asin(v${c[0]}) : NaN;`);
        break;
      case 'Acos':
        bodyStatements.push(`const v${id} = Math.abs(v${c[0]}) <= 1.0 ? Math.acos(v${c[0]}) : NaN;`);
        break;
      case 'Atan':
        bodyStatements.push(`const v${id} = Math.atan(v${c[0]});`);
        break;
      case 'Sinh':
        bodyStatements.push(`const v${id} = Math.sinh(v${c[0]});`);
        break;
      case 'Cosh':
        bodyStatements.push(`const v${id} = Math.cosh(v${c[0]});`);
        break;
      case 'Sinc':
        bodyStatements.push(`const v${id} = rt.sinc(v${c[0]});`);
        break;
      case 'Exp':
        bodyStatements.push(`const v${id} = Math.exp(v${c[0]});`);
        break;
      case 'Ln':
        bodyStatements.push(`const v${id} = v${c[0]} > 0.0 ? Math.log(v${c[0]}) : NaN;`);
        break;
      case 'Log10':
        bodyStatements.push(`const v${id} = v${c[0]} > 0.0 ? Math.log10(v${c[0]}) : NaN;`);
        break;
      case 'Log2':
        bodyStatements.push(`const v${id} = v${c[0]} > 0.0 ? Math.log2(v${c[0]}) : NaN;`);
        break;
      case 'Sqrt':
        bodyStatements.push(`const v${id} = v${c[0]} >= 0.0 ? Math.sqrt(v${c[0]}) : NaN;`);
        break;
      case 'Cbrt':
        bodyStatements.push(`const v${id} = Math.cbrt(v${c[0]});`);
        break;
      case 'NthRoot':
        bodyStatements.push(
          `let v${id} = NaN; ` +
            `if (v${c[1]} !== 0.0 && Number.isFinite(v${c[1]}) && Number.isFinite(v${c[0]})) { ` +
            `  const rn_${id} = Math.round(v${c[1]}); ` +
            `  if (v${c[0]} >= 0.0) { v${id} = Math.pow(v${c[0]}, 1.0 / v${c[1]}); } ` +
            `  else if (Math.abs(v${c[1]} - rn_${id}) < 1e-9 && (Math.abs(rn_${id}) % 2 === 1)) { v${id} = -Math.pow(-v${c[0]}, 1.0 / rn_${id}); } ` +
            `}`
        );
        break;
      case 'Tanh':
        bodyStatements.push(`const v${id} = Math.tanh(v${c[0]});`);
        break;
      case 'Sigmoid':
      case 'SafeSigmoid':
        bodyStatements.push(`const v${id} = rt.safeSigmoid(v${c[0]});`);
        break;
      case 'Softplus':
      case 'SafeSoftplus':
        bodyStatements.push(`const v${id} = rt.safeSoftplus(v${c[0]});`);
        break;
      case 'ReLU':
        bodyStatements.push(`const v${id} = v${c[0]} > 0.0 ? v${c[0]} : 0.0;`);
        break;
      case 'LeakyReLU': {
        const alphaExpr = c[1] !== undefined ? `v${c[1]}` : `${getParamReg('alpha')}`;
        bodyStatements.push(`const v${id} = v${c[0]} >= 0.0 ? v${c[0]} : (${alphaExpr}) * v${c[0]};`);
        break;
      }
      case 'ELU': {
        const alphaExpr = c[1] !== undefined ? `v${c[1]}` : `${getParamReg('alpha')}`;
        bodyStatements.push(`const v${id} = rt.elu(v${c[0]}, ${alphaExpr});`);
        break;
      }
      case 'Swish': {
        const betaExpr = c[1] !== undefined ? `v${c[1]}` : `${getParamReg('beta')}`;
        bodyStatements.push(`const v${id} = rt.swish(v${c[0]}, ${betaExpr});`);
        break;
      }
      case 'GELU':
        bodyStatements.push(`const v${id} = rt.gelu(v${c[0]});`);
        break;
      case 'GELUDeriv1':
        bodyStatements.push(`const v${id} = rt.geluDeriv1(v${c[0]});`);
        break;
      case 'GELUDeriv2':
        bodyStatements.push(`const v${id} = rt.geluDeriv2(v${c[0]});`);
        break;
      case 'Abs':
        bodyStatements.push(`const v${id} = Math.abs(v${c[0]});`);
        break;
      case 'Heaviside':
        bodyStatements.push(`const v${id} = v${c[0]} > 0.0 ? 1.0 : 0.0;`);
        break;
      case 'Sign':
        bodyStatements.push(`const v${id} = v${c[0]} > 0.0 ? 1.0 : (v${c[0]} < 0.0 ? -1.0 : 0.0);`);
        break;
      case 'DiracDelta':
        bodyStatements.push(`const v${id} = rt.diracMollifier(v${c[0]}, 0.04);`);
        break;
      case 'Huber': {
        const dExpr =
          c[1] !== undefined
            ? `Math.max(Math.abs(v${c[1]}), 1e-6)`
            : `Math.max(Math.abs(${getParamReg('delta')}), 1e-6)`;
        bodyStatements.push(`const v${id} = rt.huber(v${c[0]}, ${dExpr});`);
        break;
      }
      case 'Hinge': {
        const yExpr = c[1] !== undefined ? `v${c[1]}` : `${getParamReg('y')}`;
        bodyStatements.push(`const v${id} = Math.max(0.0, 1.0 - (${yExpr}) * v${c[0]});`);
        break;
      }
      case 'BCEWithLogits':
        bodyStatements.push(`const v${id} = rt.bceWithLogits(v${c[0]}, v${c[1]});`);
        break;
      case 'BCE':
        bodyStatements.push(`const v${id} = rt.bce(v${c[0]}, v${c[1]});`);
        break;
      case 'SafeSoftmax': {
        const argList = c.map((cid) => `v${cid}`).join(', ');
        bodyStatements.push(`const v${id} = rt.safeSoftmax(${argList});`);
        break;
      }
      case 'SafeXLogY':
        bodyStatements.push(`const v${id} = rt.safeXLogY(v${c[0]}, v${c[1]});`);
        break;
      case 'BetaPdf':
        bodyStatements.push(`const v${id} = rt.betaPdf(v${c[0]}, v${c[1]}, v${c[2]});`);
        break;
      case 'Max':
        bodyStatements.push(`const v${id} = v${c[0]} >= v${c[1]} ? v${c[0]} : v${c[1]};`);
        break;
      case 'Min':
        bodyStatements.push(`const v${id} = v${c[0]} <= v${c[1]} ? v${c[0]} : v${c[1]};`);
        break;
      case 'Erf':
        bodyStatements.push(`const v${id} = rt.erf(v${c[0]});`);
        break;
      case 'Floor':
        bodyStatements.push(`const v${id} = Math.floor(v${c[0]});`);
        break;
      case 'Ceil':
        bodyStatements.push(`const v${id} = Math.ceil(v${c[0]});`);
        break;
      case 'Round':
        bodyStatements.push(`const v${id} = Math.round(v${c[0]});`);
        break;
      case 'Lgamma':
        bodyStatements.push(`const v${id} = rt.lgamma(v${c[0]});`);
        break;
      case 'Gamma':
        bodyStatements.push(`const v${id} = rt.gamma(v${c[0]});`);
        break;
      case 'Digamma':
        bodyStatements.push(
          `const v${id} = v${c[0]} > 1e-4 ? (rt.lgamma(v${c[0]} + 1e-5) - rt.lgamma(v${c[0]} - 1e-5)) / 2e-5 : NaN;`
        );
        break;
      case 'Trigamma':
        bodyStatements.push(
          `const v${id} = v${c[0]} > 1e-4 ? (rt.lgamma(v${c[0]} + 1e-4) - 2.0 * rt.lgamma(v${c[0]}) + rt.lgamma(v${c[0]} - 1e-4)) / 1e-8 : NaN;`
        );
        break;
      case 'Less':
        bodyStatements.push(`const v${id} = (v${c[0]} < v${c[1]}) ? 1.0 : 0.0;`);
        break;
      case 'LessEqual':
        bodyStatements.push(`const v${id} = (v${c[0]} <= v${c[1]}) ? 1.0 : 0.0;`);
        break;
      case 'Greater':
        bodyStatements.push(`const v${id} = (v${c[0]} > v${c[1]}) ? 1.0 : 0.0;`);
        break;
      case 'GreaterEqual':
        bodyStatements.push(`const v${id} = (v${c[0]} >= v${c[1]}) ? 1.0 : 0.0;`);
        break;
      case 'Equal':
        bodyStatements.push(`const v${id} = (Math.abs(v${c[0]} - v${c[1]}) <= 1e-9) ? 1.0 : 0.0;`);
        break;
      case 'NotEqual':
        bodyStatements.push(`const v${id} = (Math.abs(v${c[0]} - v${c[1]}) > 1e-9) ? 1.0 : 0.0;`);
        break;
      case 'And':
      case 'Or': {
        const joinOp = head === 'And' ? ' && ' : ' || ';
        const boolExpr =
          c.length > 0 ? c.map((cid) => `(v${cid} > 0.5)`).join(joinOp) : 'false';
        bodyStatements.push(`const v${id} = (${boolExpr}) ? 1.0 : 0.0;`);
        break;
      }
      case 'Piecewise': {
        const numPairs = Math.floor(c.length / 2);
        const hasDefault = c.length % 2 === 1;
        let code = `let v${id} = NaN; `;
        for (let k = 0; k < numPairs; k++) {
          const prefix = k === 0 ? 'if' : 'else if';
          code += `${prefix} (v${c[2 * k]} > 0.5) { v${id} = v${c[2 * k + 1]}; } `;
        }
        if (hasDefault) {
          const prefix = numPairs > 0 ? 'else' : '';
          code += `${prefix} { v${id} = v${c[c.length - 1]}; }`;
        }
        bodyStatements.push(code);
        break;
      }
      default: {
        const argList = c.map((cid) => `v${cid}`).join(', ');
        bodyStatements.push(`const v${id} = rt.evalPluginFn(${JSON.stringify(head)}, ${argList});`);
        break;
      }
    }

    cseMap.set(key, id);
    return id;
  }

  const rootId = emitScalarNode(ast);
  const paramPrologue = paramNames
    .map((name, idx) => {
      const defVal = name === 'alpha' ? '0.1' : name === 'b' || name === 'c' ? '0.0' : '1.0';
      return `const p${idx} = (params[${JSON.stringify(name)}] ?? ${defVal});`;
    })
    .join('\n');
  const bodyCode = bodyStatements.join('\n');

  const rawEval3 = new Function(
    'rt',
    '_v0',
    '_v1',
    '_v2',
    'params',
    `"use strict";\n${paramPrologue}\n${bodyCode}\nreturn v${rootId};`
  ) as (
    rt: typeof SafeMathRuntime,
    v0: number,
    v1: number,
    v2: number,
    params: Record<string, number>
  ) => number;

  const rawFillGrid2D = new Function(
    'rt',
    'xs',
    'ys',
    'params',
    'out',
    `"use strict";
${paramPrologue}
const nx = xs.length, ny = ys.length;
const _v2 = 0.0;
let ptr = 0;
for (let j = 0; j < ny; j++) {
  const _v1 = ys[j];
  for (let i = 0; i < nx; i++) {
    const _v0 = xs[i];
${bodyCode}
    out[ptr++] = v${rootId};
  }
}`
  ) as (
    rt: typeof SafeMathRuntime,
    xs: Float64Array,
    ys: Float64Array,
    params: Record<string, number>,
    out: Float64Array
  ) => void;

  const rawFillGrid3D = new Function(
    'rt',
    'xs',
    'ys',
    'zs',
    'params',
    'out',
    `"use strict";
${paramPrologue}
const nx = xs.length, ny = ys.length, nz = zs.length;
let ptr = 0;
for (let k = 0; k < nz; k++) {
  const _v2 = zs[k];
  for (let j = 0; j < ny; j++) {
    const _v1 = ys[j];
    for (let i = 0; i < nx; i++) {
      const _v0 = xs[i];
${bodyCode}
      out[ptr++] = v${rootId};
    }
  }
}`
  ) as (
    rt: typeof SafeMathRuntime,
    xs: Float64Array,
    ys: Float64Array,
    zs: Float64Array,
    params: Record<string, number>,
    out: Float64Array
  ) => void;

  return {
    vars: [...vars],
    eval1(v0, params) {
      return rawEval3(SafeMathRuntime, v0, 0, 0, params);
    },
    eval2(v0, v1, params) {
      return rawEval3(SafeMathRuntime, v0, v1, 0, params);
    },
    eval3(v0, v1, v2, params) {
      return rawEval3(SafeMathRuntime, v0, v1, v2, params);
    },
    fillGrid2D(xs, ys, params, out) {
      rawFillGrid2D(SafeMathRuntime, xs, ys, params, out);
    },
    fillGrid3D(xs, ys, zs, params, out) {
      rawFillGrid3D(SafeMathRuntime, xs, ys, zs, params, out);
    },
  };
}
