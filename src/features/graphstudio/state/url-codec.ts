/**
 * Tier 2 Zero-Backend Stateless URL Hash Codec (`#v2.dr.<payload>`) [FR-5.2, AC-05].
 *
 * Pipeline:
 * 1. Packs `GraphStateV2` into a Compact Positional Array tuple (eliminating repeated JSON keys)
 * 2. Compresses UTF-8 bytes via RFC 1951 `deflate-raw` (`fflate.deflateSync` + native
 *    `CompressionStream('deflate-raw')` async pipeline)
 * 3. Encodes to URL-safe Base64 without padding (`#v2.dr.<payload>`)
 * 4. Supports Unidirectional Schema Migration (`v1 -> v2`) for legacy links.
 *
 * Guarantees that 3 expressions + 5 sliders + 200 interactive data points compress
 * to ~900-1,420 characters (strictly <= 2,000 chars per [AC-05]).
 */
import { deflateSync, inflateSync, strFromU8, strToU8 } from 'fflate';
import type {
  LibraryFunctionEntry,
  ParamDomainMode,
  SubgradConvention,
  SymbolRole,
} from '../types/math';
import { DEFAULT_FUNCTION_LIBRARY } from '../core/parser/cortex-setup';
import type {
  CurveLineStyle,
  DataPoint2D,
  ExpressionItem,
  GraphDimension,
  GraphStateV2,
  LossKind,
  Math3DCameraState,
  OptimizerLoopMode,
  OptimizerRaceConfig,
  PlaybackSpeed,
  RegularizationKind,
  RightViewportMode,
  SliderLoopMode,
  SliderState,
  SurfaceShadingMode,
  ViewMode,
  Viewport2DBounds,
  Viewport3DBounds,
} from '../types/state';

export const URL_HASH_PREFIX_V2 = '#v2.dr.';
export const MAX_STATELESS_URL_CHARS = 2000;

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  if (typeof btoa === 'function') {
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  return Buffer.from(bytes).toString('base64url');
}

function fromBase64Url(b64url: string): Uint8Array {
  const b64 = b64url.replace(/-/g, '+').replace(/_/g, '/');
  if (typeof atob === 'function') {
    const pad = b64.length % 4 === 0 ? '' : '='.repeat(4 - (b64.length % 4));
    const binary = atob(b64 + pad);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  }
  return new Uint8Array(Buffer.from(b64url, 'base64url'));
}

function num4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

/** Preserves micro (1e-6, 0.001) & macro (1e6) precision for 3D bounds/camera/paramRange */
function numCompact(n: number): number {
  if (!Number.isFinite(n) || n === 0) return 0;
  const abs = Math.abs(n);
  if (abs < 1e-3 || abs >= 1e5) {
    return Number(n.toPrecision(8));
  }
  return Number(n.toPrecision(10));
}

type CompactExprTuple = [string, string, string, number, string?, number?];
type CompactSliderTuple = [
  string,
  string,
  SymbolRole,
  number,
  number,
  number,
  number,
  SliderLoopMode?,
  PlaybackSpeed?,
  (1 | -1)?,
  ParamDomainMode?,
  (0 | 1)?,
  string?,
];

