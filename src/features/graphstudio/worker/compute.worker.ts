/**
 * Compute Web Worker Engine [FR-2.3, FR-3.1..3.3, FR-4.1..4.2, NFR-1, AC-04].
 *
 * Caches compiled Jet2 JIT kernels by expression LaTeX so slider drags only
 * execute flat Float64Array loops (0 AST parsing or JIT recompilation during drag).
 * Exports `executeComputeJob` for both Web Worker `onmessage` and direct Vitest benchmarks.
 */
import {
  buildUserFunctionRegistry,
  classifyLatexExpression,
  isTupleValuedDefinition,
} from '../core/parser/ast-classifier';
import { formatMath3DObjectLabel } from '../renderers/math3d/three-types';
import {
  compileJet2Kernel,
  compileMultivarKernel,
  type CompiledJet2Kernel,
  type CompiledMultivarKernel,
} from '../core/calculus/jit-compiler';
import {
  mathJsonToLatex,
  symbolicDiff,
  symbolicSecondDiff,
} from '../core/calculus/symbolic-diff';
import { sampleAdaptiveCurve } from '../core/geometry/adaptive-sampler';
import { extractPointsOfInterest } from '../core/geometry/poi-finder';
import { meshExplicitSurface } from '../core/geometry3d/explicit-surface-mesher';
import { meshImplicitSurfaceNets } from '../core/geometry3d/implicit-surface-nets';
import {
  clipSegment3DLiangBarsky,
  meshParametricSurface3D,
  sampleParametricCurve3DAdaptive,
} from '../core/geometry3d/parametric-mesher';
import {
  computeLossSurfaceAndVectorField,
  evaluateEmpiricalLossAndGrad,
  evaluateSingleSamplePull,
  packDataset,
  type PredictorModel,
  resolveSurfaceParamPair,
} from '../core/simulation/loss-evaluator';
import {
  isBoundedDomainParam,
  runOptimizerRace,
} from '../core/simulation/optimizers';
import type {
  MathExprPlotKind,
  MathJsonExpr,
  ParamDomainMode,
  SymbolRole,
  UserFunctionRegistry,
} from '../types/math';
import type {
  CurveRenderPacket,
  Math3DRenderPacket,
  Viewport3DBounds,
} from '../types/state';
import { createDoubleBufferPool } from './double-buffer';
import type { ComputeJobRequest, ComputeJobResponse } from './protocol';

const DEFAULT_VIEWPORT_3D: Viewport3DBounds = {
  xMin: -5,
  xMax: 5,
  yMin: -5,
  yMax: 5,
  zMin: -5,
  zMax: 5,
};

interface CachedExpressionEntry {
  cacheKey: string;
  latex: string;
  valid: boolean;
  errorMessage?: string;
  primaryVar?: string;
  plotKind?: MathExprPlotKind;
  independentVars?: string[];
  kernel?: CompiledJet2Kernel;
  scalar3DKernel?: CompiledMultivarKernel;
  tuple3DKernels?: [CompiledMultivarKernel, CompiledMultivarKernel, CompiledMultivarKernel];
  partialDxLatex?: string;
  partialDyLatex?: string;
  domainRange?: [number, number];
  domainStrictMin?: boolean;
  domainStrictMax?: boolean;
  domainCondition?: MathJsonExpr;
  domainCondKernel?: CompiledMultivarKernel;
  firstDerivLatex?: string;
  secondDerivLatex?: string;
  paramNames?: string[];
  allSliderParamNames?: string[];
  paramGradKernels?: Record<string, (x: number, params: Record<string, number>) => number>;
  defaultParamBounds?: Record<
    string,
    { min: number; max: number; domainMode?: ParamDomainMode }
  >;
  isCustomPredictor?: boolean;
}

const kernelCache = new Map<string, CachedExpressionEntry>();

interface CachedUserFnEntry {
  registry: UserFunctionRegistry;
  tag: string;
}

const userFnRegistryCache = new Map<string, CachedUserFnEntry>();

interface CachedCurve3DResult {
  originOffset: [number, number, number];
  positions: Float32Array;
  paramValues: Float32Array;
  tangents: Float32Array;
  isDegeneratePoint: boolean;
}

const curve3DResultCache = new Map<string, CachedCurve3DResult>();

