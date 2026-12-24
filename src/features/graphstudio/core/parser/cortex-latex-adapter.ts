/**
 * Adapter bridging `@cortex-js/compute-engine` (`ce.parse(latex, { form: 'raw' })`)
 * to GraphStudio's MathJsonExpr AST, JIT compiler, user-function beta-reducer,
 * and symbolic differentiator.
 */
import type { ComputeEngine } from '@cortex-js/compute-engine';
import type { MathJsonExpr } from '../../types/math';
import { expandBigOperatorCall } from './big-operators';

export interface CortexAdapterContext {
  isValidSymbol: (name: string, extraAllowed?: Set<string>) => boolean;
  isKnownFunction: (name: string) => boolean;
  isUserFunction: (name: string) => boolean;
  resolveFunctionCall: (name: string, args: MathJsonExpr[]) => MathJsonExpr;
  extraAllowed?: Set<string>;
}

const CORTEX_SYMBOL_ALIASES: Record<string, string> = {
  e: 'ExponentialE',
  ExponentialE: 'ExponentialE',
  Pi: 'Pi',
  EulerGamma: 'gamma',
  epsilonSymbol: 'epsilon',
  GoldenRatio: 'phi',
  Zeta: 'zeta',
};

const REJECTED_BARE_SYMBOLS = new Set(['Nothing', 'Missing', 'True', 'False']);

const INVERSE_TRIG_MAP: Record<string, string> = {
  Sin: 'Asin',
  Cos: 'Acos',
  Tan: 'Atan',
};

const DIRECT_HEADS = new Set([
  'Sin',
  'Cos',
  'Tan',
  'Cot',
  'Sec',
  'Csc',
  'Sinh',
  'Cosh',
  'Tanh',
  'Exp',
  'Ln',
  'Abs',
  'Floor',
  'Ceil',
  'Round',
  'Erf',
  'Gamma',
  'Max',
  'Min',
  'Sign',
  'Sinc',
  'Heaviside',
]);

const COMPARISON_HEADS = new Set([
  'Less',
  'LessEqual',
  'Greater',
  'GreaterEqual',
  'Equal',
  'NotEqual',
]);

/**
 * Returns `true` when `rhs` uses standard LaTeX constructs that the legacy
 * regex normalizer cannot parse accurately (nth roots, subscripted logs,
 * floor/ceil/binom/lvert, trig powers like `\sin^2(x)`, or factorials `x!`).
 */