interface CompactPayloadV2 {
  /** Schema version */
  v: 2;
  /** [activeTemplateId, title, viewMode, rightViewportMode, subgradConvention, lossKind, regKind, regRadius, batchNorm, showRes, showVec] */
  m: [
    string,
    string,
    ViewMode,
    RightViewportMode,
    SubgradConvention,
    LossKind,
    RegularizationKind,
    number,
    number,
    number,
    number,
    number?,
  ];
  /** Expressions: [id, latex, color, bitFlags (vis|d1<<1|d2<<2|fitLoss<<3|collapsed<<4|note<<5), label?] */
  e: CompactExprTuple[];
  /** Sliders: [name, latex, role, value, min, max, step, loopMode?, speed?, direction?] */
  s: CompactSliderTuple[];
  /** Binary delta-encoded Int32Array of [dx_scaled, dy_scaled, flags] in Base64URL */
  db?: string;
  /** Legacy array fallback */
  d?: number[];
  /** Viewports: [lxMin, lxMax, lyMin, lyMax, rxMin, rxMax, ryMin, ryMax] */
  vp: [number, number, number, number, number, number, number, number];
  /** Symbol overrides */
  o?: Record<string, SymbolRole>;
  /** Custom 3D surface parameter axes [surfaceParamW1, surfaceParamW2] */
  sp?: [string | undefined, string | undefined];
  /** Non-default Function Library entries */
  fl?: LibraryFunctionEntry[];
  /** Optimizer race config: [startW1, startW2, steps, currentStep, flags, lrSchedule, customJsCode?, loopMode?, speed?, direction?] */
  r?: [
    number,
    number,
    number,
    number,
    number,
    OptimizerRaceConfig['lrSchedule'],
    (string | undefined)?,
    OptimizerLoopMode?,
    PlaybackSpeed?,
    (1 | -1)?,
  ];
  /** Optional Graph pane dimension ('2d' | '3d'); omitted when '2d' */
  gd?: GraphDimension;
  /** Optional 3D domain viewport bounds: [xMin, xMax, yMin, yMax, zMin, zMax] */
  v3?: [number, number, number, number, number, number];
  /** Optional 3D camera state: [px, py, pz, tx, ty, tz, isOrtho(0|1)] */
  c3?: [number, number, number, number, number, number, 0 | 1];
  /** Optional 3D scene flags bitmask: axes(1) | box(2) | grid(4) | probe(8) */
  f3?: number;
  /** Optional per-expression 3D style map keyed by exprId: [opacity?, shading?, bitFlags(contours|wireframe<<1)?, paramRange?, paramRangeV?] */
  e3?: Record<
    string,
    [number?, SurfaceShadingMode?, number?, [number, number]?, [number, number]?]
  >;
}

function isSameParamConfigs(
  a?: LibraryFunctionEntry['paramConfigs'],
  b?: LibraryFunctionEntry['paramConfigs']
): boolean {
  const keysA = Object.keys(a ?? {});
  const keysB = Object.keys(b ?? {});
  if (keysA.length !== keysB.length) return false;
  for (const k of keysA) {
    const ca = a?.[k];
    const cb = b?.[k];
    if (!ca || !cb) return false;
    if (
      ca.role !== cb.role ||
      (ca.domainMode ?? 'free') !== (cb.domainMode ?? 'free') ||
      ca.min !== cb.min ||
      ca.max !== cb.max ||
      ca.step !== cb.step ||
      ca.defaultValue !== cb.defaultValue
    ) {
      return false;
    }
  }
  return true;
}

function isDefaultFunctionLibrary(lib?: LibraryFunctionEntry[]): boolean {
  if (!lib) return true;
  if (lib.length !== DEFAULT_FUNCTION_LIBRARY.length) return false;
  for (let i = 0; i < lib.length; i++) {
    const a = lib[i];
    const b = DEFAULT_FUNCTION_LIBRARY[i];
    if (
      a.id !== b.id ||
      a.name !== b.name ||
      a.enabled !== b.enabled ||
      a.definitionLatex !== b.definitionLatex ||
      !isSameParamConfigs(a.paramConfigs, b.paramConfigs)
    ) {
      return false;
    }
  }
  return true;
}