function getCachedUserFunctions(
  expressions: ComputeJobRequest['expressions'],
  functionLibrary: ComputeJobRequest['functionLibrary']
): CachedUserFnEntry {
  const scalarDefs: string[] = [];
  for (let i = 0; i < expressions.length; i++) {
    const lx = expressions[i].latex;
    if (lx.includes('=') && !isTupleValuedDefinition(lx)) {
      scalarDefs.push(lx);
    }
  }
  const libTag = functionLibrary
    ? functionLibrary
        .filter((f) => f.enabled)
        .map((f) => `${f.name}:${f.definitionLatex}:${JSON.stringify(f.paramConfigs ?? {})}`)
        .join(';')
    : 'default';
  const cacheKey = `${libTag}||${scalarDefs.join('|')}`;
  const hit = userFnRegistryCache.get(cacheKey);
  if (hit) {
    userFnRegistryCache.delete(cacheKey);
    userFnRegistryCache.set(cacheKey, hit);
    return hit;
  }
  const registry = buildUserFunctionRegistry(expressions, functionLibrary);
  const tag = Object.keys(registry)
    .sort()
    .map(
      (k) =>
        `${k}:${registry[k].rawLatex}:${JSON.stringify(registry[k].paramConfigs ?? {})}`
    )
    .join('|');
  const entry: CachedUserFnEntry = { registry, tag };
  if (userFnRegistryCache.size >= 64) {
    const oldest = userFnRegistryCache.keys().next().value;
    if (oldest) userFnRegistryCache.delete(oldest);
  }
  userFnRegistryCache.set(cacheKey, entry);
  return entry;
}

function getParamFingerprint(
  paramNames: string[] | undefined,
  paramValues: Record<string, number>
): string {
  if (!paramNames || paramNames.length === 0) return '';
  let out = '';
  for (let i = 0; i < paramNames.length; i++) {
    const name = paramNames[i];
    out += `${name}=${paramValues[name] ?? 0},`;
  }
  return out;
}

const LOSS_TEMPLATE_HEADS = new Set([
  'BCEWithLogits',
  'BCE',
  'Hinge',
  'Huber',
  'BetaPdf',
  'SafeXLogY',
]);

function isCanonicalLinearAst(expr: MathJsonExpr, primaryVar: string): boolean {
  if (!Array.isArray(expr)) return false;
  if (LOSS_TEMPLATE_HEADS.has(expr[0])) return true;
  // Unwrap SafeSigmoid(w * x + b) for canonical logistic templates (T-01, T-13)
  const target = expr[0] === 'SafeSigmoid' && Array.isArray(expr[1]) ? expr[1] : expr;
  if (!Array.isArray(target)) return false;
  if (target[0] === 'Add' && target.length === 3) {
    const [, left, right] = target;
    if (
      Array.isArray(left) &&
      left[0] === 'Multiply' &&
      typeof left[1] === 'string' &&
      left[2] === primaryVar &&
      typeof right === 'string'
    ) {
      return true;
    }
  }
  return false;
}

