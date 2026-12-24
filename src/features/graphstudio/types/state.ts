import type {
  SymbolRole,
  SubgradConvention,
  PointOfInterest,
  LibraryFunctionEntry,
  LibraryParamConfig,
  ParamDomainMode,
} from './math';
export type {
  SubgradConvention,
  LibraryFunctionEntry,
  LibraryParamConfig,
  ParamDomainMode,
};

/** Three primary view modes in [FR-1.4] */
export type ViewMode = 'inference' | 'optimization' | 'dual';

/** Graph pane dimension mode (Left Viewport): 2D Canvas + Whiteboard vs 3D Math Viewport */
export type GraphDimension = '2d' | '3d';

/** Two high-level workspace perspectives: General Math/Graphing vs ML/Optimization Lab */
export type WorkspaceMode = 'math' | 'ml';

/** Interactive Whiteboard / Freehand Annotation tool on the 2D Graph Canvas */
export type WhiteboardTool = 'cursor' | 'pen' | 'highlighter' | 'eraser';

export interface WhiteboardStroke {
  id: string;
  tool: 'pen' | 'highlighter';
  color: string;
  width: number;
  /** World-space points (wx, wy) so annotations pan and zoom with the graph */
  points: { x: number; y: number }[];
}

/** Mobile responsive active tab (< 1024px) */
export type MobileTabMode = 'data' | 'loss' | 'split';

/** Specialized Right Viewport modes for Optimization & ML templates */
export type RightViewportMode =
  | 'loss_surface'
  | 'softmax_simplex'
  | 'roc_curve'
  | 'svm_feature_3d'
  | 'mlp_grid_warp';

export type SurfaceShadingMode = 'solid' | 'heightmap' | 'wireframe';

export type Math3DAspectMode = 'equal' | 'box_fit';

export interface Viewport3DBounds {
  xMin: number;
  xMax: number;
  yMin: number;
  yMax: number;
  zMin: number;
  zMax: number;
}

export interface Math3DCameraState {
  /** Camera position in Math Z-up coordinates [x, y, z] */
  position: [number, number, number];
  /** Orbit target in Math Z-up coordinates [x, y, z] */
  target: [number, number, number];
  projection: 'perspective' | 'orthographic';
}

export interface Math3DProbeState {
  exprId: string;
  label?: string;
  color: string;
  /** Probed 3D object kind */
  targetKind?: 'surface' | 'curve' | 'point' | 'vector';
  /** Point in Math Z-up coordinates */
  x: number;
  y: number;
  z: number;
  /** Unit normal in Math Z-up coordinates */
  nx: number;
  ny: number;
  nz: number;
  /** Partial derivatives for explicit surfaces z = f(x, y) */
  dzdx?: number;
  dzdy?: number;
  /** Nearest curve parameter t for parametric 3D curves (or x for lifted 2D curves) */
  paramT?: number;
  /** Tangent vector r'(t) in Math Z-up coordinates */
  tangent?: [number, number, number];
  /** Speed |r'(t)| (or vector magnitude) */
  speed?: number;
}

/** URL Hash routing session state machine to prevent overwriting E2EE / Gallery links */
export type HashSessionMode = 'local_url' | 'cloud_e2ee' | 'public_gallery';

/** Built-in loss function types for Dual-Space ML Simulation [FR-4.1, FR-4.3] */
export type LossKind =
  | 'mse'
  | 'mae'
  | 'huber'
  | 'bce'
  | 'hinge'
  | 'gaussian_nll'
  | 'kl_div'
  | 'reverse_kl_div'
  | 'rastrigin';

/** Regularization geometry mode [FR-4.3] */
export type RegularizationKind = 'none' | 'l1' | 'l2';

/** Optimizer algorithm identifiers [FR-4.2] */
export type OptimizerId = 'sgd' | 'momentum' | 'rmsprop' | 'adam' | 'custom_js';

export type CurveLineStyle = 'solid' | 'dashed' | 'dotted';

export interface ExpressionItem {
  id: string;
  latex: string;
  color: string;
  visible: boolean;
  showFirstDerivative: boolean;
  showSecondDerivative: boolean;
  /** Optional primary curve stroke dash style: 'solid' (default), 'dashed', or 'dotted' */
  lineStyle?: CurveLineStyle;
  /** Optional primary curve stroke width in px (default: 2.6; e.g. 1.6 thin, 2.6 normal, 4.2 bold) */
  lineWidth?: number;
  /** Optional human-readable label for template curves */
  label?: string;
  /** Whether this expression is the active predictor / objective for Loss & 3D Optimization */
  fitLoss?: boolean;
  /** Whether the expression card details are collapsed in the sidebar */
  collapsed?: boolean;
  /**
   * Row kind. `'note'` rows are display-only KaTeX (e.g. constraints or tensor notation pasted from
   * papers) and are never parsed into sliders, sent to the compute worker, or used as fit targets.
   * Absent means `'plot'` so persisted states from older versions keep their meaning.
   */
  kind?: ExpressionKind;
  /** Optional 3D surface opacity in [0.1, 1.0] (default: 0.85) */
  surfaceOpacity?: number;
  /** Optional 3D surface shading mode ('solid' | 'heightmap' | 'wireframe') */
  surfaceShading?: SurfaceShadingMode;
  /** Optional 3D contour lines overlay toggle (default: true) */
  showContours?: boolean;
  /** Optional 3D surface grid/wireframe overlay toggle (default: true) */
  showWireframe?: boolean;
  /** Optional primary parameter range [tMin, tMax] or [uMin, uMax] for parametric curves/surfaces */
  paramRange?: [number, number];
  /** Optional secondary parameter range [vMin, vMax] for parametric surfaces */
  paramRangeV?: [number, number];
}