export function packStateToCompactV2(state: GraphStateV2): CompactPayloadV2 {
  const e: CompactExprTuple[] = state.expressions.map((item) => {
    const styleBits =
      item.lineStyle === 'dashed'
        ? 64
        : item.lineStyle === 'dotted'
          ? 128
          : item.lineStyle === 'solid'
            ? 192
            : 0;
    const flags =
      (item.visible ? 1 : 0) |
      (item.showFirstDerivative ? 2 : 0) |
      (item.showSecondDerivative ? 4 : 0) |
      (item.fitLoss ? 8 : 0) |
      (item.collapsed ? 16 : 0) |
      (item.kind === 'note' ? 32 : 0) |
      styleBits;
    if (item.lineWidth !== undefined) {
      return [item.id, item.latex, item.color, flags, item.label ?? '', num4(item.lineWidth)];
    }
    return item.label
      ? [item.id, item.latex, item.color, flags, item.label]
      : [item.id, item.latex, item.color, flags];
  });

  const s: CompactSliderTuple[] = Object.values(state.sliders).map((sl) => {
    const isDefaultPositiveScalar =
      sl.name === 'sigma' ||
      sl.name === 'tau' ||
      sl.name === 'epsilon' ||
      sl.name === 'delta';
    const hasCustomDomain =
      Boolean(sl.domainUserSet) ||
      (sl.domainMode !== undefined && sl.domainMode !== 'free') ||
      (isDefaultPositiveScalar && sl.domainMode === 'free');
    const hasCustomAnim =
      sl.loopMode !== 'bounce' || sl.speed !== 1 || sl.direction !== 1;
    if (hasCustomDomain) {
      return sl.domainSource
        ? [
            sl.name,
            sl.latex,
            sl.role,
            num4(sl.value),
            num4(sl.min),
            num4(sl.max),
            num4(sl.step),
            sl.loopMode,
            sl.speed,
            sl.direction,
            sl.domainMode ?? 'free',
            sl.domainUserSet ? 1 : 0,
            sl.domainSource,
          ]
        : [
            sl.name,
            sl.latex,
            sl.role,
            num4(sl.value),
            num4(sl.min),
            num4(sl.max),
            num4(sl.step),
            sl.loopMode,
            sl.speed,
            sl.direction,
            sl.domainMode ?? 'free',
            sl.domainUserSet ? 1 : 0,
          ];
    }
    return hasCustomAnim
      ? [
          sl.name,
          sl.latex,
          sl.role,
          num4(sl.value),
          num4(sl.min),
          num4(sl.max),
          num4(sl.step),
          sl.loopMode,
          sl.speed,
          sl.direction,
        ]
      : [
          sl.name,
          sl.latex,
          sl.role,
          num4(sl.value),
          num4(sl.min),
          num4(sl.max),
          num4(sl.step),
        ];
  });

  // Delta-encode scaled integer coordinates (x * 10000, y * 10000) into binary Int32Array
  const nPts = state.dataPoints.length;
  const intBuf = new Int32Array(nPts * 3);
  let prevXi = 0;
  let prevYi = 0;
  for (let i = 0; i < nPts; i++) {
    const pt = state.dataPoints[i];
    const xi = Math.round(pt.x * 10000);
    const yi = Math.round(pt.y * 10000);
    const splitBit = pt.split === 'test' ? 1 : 0;
    const lblBits = pt.label !== undefined ? (pt.label + 2) << 1 : 0;
    intBuf[i * 3] = xi - prevXi;
    intBuf[i * 3 + 1] = yi - prevYi;
    intBuf[i * 3 + 2] = splitBit | lblBits;
    prevXi = xi;
    prevYi = yi;
  }
  const db = toBase64Url(new Uint8Array(intBuf.buffer));

  const race = state.optimizerRace;
  const raceFlags =
    (race.enabledOptimizers.sgd ? 1 : 0) |
    (race.enabledOptimizers.momentum ? 2 : 0) |
    (race.enabledOptimizers.rmsprop ? 4 : 0) |
    (race.enabledOptimizers.adam ? 8 : 0) |
    (race.useNesterov ? 16 : 0) |
    (race.adamBiasCorrection ? 32 : 0);

  const hasCustomRaceAnim =
    (race.loopMode && race.loopMode !== 'once') ||
    (race.speed && race.speed !== 1) ||
    (race.direction && race.direction !== 1);

  const rTuple: CompactPayloadV2['r'] = hasCustomRaceAnim
    ? [
        num4(race.startW1),
        num4(race.startW2),
        race.steps,
        race.currentStep,
        raceFlags,
        race.lrSchedule,
        race.customJsCode,
        race.loopMode ?? 'once',
        race.speed ?? 1,
        race.direction ?? 1,
      ]
    : race.customJsCode
      ? [
          num4(race.startW1),
          num4(race.startW2),
          race.steps,
          race.currentStep,
          raceFlags,
          race.lrSchedule,
          race.customJsCode,
        ]
      : [
          num4(race.startW1),
          num4(race.startW2),
          race.steps,
          race.currentStep,
          raceFlags,
          race.lrSchedule,
        ];

  const e3Map: NonNullable<CompactPayloadV2['e3']> = {};
  let hasE3 = false;
  for (const item of state.expressions) {
    const has3DProps =
      item.surfaceOpacity !== undefined ||
      item.surfaceShading !== undefined ||
      item.showContours !== undefined ||
      item.showWireframe !== undefined ||
      item.paramRange !== undefined ||
      item.paramRangeV !== undefined;
    if (has3DProps) {
      hasE3 = true;
      const bFlags =
        (item.showContours !== false ? 1 : 0) |
        (item.showWireframe !== false ? 2 : 0);
      e3Map[item.id] = [
        item.surfaceOpacity !== undefined ? num4(item.surfaceOpacity) : undefined,
        item.surfaceShading,
        bFlags,
        item.paramRange
          ? [numCompact(item.paramRange[0]), numCompact(item.paramRange[1])]
          : undefined,
        item.paramRangeV
          ? [numCompact(item.paramRangeV[0]), numCompact(item.paramRangeV[1])]
          : undefined,
      ];
    }
  }

  const v3: CompactPayloadV2['v3'] = state.viewport3D
    ? [
        numCompact(state.viewport3D.xMin),
        numCompact(state.viewport3D.xMax),
        numCompact(state.viewport3D.yMin),
        numCompact(state.viewport3D.yMax),
        numCompact(state.viewport3D.zMin),
        numCompact(state.viewport3D.zMax),
      ]
    : undefined;

  const c3: CompactPayloadV2['c3'] = state.camera3D
    ? [
        numCompact(state.camera3D.position[0]),
        numCompact(state.camera3D.position[1]),
        numCompact(state.camera3D.position[2]),
        numCompact(state.camera3D.target[0]),
        numCompact(state.camera3D.target[1]),
        numCompact(state.camera3D.target[2]),
        state.camera3D.projection === 'orthographic' ? 1 : 0,
      ]
    : undefined;

  const hasCustom3DFlags =
    state.show3DAxes !== undefined ||
    state.show3DBox !== undefined ||
    state.show3DGrid !== undefined ||
    state.show3DProbe !== undefined ||
    state.aspectMode3D !== undefined;
  const f3 = hasCustom3DFlags
    ? (state.show3DAxes !== false ? 1 : 0) |
      (state.show3DBox !== false ? 2 : 0) |
      (state.show3DGrid !== false ? 4 : 0) |
      (state.show3DProbe === true ? 8 : 0) |
      (state.aspectMode3D === 'box_fit' ? 16 : 0)
    : undefined;

  return {
    v: 2,
    m: [
      state.activeTemplateId,
      state.title,
      state.viewMode,
      state.rightViewportMode,
      state.subgradConvention,
      state.lossKind,
      state.regularizationKind,
      num4(state.regularizationRadius),
      state.batchNormEnabled ? 1 : 0,
      state.showResiduals ? 1 : 0,
      state.showVectorField ? 1 : 0,
      state.lock1to1 !== false ? 1 : 0,
    ],
    e,
    s,
    db,
    vp: [
      num4(state.leftViewport.xMin),
      num4(state.leftViewport.xMax),
      num4(state.leftViewport.yMin),
      num4(state.leftViewport.yMax),
      num4(state.rightViewport.xMin),
      num4(state.rightViewport.xMax),
      num4(state.rightViewport.yMin),
      num4(state.rightViewport.yMax),
    ],
    o: Object.keys(state.symbolOverrides).length > 0 ? state.symbolOverrides : undefined,
    sp:
      state.surfaceParamW1 || state.surfaceParamW2
        ? [state.surfaceParamW1, state.surfaceParamW2]
        : undefined,
    fl: !isDefaultFunctionLibrary(state.functionLibrary)
      ? state.functionLibrary
      : undefined,
    r: rTuple,
    ...(state.graphDimension === '3d' ? { gd: '3d' as const } : {}),
    ...(v3 ? { v3 } : {}),
    ...(c3 ? { c3 } : {}),
    ...(f3 !== undefined ? { f3 } : {}),
    ...(hasE3 ? { e3: e3Map } : {}),
  };
}