function getOrCompileExpression(
  latex: string,
  symbolOverrides: Record<string, SymbolRole> = {},
  userFunctions?: UserFunctionRegistry,
  fnCacheTag = '',
  unlockedSymbols?: ReadonlySet<string>,
  prefer3D = false
): CachedExpressionEntry {
  const overrideKeys = Object.keys(symbolOverrides);
  const baseKey =
    overrideKeys.length === 0
      ? latex
      : `${latex}::${overrideKeys
          .sort()
          .map((k) => `${k}=${symbolOverrides[k]}`)
          .join(',')}`;
  const unlockedTag =
    unlockedSymbols && unlockedSymbols.size > 0
      ? `~u:${Array.from(unlockedSymbols).sort().join(',')}`
      : '';
  const modeTag = prefer3D ? '~3d' : '';
  const cacheKey = `${fnCacheTag ? `${baseKey}@@${fnCacheTag}` : baseKey}${unlockedTag}${modeTag}`;
  const existing = kernelCache.get(cacheKey);
  if (existing) return existing;

  const classified = classifyLatexExpression(
    latex,
    symbolOverrides,
    userFunctions,
    unlockedSymbols,
    { prefer3D }
  );
  if (!classified.valid) {
    const invalidEntry: CachedExpressionEntry = {
      cacheKey,
      latex,
      valid: false,
      errorMessage: classified.errorMessage ?? 'Invalid expression',
    };
    kernelCache.set(cacheKey, invalidEntry);
    return invalidEntry;
  }

  const plotKind: MathExprPlotKind = classified.plotKind ?? 'curve_2d';
  const indepVars = classified.independentVars ?? [classified.primaryVar];
  const isTuple3D =
    (plotKind === 'parametric_curve_3d' ||
      plotKind === 'parametric_surface_3d' ||
      plotKind === 'point_3d' ||
      plotKind === 'vector_3d') &&
    classified.tupleComponents?.length === 3;

  let kernel: CompiledJet2Kernel | undefined;
  let scalar3DKernel: CompiledMultivarKernel | undefined;
  let tuple3DKernels:
    | [CompiledMultivarKernel, CompiledMultivarKernel, CompiledMultivarKernel]
    | undefined;
  let partialDxLatex: string | undefined;
  let partialDyLatex: string | undefined;
  let domainCondKernel: CompiledMultivarKernel | undefined;
  let firstDerivLatex: string | undefined;
  let secondDerivLatex: string | undefined;

  try {
    if (isTuple3D && classified.tupleComponents) {
      const [cx, cy, cz] = classified.tupleComponents;
      tuple3DKernels = [
        compileMultivarKernel(cx, indepVars, { unlockedSymbols }),
        compileMultivarKernel(cy, indepVars, { unlockedSymbols }),
        compileMultivarKernel(cz, indepVars, { unlockedSymbols }),
      ];
      if (classified.domainCondition && indepVars.length > 0) {
        domainCondKernel = compileMultivarKernel(classified.domainCondition, indepVars, {
          unlockedSymbols,
        });
      }
    } else if (plotKind === 'explicit_3d') {
      scalar3DKernel = compileMultivarKernel(classified.stabilizedExpr, ['x', 'y'], {
        unlockedSymbols,
      });
      partialDxLatex = mathJsonToLatex(symbolicDiff(classified.stabilizedExpr, 'x'));
      partialDyLatex = mathJsonToLatex(symbolicDiff(classified.stabilizedExpr, 'y'));
      // Also compile 1D kernel (slice y = param) for 2D compatibility if needed
      kernel = compileJet2Kernel(classified.stabilizedExpr, classified.primaryVar, {
        unlockedSymbols,
      });
    } else if (plotKind === 'implicit_3d') {
      scalar3DKernel = compileMultivarKernel(classified.stabilizedExpr, ['x', 'y', 'z'], {
        unlockedSymbols,
      });
    } else {
      kernel = compileJet2Kernel(classified.stabilizedExpr, classified.primaryVar, {
        unlockedSymbols,
      });
      const d1Ast = symbolicDiff(classified.stabilizedExpr, classified.primaryVar);
      const d2Ast = symbolicSecondDiff(classified.stabilizedExpr, classified.primaryVar);
      firstDerivLatex = mathJsonToLatex(d1Ast);
      secondDerivLatex = mathJsonToLatex(d2Ast);
    }
  } catch (err) {
    const invalidEntry: CachedExpressionEntry = {
      cacheKey,
      latex,
      valid: false,
      errorMessage: err instanceof Error ? err.message : 'Expression compilation error',
    };
    kernelCache.set(cacheKey, invalidEntry);
    return invalidEntry;
  }

  const paramNames = classified.symbols
    .filter((s) => s.role === 'param')
    .map((s) => s.name);
  const allSliderParamNames = classified.symbols
    .filter((s) => s.role === 'param' || s.role === 'hyperparam')
    .map((s) => s.name);
  const isCustomPredictor =
    plotKind === 'curve_2d' &&
    (paramNames.length > 2 ||
      !isCanonicalLinearAst(classified.stabilizedExpr, classified.primaryVar));

  const paramGradKernels: Record<string, (x: number, params: Record<string, number>) => number> = {};
  if (isCustomPredictor && paramNames.length > 0 && kernel) {
    for (const pName of paramNames) {
      try {
        const dParamAst = symbolicDiff(classified.stabilizedExpr, pName);
        const pKernel = compileJet2Kernel(dParamAst, classified.primaryVar, {
          unlockedSymbols,
        });
        paramGradKernels[pName] = pKernel.evalScalar;
      } catch {
        // Safely omit gradient kernel when symbolic diff exceeds AST node/depth limits
      }
    }
  }

  const defaultParamBounds: Record<
    string,
    { min: number; max: number; domainMode?: ParamDomainMode }
  > = {};
  for (const sym of classified.symbols) {
    if (sym.role === 'param' || sym.role === 'hyperparam') {
      defaultParamBounds[sym.name] = {
        min: sym.defaultMin,
        max: sym.defaultMax,
        domainMode: sym.domainMode,
      };
    }
  }

  const entry: CachedExpressionEntry = {
    cacheKey,
    latex,
    valid: true,
    primaryVar: classified.primaryVar,
    plotKind,
    independentVars: indepVars,
    kernel,
    scalar3DKernel,
    tuple3DKernels,
    partialDxLatex,
    partialDyLatex,
    domainRange: classified.domainRange,
    domainStrictMin: classified.domainStrictMin,
    domainStrictMax: classified.domainStrictMax,
    domainCondition: classified.domainCondition,
    domainCondKernel,
    firstDerivLatex,
    secondDerivLatex,
    paramNames,
    allSliderParamNames,
    paramGradKernels,
    defaultParamBounds,
    isCustomPredictor,
  };

  if (kernelCache.size > 160) {
    const firstKey = kernelCache.keys().next().value;
    if (firstKey) kernelCache.delete(firstKey);
  }
  kernelCache.set(cacheKey, entry);
  return entry;
}

/**
 * Executes a complete frame computation job (curves + POIs + 128x128 Loss Grid +
 * 50x50 Vector Field + 4-Optimizer Trajectories) within the < 4.0ms budget [AC-04].
 */
