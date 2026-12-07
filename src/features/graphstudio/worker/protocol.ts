/**
 * Serializable Worker Protocol between Main Thread and Compute Web Worker [NFR-1].
 *
 * Strictly uses cloneable JSON structures (`MathJsonExpr`, plain records) and
 * zero-copy `Transferable` ArrayBuffers (or `SharedArrayBuffer` when crossOriginIsolated).
 * Compiled `new Function()` closures NEVER cross `postMessage`.
 */
import type {
  LibraryFunctionEntry,
  ParamDomainMode,
  SubgradConvention,
  SymbolRole,
} from '../types/math';
import type {
  CurveRenderPacket,
  DataPoint2D,
  ExpressionItem,
  GraphDimension,
  LossKind,
  Math3DRenderPacket,
  OptimizerId,
  OptimizerRaceConfig,
  OptimizerTrajectoryStep,
  RegularizationKind,
  RightViewportMode,
  ViewMode,
  Viewport2DBounds,
  Viewport3DBounds,
} from '../types/state';

export interface ComputeJobRequest {
  type: 'EVALUATE_FRAME';
  seq: number;
  expressions: ExpressionItem[];
  paramValues: Record<string, number>;
  paramBounds?: Record<string, { min: number; max: number; domainMode?: ParamDomainMode }>;
  symbolOverrides?: Record<string, SymbolRole>;
  subgradConvention: SubgradConvention;
  leftViewport: Viewport2DBounds;
  rightViewport: Viewport2DBounds;
  screenWidth: number;
  screenHeight: number;
  dataPoints: DataPoint2D[];
  lossKind: LossKind;
  regularizationKind: RegularizationKind;
  regularizationRadius: number;
  batchNormEnabled: boolean;
  optimizerRace: OptimizerRaceConfig;
  hoveredDataPointId: string | null;
  surfaceParamW1?: string;
  surfaceParamW2?: string;
  functionLibrary?: LibraryFunctionEntry[];
  /** Optional Graph pane dimension ('2d' | '3d'); when '3d' and Graph pane is visible, computes 3D geometry packets */
  graphDimension?: GraphDimension;
  /** Optional right viewport mode ('loss_surface' | 'softmax_simplex' | 'roc_curve' | 'svm_feature_3d' | 'mlp_grid_warp') */
  rightViewportMode?: RightViewportMode;
  /** Optional active view mode ('inference' | 'optimization' | 'dual') */
  viewMode?: ViewMode;
  /** Optional 3D domain bounding box for Math 3D meshing */
  viewport3D?: Viewport3DBounds;
  /** Optional interactive hint (active slider playback or rapid slider drag) for faster implicit 3D LOD */
  interactive?: boolean;
}

export interface ComputeJobResponse {
  type: 'FRAME_RESULT';
  seq: number;
  computeDurationMs: number;
  curves: CurveRenderPacket[];
  math3DPackets?: Math3DRenderPacket[];
  trainLoss: number;
  testLoss: number;
  lossGrid: Float32Array;
  minLoss: number;
  maxLoss: number;
  vectorField: Float32Array;
  trajectories: Record<OptimizerId, OptimizerTrajectoryStep[]>;
  linkedBrushPull?: {
    pointId: string;
    sampleLoss: number;
    pullW1: number;
    pullW2: number;
  };
}