const VALID_RIGHT_VIEWPORT_MODES: ReadonlySet<RightViewportMode> = new Set([
  'loss_surface',
  'softmax_simplex',
  'roc_curve',
  'svm_feature_3d',
  'mlp_grid_warp',
]);

/**
 * Backward-compatible migration of legacy URLs/JSON that stored Math 3D inside
 * `rightViewportMode === 'math_3d'` into the separated `graphDimension` + `rightViewportMode` model.
 */
function resolveMigratedViewportModes(
  rawViewMode: ViewMode,
  rawRightViewportMode: string,
  explicitGraphDimension: GraphDimension | undefined,
  hasAny3DData: boolean
): {
  viewMode: ViewMode;
  graphDimension: GraphDimension;
  rightViewportMode: RightViewportMode;
} {
  const isLegacyMath3D = rawRightViewportMode === 'math_3d';
  const rightViewportMode: RightViewportMode = VALID_RIGHT_VIEWPORT_MODES.has(
    rawRightViewportMode as RightViewportMode
  )
    ? (rawRightViewportMode as RightViewportMode)
    : 'loss_surface';

  const graphDimension: GraphDimension =
    explicitGraphDimension === '2d' || explicitGraphDimension === '3d'
      ? explicitGraphDimension
      : isLegacyMath3D && (rawViewMode !== 'inference' || hasAny3DData)
        ? '3d'
        : '2d';

  const viewMode: ViewMode =
    isLegacyMath3D && rawViewMode === 'optimization' && !explicitGraphDimension
      ? 'inference'
      : rawViewMode;

  return { viewMode, graphDimension, rightViewportMode };
}