export function executeComputeJob(req: ComputeJobRequest): ComputeJobResponse {
  const t0 = performance.now();

  const hasCustomFnContext =
    Boolean(req.functionLibrary) ||
    req.expressions.some((e) => e.latex.includes('=') && !isTupleValuedDefinition(e.latex));
  const userFnEntry = hasCustomFnContext
    ? getCachedUserFunctions(req.expressions, req.functionLibrary)
    : undefined;
  const userFunctions = userFnEntry?.registry;
  const fnCacheTag = userFnEntry?.tag ?? '';

  const unlockedSymbols = new Set<string>();
  if (req.paramBounds) {
    for (const [k, b] of Object.entries(req.paramBounds)) {
      if (b.domainMode === 'free') {
        unlockedSymbols.add(k);
      }
    }
  }

  const isGraph3D = req.graphDimension === '3d';
  const shouldCompute3D = isGraph3D && req.viewMode !== 'optimization';
  const prefer3D = isGraph3D;
  const bounds3D = req.viewport3D ?? DEFAULT_VIEWPORT_3D;

  const curves: CurveRenderPacket[] = [];
  const math3DPackets: Math3DRenderPacket[] = [];
  const compiledByExprId = new Map<string, CachedExpressionEntry>();

  for (let idx = 0; idx < req.expressions.length; idx++) {
    const item = req.expressions[idx];
    const compiled = getOrCompileExpression(
      item.latex,
      req.symbolOverrides,
      userFunctions,
      fnCacheTag,
      unlockedSymbols,
      prefer3D
    );
    compiledByExprId.set(item.id, compiled);
    const resolvedLabel = item.label?.trim() || `f_${idx + 1}(x)`;
    if (!compiled.valid) {
      curves.push({
        exprId: item.id,
        label: resolvedLabel,
        color: item.color,
        visible: item.visible,
        lineStyle: item.lineStyle,
        lineWidth: item.lineWidth,
        primaryPoints: new Float64Array(0),
        pois: [],
        errorMessage: compiled.errorMessage,
      });
      if (shouldCompute3D) {
        math3DPackets.push({
          kind: 'error',
          exprId: item.id,
          label: resolvedLabel,
          color: item.color,
          visible: item.visible,
          errorMessage: compiled.errorMessage ?? 'Invalid expression',
        });
      }
      continue;
    }

    const plotKind = compiled.plotKind ?? 'curve_2d';
    const displayLabel =
      item.label?.trim() || `f_${idx + 1}(${compiled.primaryVar ?? 'x'})`;

    // 2D curve evaluation (only for 1D curve_2d expressions)
    if (!item.visible || plotKind !== 'curve_2d' || !compiled.kernel) {
      curves.push({
        exprId: item.id,
        label: displayLabel,
        color: item.color,
        visible: item.visible && plotKind === 'curve_2d',
        lineStyle: item.lineStyle,
        lineWidth: item.lineWidth,
        primaryVar: compiled.primaryVar,
        primaryPoints: new Float64Array(0),
        firstDerivFormulaLatex: compiled.firstDerivLatex,
        secondDerivFormulaLatex: compiled.secondDerivLatex,
        pois: [],
      });
    } else {
      const primaryPoints = sampleAdaptiveCurve(compiled.kernel, req.paramValues, {
        viewport: req.leftViewport,
        screenWidth: req.screenWidth,
        screenHeight: req.screenHeight,
        convention: req.subgradConvention,
        derivativeOrder: 0,
      });

      const firstDerivPoints = item.showFirstDerivative
        ? sampleAdaptiveCurve(compiled.kernel, req.paramValues, {
            viewport: req.leftViewport,
            screenWidth: req.screenWidth,
            screenHeight: req.screenHeight,
            convention: req.subgradConvention,
            derivativeOrder: 1,
          })
        : undefined;

      const secondDerivPoints = item.showSecondDerivative
        ? sampleAdaptiveCurve(compiled.kernel, req.paramValues, {
            viewport: req.leftViewport,
            screenWidth: req.screenWidth,
            screenHeight: req.screenHeight,
            convention: req.subgradConvention,
            derivativeOrder: 2,
          })
        : undefined;

      const pois = extractPointsOfInterest(
        compiled.kernel,
        req.paramValues,
        req.leftViewport,
        req.subgradConvention
      );

      curves.push({
        exprId: item.id,
        label: displayLabel,
        color: item.color,
        visible: true,
        lineStyle: item.lineStyle,
        lineWidth: item.lineWidth,
        primaryVar: compiled.primaryVar,
        primaryPoints,
        firstDerivPoints,
        secondDerivPoints,
        firstDerivFormulaLatex: compiled.firstDerivLatex,
        secondDerivFormulaLatex: compiled.secondDerivLatex,
        pois,
      });
    }

    // 3D geometry packet evaluation when Math 3D viewport is active
    if (shouldCompute3D) {
      const opacity = item.surfaceOpacity ?? 0.85;
      const shading = item.surfaceShading ?? 'solid';
      const showContours = item.showContours ?? true;
      const showWireframe = item.showWireframe ?? true;

      if (!item.visible) {
        math3DPackets.push({
          kind: 'curve',
          exprId: item.id,
          label: displayLabel,
          color: item.color,
          visible: false,
          lineWidth: item.lineWidth ?? 2.6,
          positions: new Float32Array(0),
        });
      } else if (plotKind === 'explicit_3d' && compiled.scalar3DKernel) {
        const mesh = meshExplicitSurface(
          compiled.scalar3DKernel,
          req.paramValues,
          bounds3D,
          72,
          72
        );
        math3DPackets.push({
          kind: 'surface',
          exprId: item.id,
          label: displayLabel,
          color: item.color,
          visible: true,
          opacity,
          shading,
          showContours,
          showWireframe,
          positions: mesh.positions,
          normals: mesh.normals,
          indices: mesh.indices,
          uvs: mesh.uvs,
          zMin: mesh.zMin,
          zMax: mesh.zMax,
          partialDxLatex: compiled.partialDxLatex,
          partialDyLatex: compiled.partialDyLatex,
          isExplicit: true,
        });
      } else if (plotKind === 'parametric_surface_3d' && compiled.tuple3DKernels) {
        const [kx, ky, kz] = compiled.tuple3DKernels;
        const uRange: [number, number] = item.paramRange ?? [0, 2 * Math.PI];
        const vRange: [number, number] = item.paramRangeV ?? [0, 2 * Math.PI];
        const mesh = meshParametricSurface3D(
          kx,
          ky,
          kz,
          req.paramValues,
          uRange,
          vRange,
          60,
          60
        );
        math3DPackets.push({
          kind: 'surface',
          exprId: item.id,
          label: displayLabel,
          color: item.color,
          visible: true,
          opacity,
          shading,
          showContours,
          showWireframe,
          positions: mesh.positions,
          normals: mesh.normals,
          indices: mesh.indices,
          uvs: mesh.uvs,
          zMin: mesh.zMin,
          zMax: mesh.zMax,
        });
      } else if (plotKind === 'parametric_curve_3d' && compiled.tuple3DKernels) {
        const [kx, ky, kz] = compiled.tuple3DKernels;
        const hasExplicitOverride = item.paramRange !== undefined;
        const tRange: [number, number] =
          item.paramRange ?? compiled.domainRange ?? [0, 4 * Math.PI];
        if (tRange[0] > tRange[1]) {
          math3DPackets.push({
            kind: 'error',
            exprId: item.id,
            label: displayLabel,
            color: item.color,
            visible: true,
            errorMessage: `Invalid parameter range: tMin (${tRange[0]}) > tMax (${tRange[1]})`,
          });
        } else {
          const originOffset: [number, number, number] = [
            (bounds3D.xMin + bounds3D.xMax) * 0.5,
            (bounds3D.yMin + bounds3D.yMax) * 0.5,
            (bounds3D.zMin + bounds3D.zMax) * 0.5,
          ];
          const denseScene = req.expressions.length > 20;
          const seedSegments = req.interactive ? 64 : denseScene ? 64 : 128;
          const maxDepth = req.interactive ? 4 : 6;
          const maxPoints = req.interactive ? 1024 : 4096;
          const applyInlineGuard = !hasExplicitOverride;
          const curveCacheKey = `${compiled.cacheKey}|${applyInlineGuard ? 1 : 0}|${tRange[0]},${tRange[1]}|${bounds3D.xMin},${bounds3D.xMax},${bounds3D.yMin},${bounds3D.yMax},${bounds3D.zMin},${bounds3D.zMax}|${seedSegments},${maxDepth},${maxPoints}|${getParamFingerprint(compiled.allSliderParamNames, req.paramValues)}`;
          let sampled = curve3DResultCache.get(curveCacheKey);
          if (sampled) {
            curve3DResultCache.delete(curveCacheKey);
            curve3DResultCache.set(curveCacheKey, sampled);
          } else {
            const fresh = sampleParametricCurve3DAdaptive(
              kx,
              ky,
              kz,
              req.paramValues,
              tRange,
              {
                bounds: bounds3D,
                maxDepth,
                maxPoints,
                seedSegments,
                domainPredicate:
                  applyInlineGuard && compiled.domainCondKernel
                    ? (tVal) => compiled.domainCondKernel!.eval1(tVal, req.paramValues) > 0.5
                    : undefined,
                strictMin: applyInlineGuard ? compiled.domainStrictMin : undefined,
                strictMax: applyInlineGuard ? compiled.domainStrictMax : undefined,
                originOffset,
              }
            );
            sampled = {
              originOffset: fresh.originOffset,
              positions: fresh.positions,
              paramValues: fresh.paramValues,
              tangents: fresh.tangents,
              isDegeneratePoint: fresh.isDegeneratePoint,
            };
            if (curve3DResultCache.size >= 256) {
              const oldest = curve3DResultCache.keys().next().value;
              if (oldest) curve3DResultCache.delete(oldest);
            }
            curve3DResultCache.set(curveCacheKey, sampled);
          }
          // Return cloned typed arrays so Worker Transferables never detach the cache
          math3DPackets.push({
            kind: 'curve',
            exprId: item.id,
            label: displayLabel,
            color: item.color,
            visible: true,
            lineWidth: item.lineWidth ?? 2.6,
            lineStyle: item.lineStyle,
            originOffset: [...sampled.originOffset],
            positions: new Float32Array(sampled.positions),
            paramValues: new Float32Array(sampled.paramValues),
            tangents: new Float32Array(sampled.tangents),
            isDegeneratePoint: sampled.isDegeneratePoint || undefined,
          });
        }
      } else if (plotKind === 'implicit_3d' && compiled.scalar3DKernel) {
        const implicitResolution = req.interactive ? 20 : 32;
        const mesh = meshImplicitSurfaceNets(
          compiled.scalar3DKernel,
          req.paramValues,
          bounds3D,
          implicitResolution
        );
        math3DPackets.push({
          kind: 'surface',
          exprId: item.id,
          label: displayLabel,
          color: item.color,
          visible: true,
          opacity,
          shading,
          showContours,
          showWireframe,
          positions: mesh.positions,
          normals: mesh.normals,
          indices: mesh.indices,
          uvs: mesh.uvs,
          zMin: mesh.zMin,
          zMax: mesh.zMax,
        });
      } else if (plotKind === 'point_3d' && compiled.tuple3DKernels) {
        const [kx, ky, kz] = compiled.tuple3DKernels;
        const px = kx.eval1(0, req.paramValues);
        const py = ky.eval1(0, req.paramValues);
        const pz = kz.eval1(0, req.paramValues);
        const pos: [number, number, number] = [
          Number.isFinite(px) ? px : 0,
          Number.isFinite(py) ? py : 0,
          Number.isFinite(pz) ? pz : 0,
        ];
        const pointLabel = formatMath3DObjectLabel(item.label, 'point_3d', item.latex, pos);
        math3DPackets.push({
          kind: 'point',
          exprId: item.id,
          label: pointLabel,
          color: item.color,
          visible: true,
          position: pos,
        });
      } else if (plotKind === 'vector_3d' && compiled.tuple3DKernels) {
        const [kx, ky, kz] = compiled.tuple3DKernels;
        const vx = kx.eval1(0, req.paramValues);
        const vy = ky.eval1(0, req.paramValues);
        const vz = kz.eval1(0, req.paramValues);
        const vecLabel = formatMath3DObjectLabel(item.label, 'vector_3d', item.latex);
        math3DPackets.push({
          kind: 'vector',
          exprId: item.id,
          label: vecLabel,
          color: item.color,
          visible: true,
          origin: [0, 0, 0],
          direction: [
            Number.isFinite(vx) ? vx : 0,
            Number.isFinite(vy) ? vy : 0,
            Number.isFinite(vz) ? vz : 0,
          ],
        });
      } else if (plotKind === 'curve_2d' && compiled.kernel) {
        // Lift 2D curve y = f(x) onto the z = 0 plane clipped cleanly inside bounds3D
        const pts2d = sampleAdaptiveCurve(compiled.kernel, req.paramValues, {
          viewport: {
            xMin: bounds3D.xMin,
            xMax: bounds3D.xMax,
            yMin: bounds3D.yMin,
            yMax: bounds3D.yMax,
          },
          screenWidth: 512,
          screenHeight: 512,
          convention: req.subgradConvention,
          derivativeOrder: 0,
        });
        const numPts = pts2d.length >> 1;
        const clipped: number[] = [];
        const paramVals: number[] = [];
        const tangents: number[] = [];
        const zPlane = bounds3D.zMin <= 0 && bounds3D.zMax >= 0 ? 0 : bounds3D.zMin;
        const originOffset: [number, number, number] = [
          (bounds3D.xMin + bounds3D.xMax) * 0.5,
          (bounds3D.yMin + bounds3D.yMax) * 0.5,
          (bounds3D.zMin + bounds3D.zMax) * 0.5,
        ];
        let hasPrev = false;
        let prevX = 0;
        let prevY = 0;
        let lastWasBreak = true;

        for (let p = 0; p < numPts; p++) {
          const xVal = pts2d[p * 2];
          const yVal = pts2d[p * 2 + 1];
          if (!Number.isFinite(xVal) || !Number.isFinite(yVal)) {
            if (!lastWasBreak) {
              clipped.push(NaN, NaN, NaN);
              paramVals.push(NaN);
              tangents.push(NaN, NaN, NaN);
              lastWasBreak = true;
            }
            hasPrev = false;
            continue;
          }
          if (hasPrev) {
            const seg = clipSegment3DLiangBarsky(
              prevX,
              prevY,
              zPlane,
              xVal,
              yVal,
              zPlane,
              bounds3D
            );
            if (!seg) {
              if (!lastWasBreak) {
                clipped.push(NaN, NaN, NaN);
                paramVals.push(NaN);
                tangents.push(NaN, NaN, NaN);
                lastWasBreak = true;
              }
            } else {
              const dSegX = xVal - prevX;
              const dSegY = yVal - prevY;
              const slope = Math.abs(dSegX) > 1e-12 ? dSegY / dSegX : 0;
              if (lastWasBreak) {
                clipped.push(
                  seg.ax - originOffset[0],
                  seg.ay - originOffset[1],
                  seg.az - originOffset[2]
                );
                paramVals.push(seg.ax);
                tangents.push(1, slope, 0);
                lastWasBreak = false;
              }
              clipped.push(
                seg.bx - originOffset[0],
                seg.by - originOffset[1],
                seg.bz - originOffset[2]
              );
              paramVals.push(seg.bx);
              tangents.push(1, slope, 0);
              if (seg.t1 < 1.0 - 1e-12) {
                clipped.push(NaN, NaN, NaN);
                paramVals.push(NaN);
                tangents.push(NaN, NaN, NaN);
                lastWasBreak = true;
              }
            }
          }
          hasPrev = true;
          prevX = xVal;
          prevY = yVal;
        }

        math3DPackets.push({
          kind: 'curve',
          exprId: item.id,
          label: displayLabel,
          color: item.color,
          visible: true,
          lineWidth: item.lineWidth ?? 2.6,
          lineStyle: item.lineStyle,
          originOffset,
          isLifted2D: true,
          positions: new Float32Array(clipped),
          paramValues: new Float32Array(paramVals),
          tangents: new Float32Array(tangents),
        });
      }
    }
  }

  // Skip ML Loss Surface / 4-Optimizer Race when viewing 3D Graph full-screen (saves CPU for smooth 60fps 3D)
  if (shouldCompute3D && req.viewMode === 'inference') {
    const computeDurationMs = performance.now() - t0;
    return {
      type: 'FRAME_RESULT',
      seq: req.seq,
      computeDurationMs,
      curves,
      math3DPackets,
      trainLoss: 0,
      testLoss: 0,
      lossGrid: new Float32Array(0),
      minLoss: 0,
      maxLoss: 1,
      vectorField: new Float32Array(0),
      trajectories: { sgd: [], momentum: [], rmsprop: [], adam: [], custom_js: [] },
    };
  }

  // Evaluate Dual-Space Empirical Loss, 128x128 Landscape, 50x50 Vector Field & 4-Optimizer Race
  const packed = packDataset(req.dataPoints, req.batchNormEnabled);
  const { w1Key, w2Key, w1, w2 } = resolveSurfaceParamPair(
    req.paramValues,
    req.surfaceParamW1,
    req.surfaceParamW2
  );
  const delta = req.paramValues['delta'] ?? 1.0;
  const lambda = req.paramValues['lambda'] ?? 0.1;
  const eta = req.paramValues['eta'] ?? 0.08;
  const beta1 = req.paramValues['beta'] ?? 0.9;

  // Resolve target expression for loss fitting (explicit fitLoss -> first visible -> first)
  const targetExpr =
    req.expressions.find((e) => e.fitLoss && e.latex.trim()) ??
    req.expressions.find((e) => e.visible && e.latex.trim()) ??
    req.expressions[0];
  const targetCompiled = targetExpr ? compiledByExprId.get(targetExpr.id) : undefined;

  let effectiveParamBounds:
    | Record<string, { min: number; max: number; domainMode?: ParamDomainMode }>
    | undefined;
  if (targetCompiled?.defaultParamBounds || req.paramBounds) {
    effectiveParamBounds = {
      ...(targetCompiled?.defaultParamBounds ?? {}),
      ...(req.paramBounds ?? {}),
    };
    if (targetCompiled?.defaultParamBounds && req.paramBounds) {
      for (const [k, astB] of Object.entries(targetCompiled.defaultParamBounds)) {
        const reqB = req.paramBounds[k];
        if (!reqB) continue;
        if (reqB.domainMode === 'free') {
          effectiveParamBounds[k] = { ...reqB };
          continue;
        }
        if (reqB.domainMode === 'non_negative') {
          const min = Math.max(0, reqB.min);
          const max =
            astB.max <= 1.0 && astB.min >= -1.0
              ? Math.max(min, Math.min(astB.max, reqB.max))
              : Math.max(min, reqB.max);
          effectiveParamBounds[k] = { min, max, domainMode: 'non_negative' };
          continue;
        }
        if (reqB.domainMode === 'positive') {
          const fallbackPositiveFloor =
            astB.min > 0 ? Math.min(0.01, astB.min) : 0.01;
          const min = reqB.min > 0 ? reqB.min : Math.max(1e-4, fallbackPositiveFloor);
          const max =
            astB.max <= 1.0 && astB.min >= -1.0
              ? Math.max(min, Math.min(astB.max, reqB.max))
              : Math.max(min, reqB.max);
          effectiveParamBounds[k] = { min, max, domainMode: 'positive' };
          continue;
        }
        if (isBoundedDomainParam(k, astB)) {
          const min = Math.max(astB.min, reqB.min);
          const max =
            astB.max <= 1.0
              ? Math.max(min, Math.min(astB.max, reqB.max))
              : Math.max(min, reqB.max);
          effectiveParamBounds[k] = {
            min,
            max,
            domainMode: astB.domainMode,
          };
        }
      }
    }
  }

  let predictor: PredictorModel | undefined;
  if (
    targetCompiled &&
    targetCompiled.valid &&
    targetCompiled.kernel &&
    targetCompiled.isCustomPredictor &&
    (targetCompiled.paramNames?.length ?? 0) > 0
  ) {
    predictor = {
      evalScalar: targetCompiled.kernel.evalScalar,
      paramGradKernels: targetCompiled.paramGradKernels ?? {},
      paramNames: targetCompiled.paramNames ?? [],
      baseParams: req.paramValues,
      paramBounds: effectiveParamBounds,
      w1Key,
      w2Key,
      isCustomPredictor: true,
    };
  }

  const trainEval = evaluateEmpiricalLossAndGrad(
    w1,
    w2,
    packed.trainX,
    packed.trainY,
    req.lossKind,
    delta,
    req.regularizationKind,
    lambda,
    req.subgradConvention,
    predictor
  );

  const testEval =
    packed.testX.length > 0
      ? evaluateEmpiricalLossAndGrad(
          w1,
          w2,
          packed.testX,
          packed.testY,
          req.lossKind,
          delta,
          'none',
          0.0,
          req.subgradConvention,
          predictor
        )
      : { loss: 0, gradW1: 0, gradW2: 0 };

  const { lossGrid, minLoss, maxLoss, vectorField } = computeLossSurfaceAndVectorField(
    packed,
    req.rightViewport,
    req.lossKind,
    delta,
    req.regularizationKind,
    lambda,
    128,
    50,
    predictor
  );

  const trajectories = runOptimizerRace(
    packed,
    req.optimizerRace,
    {
      eta,
      beta1,
      beta2: 0.99,
      epsilon: 1e-8,
      delta,
      lambda,
    },
    req.lossKind,
    req.regularizationKind,
    req.subgradConvention,
    predictor,
    effectiveParamBounds
  );

  let linkedBrushPull: ComputeJobResponse['linkedBrushPull'];
  if (req.hoveredDataPointId) {
    const hoveredPt = req.dataPoints.find((p) => p.id === req.hoveredDataPointId);
    if (hoveredPt) {
      const pull = evaluateSingleSamplePull(
        w1,
        w2,
        hoveredPt,
        req.lossKind,
        delta,
        predictor
      );
      linkedBrushPull = {
        pointId: hoveredPt.id,
        ...pull,
      };
    }
  }

  const computeDurationMs = performance.now() - t0;

  return {
    type: 'FRAME_RESULT',
    seq: req.seq,
    computeDurationMs,
    curves,
    ...(shouldCompute3D ? { math3DPackets } : {}),
    trainLoss: trainEval.loss,
    testLoss: testEval.loss,
    lossGrid,
    minLoss,
    maxLoss,
    vectorField,
    trajectories,
    linkedBrushPull,
  };
}

// Wire Web Worker message listener when running in a Worker context
const isWorkerContext =
  typeof self !== 'undefined' &&
  typeof window === 'undefined' &&
  typeof (self as unknown as Worker).postMessage === 'function';

interface WorkerEndpointScope {
  onmessage: ((event: MessageEvent<ComputeJobRequest>) => void) | null;
  postMessage: (message: ComputeJobResponse, transfer: Transferable[]) => void;
}

if (isWorkerContext) {
  const pool = createDoubleBufferPool();
  const workerSelf = self as unknown as WorkerEndpointScope;

  workerSelf.onmessage = (event: MessageEvent<ComputeJobRequest>) => {
    const req = event.data;
    if (!req || req.type !== 'EVALUATE_FRAME') return;
    const res = executeComputeJob(req);
    const transferables = pool.extractTransferables(res);
    workerSelf.postMessage(res, transferables);
  };
}