export type ExpressionKind = 'plot' | 'note';

export type PlaybackSpeed = 0.25 | 0.5 | 1 | 2 | 4;

export type SliderLoopMode = 'bounce' | 'wrap' | 'wrap_reverse' | 'once';

export type OptimizerLoopMode = 'once' | 'loop' | 'bounce';

export interface SliderState {
  name: string;
  latex: string;
  role: SymbolRole;
  value: number;
  min: number;
  max: number;
  step: number;
  playing: boolean;
  speed: PlaybackSpeed;
  loopMode: SliderLoopMode;
  direction: 1 | -1;
  /** Explicit domain constraint ('free' | 'non_negative' | 'positive') */
  domainMode?: ParamDomainMode;
  /** Transparent origin of domain constraint (e.g. 'Attention', 'T-07', 'user') */
  domainSource?: string;
  /** True when the user explicitly toggled/unlocked domainMode on this slider */
  domainUserSet?: boolean;
}

export interface DataPoint2D {
  id: string;
  x: number;
  y: number;
  /** Second feature x_2 for 2D classification templates (T-13, T-14, T-15) */
  x2?: number;
  /** Class label (0 or 1, or -1 / +1 for SVM) */
  label?: number;
  split: 'train' | 'test';
}

export interface Viewport2DBounds {
  xMin: number;
  xMax: number;
  yMin: number;
  yMax: number;
}

export interface OptimizerTrajectoryStep {
  step: number;
  w1: number;
  w2: number;
  loss: number;
  gradW1: number;
  gradW2: number;
  /** Velocity / 1st moment vector (for Momentum/NAG & Adam comet tail) */
  velW1: number;
  velW2: number;
  /** 2nd moment / adaptive scale (for RMSProp & Adam halo) */
  cacheW1: number;
  cacheW2: number;
  /** Lookahead probe coordinate for Nesterov Accelerated Gradient */
  nagLookaheadW1?: number;
  nagLookaheadW2?: number;
  /** Full multi-parameter snapshot across all optimized Param symbols at this step */
  params?: Record<string, number>;
  diverged: boolean;
}

export interface OptimizerRaceConfig {
  enabledOptimizers: Record<OptimizerId, boolean>;
  useNesterov: boolean;
  adamBiasCorrection: boolean;
  startW1: number;
  startW2: number;
  steps: number;
  currentStep: number;
  playing: boolean;
  lrSchedule: 'constant' | 'cosine_warm_restart' | 'catapult';
  speed?: PlaybackSpeed;
  loopMode?: OptimizerLoopMode;
  direction?: 1 | -1;
  customJsCode?: string;
}

export interface GraphStateV2 {
  v: 2;
  activeTemplateId: string;
  title: string;
  viewMode: ViewMode;
  graphDimension: GraphDimension;
  rightViewportMode: RightViewportMode;
  subgradConvention: SubgradConvention;
  expressions: ExpressionItem[];
  symbolOverrides: Record<string, SymbolRole>;
  sliders: Record<string, SliderState>;
  dataPoints: DataPoint2D[];
  lossKind: LossKind;
  regularizationKind: RegularizationKind;
  regularizationRadius: number;
  batchNormEnabled: boolean;
  showResiduals: boolean;
  showVectorField: boolean;
  /** Lock 1:1 square aspect ratio: prevents grid distortion when resizing canvas */
  lock1to1?: boolean;
  surface3DOrbitPitch: number;
  surface3DOrbitYaw: number;
  surface3DZScale: number;
  /** Optional explicit parameter symbol mapped to 3D Loss Surface horizontal axis w1 */
  surfaceParamW1?: string;
  /** Optional explicit parameter symbol mapped to 3D Loss Surface vertical axis w2 */
  surfaceParamW2?: string;
  /** User-configurable library of pure mathematical & ML function definitions (toggleable ON/OFF) */
  functionLibrary?: LibraryFunctionEntry[];
  leftViewport: Viewport2DBounds;
  rightViewport: Viewport2DBounds;
  optimizerRace: OptimizerRaceConfig;
  probeX: number | null;
  hoveredDataPointId: string | null;
  /** Math 3D domain bounding box (default: [-5, 5]^3) */
  viewport3D?: Viewport3DBounds;
  /** Math 3D camera state (Math Z-up convention) */
  camera3D?: Math3DCameraState;
  /** Show 3D coordinate axes + tick labels (default: true) */
  show3DAxes?: boolean;
  /** Show 3D bounding box wireframe (default: true) */
  show3DBox?: boolean;
  /** Show z = 0 reference grid plane (default: true) */
  show3DGrid?: boolean;
  /** Enable interactive 3D raycast surface probe & tangent plane (default: false) */
  show3DProbe?: boolean;
  /** 3D aspect ratio mode: 'equal' (true metric scale) or 'box_fit' (fill normalized cube) */
  aspectMode3D?: Math3DAspectMode;
}