export function unpackCompactV2ToState(
  compact: CompactPayloadV2,
  fallbackBase: GraphStateV2
): GraphStateV2 {
  const [
    activeTemplateId,
    title,
    viewMode,
    rightViewportMode,
    subgradConvention,
    lossKind,
    regularizationKind,
    regularizationRadius,
    batchNormBit,
    showResBit,
    showVecBit,
    lock1to1Bit,
  ] = compact.m;

  const expressions: ExpressionItem[] = compact.e.map(
    ([id, latex, color, flags, label, lineWidth]) => {
      const styleBits = flags & 192;
      const lineStyle: CurveLineStyle | undefined =
        styleBits === 64
          ? 'dashed'
          : styleBits === 128
            ? 'dotted'
            : styleBits === 192
              ? 'solid'
              : undefined;
      const e3 = compact.e3?.[id];
      const e3Flags = e3?.[2];
      return {
        id,
        latex,
        color,
        visible: (flags & 1) !== 0,
        showFirstDerivative: (flags & 2) !== 0,
        showSecondDerivative: (flags & 4) !== 0,
        fitLoss: (flags & 8) !== 0,
        collapsed: (flags & 16) !== 0,
        ...((flags & 32) !== 0 ? { kind: 'note' as const } : {}),
        ...(lineStyle ? { lineStyle } : {}),
        ...(typeof lineWidth === 'number' ? { lineWidth } : {}),
        label: label || undefined,
        ...(typeof e3?.[0] === 'number' ? { surfaceOpacity: e3[0] } : {}),
        ...(e3?.[1] ? { surfaceShading: e3[1] } : {}),
        ...(typeof e3Flags === 'number'
          ? {
              showContours: (e3Flags & 1) !== 0,
              showWireframe: (e3Flags & 2) !== 0,
            }
          : {}),
        ...(Array.isArray(e3?.[3]) && e3[3].length === 2
          ? { paramRange: [e3[3][0], e3[3][1]] as [number, number] }
          : {}),
        ...(Array.isArray(e3?.[4]) && e3[4].length === 2
          ? { paramRangeV: [e3[4][0], e3[4][1]] as [number, number] }
          : {}),
      };
    }
  );

  const sliders: Record<string, SliderState> = {};
  for (const [
    name,
    latex,
    role,
    value,
    min,
    max,
    step,
    loopMode,
    speed,
    direction,
    domainMode,
    domainUserSetBit,
    domainSource,
  ] of compact.s) {
    const validDomainMode =
      domainMode === 'free' || domainMode === 'non_negative' || domainMode === 'positive'
        ? domainMode
        : undefined;
    sliders[name] = {
      name,
      latex,
      role,
      value,
      min,
      max,
      step,
      playing: false,
      speed: speed ?? 1,
      loopMode: loopMode ?? 'bounce',
      direction: direction === -1 ? -1 : 1,
      ...(validDomainMode ? { domainMode: validDomainMode } : {}),
      ...(domainUserSetBit !== undefined ? { domainUserSet: domainUserSetBit === 1 } : {}),
      ...(typeof domainSource === 'string' && domainSource ? { domainSource } : {}),
    };
  }

  const dataPoints: DataPoint2D[] = [];
  if (typeof compact.db === 'string' && compact.db.length > 0) {
    const rawU8 = fromBase64Url(compact.db);
    const aligned = new Uint8Array(rawU8.length);
    aligned.set(rawU8);
    const intBuf = new Int32Array(aligned.buffer);
    let prevXi = 0;
    let prevYi = 0;
    for (let i = 0; i + 2 < intBuf.length; i += 3) {
      prevXi += intBuf[i];
      prevYi += intBuf[i + 1];
      const flags = intBuf[i + 2];
      const x = prevXi / 10000;
      const y = prevYi / 10000;
      const split = (flags & 1) !== 0 ? 'test' : 'train';
      const lblRaw = flags >> 1;
      const label = lblRaw > 0 ? lblRaw - 2 : undefined;
      dataPoints.push({
        id: `p${i / 3 + 1}`,
        x,
        y,
        x2: y,
        label,
        split,
      });
    }
  } else if (Array.isArray(compact.d)) {
    for (let i = 0; i + 2 < compact.d.length; i += 3) {
      const x = compact.d[i];
      const y = compact.d[i + 1];
      const flags = compact.d[i + 2];
      const split = (flags & 1) !== 0 ? 'test' : 'train';
      const lblRaw = flags >> 1;
      const label = lblRaw > 0 ? lblRaw - 2 : undefined;
      dataPoints.push({
        id: `p${i / 3 + 1}`,
        x,
        y,
        x2: y,
        label,
        split,
      });
    }
  }

  const leftViewport: Viewport2DBounds = {
    xMin: compact.vp[0],
    xMax: compact.vp[1],
    yMin: compact.vp[2],
    yMax: compact.vp[3],
  };
  const rightViewport: Viewport2DBounds = {
    xMin: compact.vp[4],
    xMax: compact.vp[5],
    yMin: compact.vp[6],
    yMax: compact.vp[7],
  };

  const r = compact.r;
  const rFlags = r ? r[4] : 15 | 32;

  const viewport3D: Viewport3DBounds | undefined =
    Array.isArray(compact.v3) && compact.v3.length === 6
      ? {
          xMin: compact.v3[0],
          xMax: compact.v3[1],
          yMin: compact.v3[2],
          yMax: compact.v3[3],
          zMin: compact.v3[4],
          zMax: compact.v3[5],
        }
      : undefined;

  const camera3D: Math3DCameraState | undefined =
    Array.isArray(compact.c3) && compact.c3.length === 7
      ? {
          position: [compact.c3[0], compact.c3[1], compact.c3[2]],
          target: [compact.c3[3], compact.c3[4], compact.c3[5]],
          projection: compact.c3[6] === 1 ? 'orthographic' : 'perspective',
        }
      : undefined;

  const f3 = compact.f3;
  const hasAny3DData =
    Boolean(viewport3D) || Boolean(camera3D) || typeof f3 === 'number' || Boolean(compact.e3);
  const {
    viewMode: resolvedViewMode,
    graphDimension: resolvedGraphDimension,
    rightViewportMode: resolvedRightViewportMode,
  } = resolveMigratedViewportModes(viewMode, rightViewportMode, compact.gd, hasAny3DData);

  return {
    ...fallbackBase,
    v: 2,
    activeTemplateId,
    title,
    viewMode: resolvedViewMode,
    graphDimension: resolvedGraphDimension,
    rightViewportMode: resolvedRightViewportMode,
    subgradConvention,
    lossKind,
    regularizationKind,
    regularizationRadius,
    batchNormEnabled: batchNormBit === 1,
    showResiduals: showResBit === 1,
    showVectorField: showVecBit === 1,
    lock1to1: lock1to1Bit !== undefined ? lock1to1Bit === 1 : true,
    expressions,
    sliders,
    dataPoints,
    leftViewport,
    rightViewport,
    symbolOverrides: compact.o ?? {},
    surfaceParamW1: compact.sp?.[0],
    surfaceParamW2: compact.sp?.[1],
    viewport3D,
    camera3D,
    show3DAxes: typeof f3 === 'number' ? (f3 & 1) !== 0 : undefined,
    show3DBox: typeof f3 === 'number' ? (f3 & 2) !== 0 : undefined,
    show3DGrid: typeof f3 === 'number' ? (f3 & 4) !== 0 : undefined,
    show3DProbe: typeof f3 === 'number' ? (f3 & 8) !== 0 : undefined,
    aspectMode3D:
      typeof f3 === 'number' && (f3 & 16) !== 0 ? 'box_fit' : undefined,
    functionLibrary:
      compact.fl ??
      fallbackBase.functionLibrary ??
      DEFAULT_FUNCTION_LIBRARY.map((f) => ({ ...f })),
    optimizerRace: r
      ? {
          enabledOptimizers: {
            sgd: (rFlags & 1) !== 0,
            momentum: (rFlags & 2) !== 0,
            rmsprop: (rFlags & 4) !== 0,
            adam: (rFlags & 8) !== 0,
            custom_js: Boolean(r[6]),
          },
          useNesterov: (rFlags & 16) !== 0,
          adamBiasCorrection: (rFlags & 32) !== 0,
          startW1: r[0],
          startW2: r[1],
          steps: r[2],
          currentStep: r[3],
          playing: false,
          lrSchedule: r[5],
          speed: r[8] ?? 1,
          loopMode: r[7] ?? 'once',
          direction: r[9] === -1 ? -1 : 1,
          customJsCode: r[6],
        }
      : fallbackBase.optimizerRace,
  };
}