export function shouldPreferCortexParser(rhs: string): boolean {
  return (
    /\\sqrt\s*\[/.test(rhs) ||
    /\\log\s*_/.test(rhs) ||
    /\\(?:lfloor|rfloor|lceil|rceil|binom|lvert|rvert)\b/.test(rhs) ||
    /\\(?:sin|cos|tan|cot|sec|csc|sinh|cosh|tanh|ln|log)\s*\^/.test(rhs) ||
    /(?<![!=<>])!(?!=)/.test(rhs)
  );
}

function foldBinary(head: string, items: MathJsonExpr[]): MathJsonExpr {
  if (items.length === 0) {
    throw new Error(`Empty '${head}' expression`);
  }
  let acc = items[0];
  for (let i = 1; i < items.length; i++) {
    acc = [head, acc, items[i]];
  }
  return acc;
}

function extractNumericObject(node: unknown): number | null {
  if (
    typeof node === 'object' &&
    node !== null &&
    !Array.isArray(node) &&
    'num' in node &&
    typeof (node as { num: unknown }).num === 'string'
  ) {
    const val = Number((node as { num: string }).num);
    if (!Number.isFinite(val)) {
      throw new Error(`Invalid numeric literal '${(node as { num: string }).num}'`);
    }
    return val;
  }
  return null;
}

function normalizeSubscriptPart(node: unknown): string | null {
  if (typeof node === 'number' && Number.isFinite(node)) {
    return String(node);
  }
  if (typeof node === 'string') {
    return CORTEX_SYMBOL_ALIASES[node] ?? node;
  }
  return null;
}

function isDataVariableForInvisibleCall(
  name: string,
  ctx: CortexAdapterContext
): boolean {
  return (
    name === 'x' ||
    name === 'y' ||
    name === 'r' ||
    name === 'x_1' ||
    name === 'x_2' ||
    ((name === 'z' || name === 'u' || name === 'v') && !ctx.isUserFunction(name))
  );
}

/**
 * Parses a LaTeX expression body (or full equation) with `@cortex-js/compute-engine`
 * and adapts the non-canonical MathJSON tree into GraphStudio's `MathJsonExpr`.
 * Returns `null` if Cortex reports parse errors or emits an unsupported node.
 */
export function parseViaComputeEngine(
  ce: ComputeEngine,
  rhsLatex: string,
  ctx: CortexAdapterContext
): MathJsonExpr | null {
  const trimmed = rhsLatex.trim();
  if (!trimmed) return null;

  try {
    const boxed = ce.parse(trimmed, { form: 'raw' });
    if (boxed.errors.length > 0) return null;

    const boundVars = new Set<string>();

    const adapt = (node: unknown): MathJsonExpr => {
      if (typeof node === 'number') {
        if (!Number.isFinite(node)) throw new Error('Non-finite number');
        return node;
      }

      const objNum = extractNumericObject(node);
      if (objNum !== null) {
        return objNum;
      }

      if (typeof node === 'string') {
        if (REJECTED_BARE_SYMBOLS.has(node)) {
          throw new Error(`Unsupported symbol '${node}'`);
        }
        if (node === 'ImaginaryUnit') {
          if (boundVars.has('i')) return 'i';
          throw new Error("Unsupported symbol 'ImaginaryUnit'");
        }
        const mapped = CORTEX_SYMBOL_ALIASES[node] ?? node;
        if (!boundVars.has(mapped) && !ctx.isValidSymbol(mapped, ctx.extraAllowed)) {
          throw new Error(`Unknown symbol '${mapped}'`);
        }
        return mapped;
      }

      if (!Array.isArray(node) || node.length === 0 || typeof node[0] !== 'string') {
        throw new Error('Unsupported MathJSON node');
      }

      const head = node[0];
      const args = node.slice(1);

      switch (head) {
        case 'Error':
          throw new Error('Cortex parse error node');

        case 'Delimiter': {
          if (args.length === 0) throw new Error('Empty delimiter');
          const inner = args[0];
          if (Array.isArray(inner) && inner[0] === 'Sequence') {
            if (args[1] === "','" && inner.length === 2) {
              return adapt(inner[1]);
            }
            return ['Tuple', ...inner.slice(1).map(adapt)];
          }
          return adapt(inner);
        }

        case 'Sequence':
        case 'Tuple':
          return ['Tuple', ...args.map(adapt)];

        case 'OverVector':
        case 'Transpose':
          if (args.length < 1) throw new Error(`Missing operand for '${head}'`);
          return adapt(args[0]);

        case 'Subscript': {
          if (args.length !== 2) throw new Error('Invalid subscript');
          const base = normalizeSubscriptPart(args[0]);
          const sub = normalizeSubscriptPart(args[1]);
          if (!base || !sub) throw new Error('Unsupported subscript parts');
          const combined = `${base}_${sub}`;
          if (!boundVars.has(combined) && !ctx.isValidSymbol(combined, ctx.extraAllowed)) {
            throw new Error(`Unknown symbol '${combined}'`);
          }
          return combined;
        }

        case 'Add':
          if (args.length === 0) return 0;
          if (args.length === 1) return adapt(args[0]);
          return foldBinary('Add', args.map(adapt));

        case 'Subtract':
          if (args.length === 0) throw new Error('Empty Subtract');
          if (args.length === 1) return ['Negate', adapt(args[0])];
          return foldBinary('Subtract', args.map(adapt));

        case 'Negate':
          if (args.length < 1) throw new Error('Empty Negate');
          return ['Negate', adapt(args[0])];

        case 'Multiply':
          return foldBinary('Multiply', args.map(adapt));

        case 'Divide':
        case 'Rational':
          if (args.length !== 2) throw new Error(`Invalid '${head}' arity`);
          return ['Divide', adapt(args[0]), adapt(args[1])];

        case 'Power': {
          if (args.length !== 2) throw new Error('Invalid Power arity');
          const base = adapt(args[0]);
          const exp = adapt(args[1]);
          return base === 'ExponentialE' ? ['Exp', exp] : ['Power', base, exp];
        }

        case 'Sqrt':
          if (args.length !== 1) throw new Error('Invalid Sqrt arity');
          return ['Sqrt', adapt(args[0])];

        case 'Root':
          if (args.length !== 2) throw new Error('Invalid Root arity');
          return ['NthRoot', adapt(args[0]), adapt(args[1])];

        case 'Apply': {
          if (args.length < 2) throw new Error('Invalid Apply arity');
          const fnNode = args[0];
          const callArgs = args.slice(1).map(adapt);
          if (
            Array.isArray(fnNode) &&
            fnNode[0] === 'InverseFunction' &&
            typeof fnNode[1] === 'string'
          ) {
            const invHead = INVERSE_TRIG_MAP[fnNode[1]];
            if (!invHead) throw new Error(`Unsupported inverse function '${fnNode[1]}'`);
            return [invHead, ...callArgs];
          }
          if (typeof fnNode === 'string' && ctx.isKnownFunction(fnNode)) {
            return ctx.resolveFunctionCall(fnNode, callArgs);
          }
          throw new Error('Unsupported Apply target');
        }

        case 'InvisibleOperator': {
          const factors: MathJsonExpr[] = [];
          for (let k = 0; k < args.length; ) {
            const cur = args[k];
            const nxt = args[k + 1];
            if (
              typeof cur === 'string' &&
              Array.isArray(nxt) &&
              nxt[0] === 'Delimiter'
            ) {
              const candName = CORTEX_SYMBOL_ALIASES[cur] ?? cur;
              if (!isDataVariableForInvisibleCall(candName, ctx)) {
                const delimInner = nxt[1];
                const isTupleArgs =
                  Array.isArray(delimInner) && delimInner[0] === 'Sequence';
                if (ctx.isKnownFunction(candName)) {
                  const rawCallArgs = isTupleArgs
                    ? delimInner.slice(1)
                    : delimInner !== undefined
                      ? [delimInner]
                      : [];
                  factors.push(ctx.resolveFunctionCall(candName, rawCallArgs.map(adapt)));
                  k += 2;
                  continue;
                }
                if (candName.length > 1 || isTupleArgs) {
                  throw new Error(`Unknown function '${candName}'`);
                }
              }
            }
            factors.push(adapt(cur));
            k += 1;
          }
          return factors.length === 1 ? factors[0] : foldBinary('Multiply', factors);
        }

        case 'Arcsin':
          return ['Asin', adapt(args[0])];
        case 'Arccos':
          return ['Acos', adapt(args[0])];
        case 'Arctan':
          return ['Atan', adapt(args[0])];

        case 'Lb':
          return ['Log2', adapt(args[0])];
        case 'Lg':
          return ['Log10', adapt(args[0])];

        case 'Log':
          if (args.length === 1) return ['Log10', adapt(args[0])];
          if (args.length === 2) {
            return ['Divide', ['Ln', adapt(args[0])], ['Ln', adapt(args[1])]];
          }
          throw new Error('Invalid Log arity');

        case 'Factorial':
          if (args.length !== 1) throw new Error('Invalid Factorial arity');
          return ['Gamma', ['Add', adapt(args[0]), 1]];

        case 'Binomial': {
          if (args.length !== 2) throw new Error('Invalid Binomial arity');
          const n = adapt(args[0]);
          const k = adapt(args[1]);
          return [
            'Exp',
            [
              'Subtract',
              ['Lgamma', ['Add', n, 1]],
              ['Add', ['Lgamma', ['Add', k, 1]], ['Lgamma', ['Add', ['Subtract', n, k], 1]]],
            ],
          ];
        }

        case 'Sum':
        case 'Product': {
          if (args.length !== 2 || !Array.isArray(args[1])) {
            throw new Error(`Invalid '${head}' limits`);
          }
          const limits = args[1];
          if (
            (limits[0] !== 'Tuple' && limits[0] !== 'Limits') ||
            limits.length < 4
          ) {
            throw new Error(`Invalid '${head}' tuple`);
          }
          const rawIdx = limits[1];
          const idxName =
            typeof rawIdx === 'string'
              ? rawIdx === 'ImaginaryUnit'
                ? 'i'
                : (CORTEX_SYMBOL_ALIASES[rawIdx] ?? rawIdx)
              : null;
          if (!idxName) throw new Error(`Invalid '${head}' index variable`);
          const lower = adapt(limits[2]);
          const upper = adapt(limits[3]);
          const wasBound = boundVars.has(idxName);
          boundVars.add(idxName);
          let body: MathJsonExpr;
          try {
            body = adapt(args[0]);
          } finally {
            if (!wasBound) boundVars.delete(idxName);
          }
          return expandBigOperatorCall(head, [body, idxName, lower, upper]);
        }

        case 'Which': {
          const pwArgs: MathJsonExpr[] = [];
          let defaultVal: MathJsonExpr | undefined;
          for (let k = 0; k + 1 < args.length; k += 2) {
            const cond = args[k];
            const val = args[k + 1];
            if (cond === 'True') {
              defaultVal = adapt(val);
              break;
            }
            pwArgs.push(adapt(cond), adapt(val));
          }
          if (defaultVal !== undefined) {
            pwArgs.push(defaultVal);
          }
          if (pwArgs.length === 0) throw new Error('Empty Which expression');
          return ['Piecewise', ...pwArgs];
        }

        case 'When':
          if (args.length !== 2) throw new Error('Invalid When arity');
          return ['Piecewise', adapt(args[1]), adapt(args[0])];

        case 'And':
        case 'Or':
          return foldBinary(head, args.map(adapt));

        default: {
          if (COMPARISON_HEADS.has(head)) {
            if (args.length < 2) throw new Error(`Invalid '${head}' arity`);
            const adaptedArgs = args.map(adapt);
            if (adaptedArgs.length === 2) {
              return [head, adaptedArgs[0], adaptedArgs[1]];
            }
            const chain: MathJsonExpr[] = [];
            for (let k = 0; k < adaptedArgs.length - 1; k++) {
              chain.push([head, adaptedArgs[k], adaptedArgs[k + 1]]);
            }
            return foldBinary('And', chain);
          }

          if (DIRECT_HEADS.has(head)) {
            return [head, ...args.map(adapt)];
          }

          if (ctx.isKnownFunction(head)) {
            return ctx.resolveFunctionCall(head, args.map(adapt));
          }

          throw new Error(`Unsupported Cortex head '${head}'`);
        }
      }
    };

    return adapt(boxed.json);
  } catch {
    return null;
  }
}