/** Computed geometry packet returned from Worker to Main Thread */
export interface CurveRenderPacket {
  exprId: string;
  label?: string;
  color: string;
  visible: boolean;
  lineStyle?: CurveLineStyle;
  lineWidth?: number;
  primaryVar?: string;
  /** Interleaved [x0, y0, x1, y1, ...] with NaN, NaN breaks */
  primaryPoints: Float64Array;
  firstDerivPoints?: Float64Array;
  secondDerivPoints?: Float64Array;
  firstDerivFormulaLatex?: string;
  secondDerivFormulaLatex?: string;
  pois: PointOfInterest[];
  errorMessage?: string;
}

/** 3D Surface mesh packet (explicit z=f(x,y), parametric (x,y,z)(u,v), or implicit F(x,y,z)=0) */
export interface Math3DSurfacePacket {
  kind: 'surface';
  exprId: string;
  label?: string;
  color: string;
  visible: boolean;
  opacity: number;
  shading: SurfaceShadingMode;
  showContours: boolean;
  showWireframe: boolean;
  /** Flat [x, y, z, ...] vertices in Math Z-up coordinates */
  positions: Float32Array;
  /** Flat [nx, ny, nz, ...] unit normals in Math Z-up coordinates */
  normals: Float32Array;
  /** Triangle indices */
  indices: Uint32Array;
  /** Optional parametric/grid UV coordinates [u, v, ...] for crisp fwidth() grid lines */
  uvs?: Float32Array;
  /** Optional Float64 CPU origin offset [ox, oy, oz] subtracted before storing Float32 positions */
  originOffset?: [number, number, number];
  zMin: number;
  zMax: number;
  /** Symbolic partial derivative ∂z/∂x LaTeX (explicit surfaces) */
  partialDxLatex?: string;
  /** Symbolic partial derivative ∂z/∂y LaTeX (explicit surfaces) */
  partialDyLatex?: string;
  /** True when the source expression is an explicit z = f(x, y) surface */
  isExplicit?: boolean;
  errorMessage?: string;
}

/** 3D Curve polyline packet (parametric 3D curves or 2D curves lifted onto z = 0) */
export interface Math3DCurvePacket {
  kind: 'curve';
  exprId: string;
  label?: string;
  color: string;
  visible: boolean;
  lineWidth: number;
  lineStyle?: CurveLineStyle;
  /** Interleaved [x, y, z, ...] in Math Z-up coordinates (shifted by originOffset) with NaN, NaN, NaN breaks */
  positions: Float32Array;
  /** Optional Float64 CPU origin offset [ox, oy, oz] subtracted before storing Float32 positions */
  originOffset?: [number, number, number];
  /** Optional parallel parameter values [t0, t1, ...] aligned with vertices (NaN on breaks) */
  paramValues?: Float32Array;
  /** Optional parallel tangent vectors [dx0, dy0, dz0, ...] in Math Z-up coordinates */
  tangents?: Float32Array;
  /** True when this curve is a 2D curve y = f(x) lifted onto z = zPlane */
  isLifted2D?: boolean;
  /** True when the curve degenerated to a constant/single point (fallback marker) */
  isDegeneratePoint?: boolean;
  errorMessage?: string;
}

/** 3D Point packet */
export interface Math3DPointPacket {
  kind: 'point';
  exprId: string;
  label?: string;
  color: string;
  visible: boolean;
  /** Position in Math Z-up coordinates */
  position: [number, number, number];
  errorMessage?: string;
}

/** 3D Vector arrow packet */
export interface Math3DVectorPacket {
  kind: 'vector';
  exprId: string;
  label?: string;
  color: string;
  visible: boolean;
  /** Tail in Math Z-up coordinates */
  origin: [number, number, number];
  /** Tip / displacement vector in Math Z-up coordinates */
  direction: [number, number, number];
  errorMessage?: string;
}

/** 3D Error packet */
export interface Math3DErrorPacket {
  kind: 'error';
  exprId: string;
  label?: string;
  color: string;
  visible: boolean;
  errorMessage: string;
}

export type Math3DRenderPacket =
  | Math3DSurfacePacket
  | Math3DCurvePacket
  | Math3DPointPacket
  | Math3DVectorPacket
  | Math3DErrorPacket;