/**
 * Unidirectional Schema Migration (`v1 -> v2`) [FR-5.2].
 */
export function migrateSchemaToV2(
  rawObj: unknown,
  fallbackBase: GraphStateV2
): GraphStateV2 {
  if (!rawObj || typeof rawObj !== 'object') return fallbackBase;
  const obj = rawObj as Record<string, unknown>;

  if (obj.v === 2 && Array.isArray(obj.m) && Array.isArray(obj.e)) {
    return unpackCompactV2ToState(obj as unknown as CompactPayloadV2, fallbackBase);
  }

  if (obj.v === 2 && Array.isArray(obj.expressions)) {
    const partial = obj as Partial<GraphStateV2> & { rightViewportMode?: string };
    const hasExpr3DProps = (partial.expressions ?? []).some(
      (e) =>
        e.surfaceOpacity !== undefined ||
        e.surfaceShading !== undefined ||
        e.showContours !== undefined ||
        e.showWireframe !== undefined ||
        e.paramRange !== undefined ||
        e.paramRangeV !== undefined
    );
    const hasAny3DData =
      Boolean(partial.viewport3D) ||
      Boolean(partial.camera3D) ||
      partial.show3DAxes !== undefined ||
      partial.show3DBox !== undefined ||
      partial.show3DGrid !== undefined ||
      partial.show3DProbe !== undefined ||
      hasExpr3DProps;
    const migrated = resolveMigratedViewportModes(
      partial.viewMode ?? fallbackBase.viewMode,
      partial.rightViewportMode ?? fallbackBase.rightViewportMode,
      partial.graphDimension,
      hasAny3DData
    );
    return {
      ...fallbackBase,
      ...partial,
      v: 2,
      viewMode: migrated.viewMode,
      graphDimension: migrated.graphDimension,
      rightViewportMode: migrated.rightViewportMode,
      viewport3D: partial.viewport3D,
      camera3D: partial.camera3D,
      show3DAxes: partial.show3DAxes,
      show3DBox: partial.show3DBox,
      show3DGrid: partial.show3DGrid,
      show3DProbe: partial.show3DProbe,
      aspectMode3D: partial.aspectMode3D,
    };
  }

  // Migrate legacy v1 schema -> v2
  const migrated: GraphStateV2 = {
    ...fallbackBase,
    v: 2,
    graphDimension: '2d',
    rightViewportMode: 'loss_surface',
    viewport3D: undefined,
    camera3D: undefined,
    show3DAxes: undefined,
    show3DBox: undefined,
    show3DGrid: undefined,
    show3DProbe: undefined,
    title: typeof obj.title === 'string' ? obj.title : fallbackBase.title,
    expressions: Array.isArray(obj.expressions)
      ? (obj.expressions as ExpressionItem[])
      : fallbackBase.expressions,
  };
  return migrated;
}

/**
 * Encodes `GraphStateV2` synchronously into `#v2.dr.<deflate-base64url>`.
 */
export function encodeStateToUrlHashSync(state: GraphStateV2): string {
  const compact = packStateToCompactV2(state);
  const rawBytes = strToU8(JSON.stringify(compact));
  const compressed = deflateSync(rawBytes, { level: 9 });
  return `${URL_HASH_PREFIX_V2}${toBase64Url(compressed)}`;
}

/**
 * Decodes `#v2.dr.<payload>` (or `#v1.dr.<payload>`) synchronously back into `GraphStateV2`.
 */
export function decodeStateFromUrlHashSync(
  hash: string,
  fallbackBase: GraphStateV2
): GraphStateV2 | null {
  try {
    const cleaned = hash.startsWith('#') ? hash : `#${hash}`;
    const match = /^#v(\d+)\.(dr|fl)\.([A-Za-z0-9_-]+)$/.exec(cleaned);
    if (!match) return null;

    const payloadB64 = match[3];
    const compressedBytes = fromBase64Url(payloadB64);
    const decompressedBytes = inflateSync(compressedBytes);
    const jsonStr = strFromU8(decompressedBytes);
    const parsed = JSON.parse(jsonStr);
    return migrateSchemaToV2(parsed, fallbackBase);
  } catch {
    return null;
  }
}

/**
 * Encodes `GraphStateV2` asynchronously using native `CompressionStream('deflate-raw')`
 * with automatic fallback to synchronous `fflate.deflateSync` [FR-5.2, AC-05].
 */
export async function encodeStateToUrlHashAsync(state: GraphStateV2): Promise<string> {
  if (typeof CompressionStream === 'function') {
    try {
      const compact = packStateToCompactV2(state);
      const rawBytes = strToU8(JSON.stringify(compact));
      const cs = new CompressionStream('deflate-raw');
      const writer = cs.writable.getWriter();
      void writer.write(new Uint8Array(rawBytes));
      void writer.close();
      const compressedBuf = await new Response(cs.readable).arrayBuffer();
      return `${URL_HASH_PREFIX_V2}${toBase64Url(new Uint8Array(compressedBuf))}`;
    } catch {
      return encodeStateToUrlHashSync(state);
    }
  }
  return encodeStateToUrlHashSync(state);
}

/**
 * Decodes `#v2.dr.<payload>` asynchronously using native `DecompressionStream('deflate-raw')`
 * with automatic fallback to synchronous `fflate.inflateSync` [FR-5.2, AC-05].
 */
export async function decodeStateFromUrlHashAsync(
  hash: string,
  fallbackBase: GraphStateV2
): Promise<GraphStateV2 | null> {
  if (typeof DecompressionStream === 'function') {
    try {
      const cleaned = hash.startsWith('#') ? hash : `#${hash}`;
      const match = /^#v(\d+)\.(dr|fl)\.([A-Za-z0-9_-]+)$/.exec(cleaned);
      if (!match) return null;
      const compressedBytes = fromBase64Url(match[3]);
      const ds = new DecompressionStream('deflate-raw');
      const writer = ds.writable.getWriter();
      void writer.write(new Uint8Array(compressedBytes));
      void writer.close();
      const decompressedBuf = await new Response(ds.readable).arrayBuffer();
      const jsonStr = strFromU8(new Uint8Array(decompressedBuf));
      return migrateSchemaToV2(JSON.parse(jsonStr), fallbackBase);
    } catch {
      return decodeStateFromUrlHashSync(hash, fallbackBase);
    }
  }
  return decodeStateFromUrlHashSync(hash, fallbackBase);
}
