/**
 * Coordinated Dual-Space Viewport Panel [FR-3.4, FR-4.1, FR-4.3].
 *
 * Left Pane  : Graph Space — 2D Canvas + Interactive Whiteboard OR 3D Math Viewport (`[2D | 3D]` toggle).
 * Right Pane : HiDPI 3D WebGL2 Loss Surface + Hardware fwidth() Contours + 2D Particle Overlay
 *              (or Specialized Phase 5 Canvas for Softmax Simplex, ROC-AUC, 3D RBF, MLP Folding).
 */
import type { JSX, RefObject } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { resolveSurfaceParamPair } from '../core/simulation/loss-evaluator';
import { projectParam } from '../core/simulation/optimizers';
import { renderDataSpaceCanvas2D } from '../renderers/canvas2d-renderer';
import {
  renderMlpSpaceFoldingCanvas,
  renderRocCurveCanvas,
  renderSoftmaxSimplexCanvas,
  renderSvmFeature3DCanvas,
} from '../renderers/specialized-canvas';
import {
  computeChartFocusViewport,
  computeSurfaceFocusViewport,
  hitTestDataPoint,
  panViewport,
  screenToWorld,
  squareViewport,
  viewportAspectError,
  zoomViewportAt,
} from '../renderers/viewport-controller';
import {
  projectSurface3DPoint,
  renderLossSpaceOverlay2D,
  sampleNormalizedSurfaceHeight,
  screenToWorldSurface3D,
  WebGL2SurfaceRenderer,
} from '../renderers/webgl2-surface';
import { getTemplateById } from '../extensions/templates';
import {
  getSliderDomainMode,
  graphStore,
  type GraphStoreState,
} from '../state/store';
import { getPlottableExpressions } from '../state/expression-kind';
import type {
  LossKind,
  RegularizationKind,
  RightViewportMode,
  WhiteboardStroke,
  WhiteboardTool,
} from '../types/state';
import { t } from '../scripts/i18n-client';
import {
  computeAutoFitBounds3D,
  computeCameraPreset,
  computeDefaultCamera3D,
  DEFAULT_VIEWPORT_3D,
} from '../renderers/math3d/three-types';
import { Math3DViewport } from './Math3DViewport';
import {
  IconCursor,
  IconEraser,
  IconHighlighter,
  IconMaximize,
  IconMinimize,
  IconPen,
  IconRedo,
  IconTarget,
  IconTrash,
  IconUndo,
} from './icons';

interface DualViewportProps {
  storeState: GraphStoreState;
  isDark: boolean;
  leftCanvasRef: RefObject<HTMLCanvasElement | null>;
  leftMath3DCanvasRef?: RefObject<HTMLCanvasElement | null>;
  rightGlCanvasRef: RefObject<HTMLCanvasElement | null>;
  rightOverlayCanvasRef: RefObject<HTMLCanvasElement | null>;
}

const WHITEBOARD_COLORS = ['#f97316', '#3b82f6', '#10b981', '#ef4444', '#a855f7'];

function getHiDpiRatio(): number {
  if (typeof window === 'undefined') return 2;
  // Minimum 2x supersampling guarantees razor-sharp curves and text even on 1x monitors
  return Math.min(Math.max(window.devicePixelRatio || 1, 2), 3);
}

export function DualViewportPanel({
  storeState,
  isDark,
  leftCanvasRef,
  leftMath3DCanvasRef,
  rightGlCanvasRef,
  rightOverlayCanvasRef,
}: DualViewportProps): JSX.Element {
  const internalMath3DCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const effectiveMath3DCanvasRef = leftMath3DCanvasRef ?? internalMath3DCanvasRef;
  const {
    graph,
    curves,
    trainLoss,
    testLoss,
    lossGrid,
    minLoss,
    maxLoss,
    vectorField,
    trajectories,
    linkedBrushPull,
    mobileTab,
    brushActive,
    whiteboardTool,
    whiteboardColor,
    whiteboardStrokes,
    whiteboardUndoStack,
    whiteboardRedoStack,
  } = storeState;

  const leftContainerRef = useRef<HTMLDivElement>(null);
  const rightContainerRef = useRef<HTMLDivElement>(null);
  const [leftSize, setLeftSize] = useState<{ width: number; height: number }>({
    width: 720,
    height: 520,
  });
  const [rightSize, setRightSize] = useState<{ width: number; height: number }>({
    width: 720,
    height: 520,
  });
  const [dpr, setDpr] = useState<number>(() => getHiDpiRatio());
  const [draftStroke, setDraftStroke] = useState<WhiteboardStroke | null>(null);
  const [leftToolsOpen, setLeftToolsOpen] = useState<boolean>(false);
  const [left3DOptionsOpen, setLeft3DOptionsOpen] = useState<boolean>(false);
  const [rightToolsOpen, setRightToolsOpen] = useState<boolean>(false);

  useEffect(() => {
    setLeftToolsOpen(false);
    setLeft3DOptionsOpen(false);
    // Clear any in-flight 2D canvas pointer/touch/draft state when toggling 2D <-> 3D
    draggingPointIdRef.current = null;
    isPanningLeftRef.current = false;
    isBrushingLeftRef.current = false;
    pendingTouchBrushLeftRef.current = null;
    isDraggingProbeLeftRef.current = false;
    isErasingWhiteboardRef.current = false;
    eraseSnapshotRecordedRef.current = false;
    draftStrokeRef.current = null;
    setDraftStroke(null);
    touchMapLeftRef.current.clear();
    prevPinchDistLeftRef.current = null;
  }, [graph.graphDimension]);

  useEffect(() => {
    if ((!leftToolsOpen && !left3DOptionsOpen && !rightToolsOpen) || typeof window === 'undefined') {
      return;
    }
    const closeMenus = (): void => {
      setLeftToolsOpen(false);
      setLeft3DOptionsOpen(false);
      setRightToolsOpen(false);
    };
    window.addEventListener('click', closeMenus);
    return () => window.removeEventListener('click', closeMenus);
  }, [leftToolsOpen, left3DOptionsOpen, rightToolsOpen]);

  const glRendererRef = useRef<WebGL2SurfaceRenderer | null>(null);
  const glCanvasBoundRef = useRef<HTMLCanvasElement | null>(null);
  const draggingPointIdRef = useRef<string | null>(null);
  const isPanningLeftRef = useRef(false);
  const isBrushingLeftRef = useRef(false);
  const pendingTouchBrushLeftRef = useRef<{
    pointerId: number;
    sx: number;
    sy: number;
    wx: number;
    wy: number;
  } | null>(null);
  const isDraggingProbeLeftRef = useRef(false);
  const isErasingWhiteboardRef = useRef(false);
  const eraseSnapshotRecordedRef = useRef(false);
  const draftStrokeRef = useRef<WhiteboardStroke | null>(null);
  const lastMouseLeftRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const touchMapLeftRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const prevPinchDistLeftRef = useRef<number | null>(null);
  const prevLeftSizeRef = useRef<{ width: number; height: number } | null>(null);

  const rightDragModeRef = useRef<'none' | 'param' | 'orbit' | 'reg_radius'>('none');
  const pendingTouchParamRightRef = useRef<{
    pointerId: number;
    sx: number;
    sy: number;
    wx: number;
    wy: number;
  } | null>(null);
  const lastMouseRightRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const touchMapRightRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const prevPinchDistRightRef = useRef<number | null>(null);

  const showLeft =
    graph.viewMode === 'inference' ||
    (graph.viewMode === 'dual' && (mobileTab === 'data' || mobileTab === 'split'));
  const showRight =
    graph.viewMode === 'optimization' ||
    (graph.viewMode === 'dual' && (mobileTab === 'loss' || mobileTab === 'split'));

  const paramValues: Record<string, number> = {};
  for (const [k, s] of Object.entries(graph.sliders)) {
    paramValues[k] = s.value;
  }
  const { w1Key, w2Key, w1, w2 } = resolveSurfaceParamPair(
    graph.sliders,
    graph.surfaceParamW1,
    graph.surfaceParamW2
  );
  const paramSliderKeys = Object.values(graph.sliders)
    .filter((s) => s.role === 'param')
    .map((s) => s.name);
  const plottableExprs = getPlottableExpressions(graph.expressions);
  const fitLossExprId = (plottableExprs.find((e) => e.fitLoss) ?? plottableExprs[0])?.id;

  // Observe Left & Right viewport container dimensions + devicePixelRatio changes
  useEffect(() => {
    if (typeof window === 'undefined') return;

    const updateSizes = (): void => {
      setDpr(getHiDpiRatio());
      if (leftContainerRef.current) {
        const r = leftContainerRef.current.getBoundingClientRect();
        if (r.width >= 40 && r.height >= 40) {
          const w = Math.round(r.width);
          const h = Math.round(r.height);
          const prev = prevLeftSizeRef.current;
          const sizeChanged = !prev || prev.width !== w || prev.height !== h;

          if (sizeChanged) {
            prevLeftSizeRef.current = { width: w, height: h };
            setLeftSize((old) =>
              old.width === w && old.height === h ? old : { width: w, height: h }
            );

            const currentGraph = graphStore.getState().graph;
            if (currentGraph.graphDimension === '2d' && currentGraph.lock1to1 !== false) {
              const curVp = currentGraph.leftViewport;
              const curYSpan = Math.max(curVp.yMax - curVp.yMin, 1e-9);
              const xMid = (curVp.xMin + curVp.xMax) * 0.5;
              const yMid = (curVp.yMin + curVp.yMax) * 0.5;

              if (prev && prev.width > 0 && prev.height > 0) {
                // Smoothly preserve the pixel scale (pxPerUnit) during resize
                const pxPerUnit = prev.height / curYSpan;
                const newHalfX = (w / pxPerUnit) * 0.5;
                const newHalfY = (h / pxPerUnit) * 0.5;
                storeState.setLeftViewport({
                  xMin: xMid - newHalfX,
                  xMax: xMid + newHalfX,
                  yMin: yMid - newHalfY,
                  yMax: yMid + newHalfY,
                });
              } else {
                // Initial mount or transition: snap to square 1:1 aspect ratio
                const aspect = w / h;
                const halfY = curYSpan * 0.5;
                const halfX = halfY * aspect;
                storeState.setLeftViewport({
                  xMin: xMid - halfX,
                  xMax: xMid + halfX,
                  yMin: yMid - halfY,
                  yMax: yMid + halfY,
                });
              }
            }
          }
        }
      }
      if (rightContainerRef.current) {
        const r = rightContainerRef.current.getBoundingClientRect();
        if (r.width >= 40 && r.height >= 40) {
          const w = Math.round(r.width);
          const h = Math.round(r.height);
          setRightSize((prev) =>
            prev.width === w && prev.height === h ? prev : { width: w, height: h }
          );
        }
      }
    };

    updateSizes();
    const ro =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(() => updateSizes())
        : null;
    if (ro) {
      if (leftContainerRef.current) ro.observe(leftContainerRef.current);
      if (rightContainerRef.current) ro.observe(rightContainerRef.current);
    }
    window.addEventListener('resize', updateSizes);
    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', updateSizes);
    };
  }, [showLeft, showRight, graph.viewMode, mobileTab]);

  // 1:1 invariant: any viewport replacement (template switch, shared-link load, undo/redo,
  // examples) that leaves scaleX !== scaleY while locked is re-squared around its center.
  useEffect(() => {
    if (
      !showLeft ||
      graph.graphDimension !== '2d' ||
      graph.lock1to1 === false ||
      !prevLeftSizeRef.current
    ) {
      return;
    }
    const { width, height } = leftSize;
    if (width < 40 || height < 40) return;
    if (viewportAspectError(graph.leftViewport, width, height) > 0.005) {
      storeState.setLeftViewport(squareViewport(graph.leftViewport, width, height));
    }
  }, [
    showLeft,
    graph.graphDimension,
    graph.lock1to1,
    graph.leftViewport,
    leftSize.width,
    leftSize.height,
  ]);

  // Initialize or re-bind WebGL2 renderer whenever rightGlCanvas mounts/unmounts
  useEffect(() => {
    const glCanvas = rightGlCanvasRef.current;
    if (showRight && glCanvas) {
      if (glCanvasBoundRef.current !== glCanvas) {
        glRendererRef.current = new WebGL2SurfaceRenderer(glCanvas, 128);
        glCanvasBoundRef.current = glCanvas;
      }
    } else {
      glRendererRef.current = null;
      glCanvasBoundRef.current = null;
    }
  }, [showRight]);

  // Render Left 2D Canvas on every state/worker/resize/whiteboard update
  useEffect(() => {
    const canvas = leftCanvasRef.current;
    if (!canvas || !showLeft || graph.graphDimension !== '2d') return;

    const physW = Math.max(1, Math.round(leftSize.width * dpr));
    const physH = Math.max(1, Math.round(leftSize.height * dpr));
    if (canvas.width !== physW) canvas.width = physW;
    if (canvas.height !== physH) canvas.height = physH;

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const allStrokes = draftStroke
      ? [...whiteboardStrokes, draftStroke]
      : whiteboardStrokes;

    renderDataSpaceCanvas2D({
      ctx,
      width: leftSize.width,
      height: leftSize.height,
      isDark,
      viewport: graph.leftViewport,
      curves,
      dataPoints: graph.dataPoints,
      showResiduals: graph.showResiduals,
      probeX: graph.probeX,
      hoveredDataPointId: graph.hoveredDataPointId,
      activeTemplateId: graph.activeTemplateId,
      lossKind: graph.lossKind,
      rightViewportMode: graph.rightViewportMode,
      paramValues,
      whiteboardStrokes: allStrokes,
      fitLossExprId,
      lock1to1: graph.lock1to1 !== false,
    });
  }, [
    showLeft,
    graph.graphDimension,
    leftSize.width,
    leftSize.height,
    dpr,
    isDark,
    graph.leftViewport,
    curves,
    graph.dataPoints,
    graph.showResiduals,
    graph.probeX,
    graph.hoveredDataPointId,
    graph.activeTemplateId,
    graph.lossKind,
    graph.rightViewportMode,
    whiteboardStrokes,
    draftStroke,
    fitLossExprId,
    graph.lock1to1,
    JSON.stringify(paramValues),
  ]);

  // Render Right Viewport (WebGL2 3D Loss Surface + 2D Overlay OR Specialized Phase 5 Canvas)
  useEffect(() => {
    const overlay = rightOverlayCanvasRef.current;
    if (!overlay || !showRight) return;

    const physW = Math.max(1, Math.round(rightSize.width * dpr));
    const physH = Math.max(1, Math.round(rightSize.height * dpr));
    if (overlay.width !== physW) overlay.width = physW;
    if (overlay.height !== physH) overlay.height = physH;

    const glCanvas = rightGlCanvasRef.current;
    if (glCanvas) {
      if (glCanvas.width !== physW) glCanvas.width = physW;
      if (glCanvas.height !== physH) glCanvas.height = physH;
    }

    const ctx = overlay.getContext('2d');
    if (!ctx) return;

    const W = rightSize.width;
    const H = rightSize.height;

    if (graph.rightViewportMode === 'softmax_simplex') {
      renderSoftmaxSimplexCanvas(ctx, W, H, isDark, paramValues);
      return;
    }
    if (graph.rightViewportMode === 'roc_curve') {
      renderRocCurveCanvas(ctx, W, H, isDark, graph.dataPoints, paramValues);
      return;
    }
    if (graph.rightViewportMode === 'svm_feature_3d') {
      renderSvmFeature3DCanvas(ctx, W, H, isDark, graph.dataPoints, paramValues);
      return;
    }
    if (graph.rightViewportMode === 'mlp_grid_warp') {
      renderMlpSpaceFoldingCanvas(ctx, W, H, isDark, graph.dataPoints, paramValues);
      return;
    }

    // Default: WebGL2 Loss Landscape + Instanced Vector Field + 2D Particle Overlay
    let glRendered = false;
    if (glRendererRef.current) {
      glRendered = glRendererRef.current.renderSurface(
        lossGrid,
        minLoss,
        maxLoss,
        graph.surface3DZScale,
        graph.surface3DOrbitPitch,
        graph.surface3DOrbitYaw,
        isDark,
        physW,
        physH,
        vectorField,
        graph.rightViewport,
        graph.showVectorField
      );
    }

    renderLossSpaceOverlay2D({
      ctx,
      width: W,
      height: H,
      isDark,
      viewport: graph.rightViewport,
      w1,
      w2,
      vectorField,
      showVectorField: graph.showVectorField,
      regularizationKind: graph.regularizationKind,
      regularizationRadius: graph.regularizationRadius,
      trajectories,
      currentStep: graph.optimizerRace.currentStep,
      zScale: graph.surface3DZScale,
      pitch: graph.surface3DOrbitPitch,
      yaw: graph.surface3DOrbitYaw,
      minLoss,
      maxLoss,
      lossGrid,
      glRendered,
      linkedBrushPull,
    });
  }, [
    showRight,
    rightSize.width,
    rightSize.height,
    dpr,
    isDark,
    graph.rightViewportMode,
    graph.rightViewport,
    graph.surface3DZScale,
    graph.surface3DOrbitPitch,
    graph.surface3DOrbitYaw,
    graph.showVectorField,
    graph.regularizationKind,
    graph.regularizationRadius,
    graph.optimizerRace.currentStep,
    lossGrid,
    minLoss,
    maxLoss,
    vectorField,
    trajectories,
    linkedBrushPull,
    w1,
    w2,
    JSON.stringify(paramValues),
  ]);

  const updateRightParamsFromWorld = (wx: number, wy: number): void => {
    const applyDraggedParam = (key: string, worldVal: number): void => {
      const s = graph.sliders[key];
      if (!s) return;
      const targetVal = projectParam(key, worldVal, {
        min: s.min,
        max: s.max,
        domainMode: getSliderDomainMode(s),
      });
      if (targetVal < s.min || targetVal > s.max) {
        storeState.updateSliderBounds(key, {
          min: Math.min(s.min, Math.floor(targetVal * 10) / 10),
          max: Math.max(s.max, Math.ceil(targetVal * 10) / 10),
          value: targetVal,
          playing: false,
        });
      } else {
        storeState.setSliderValue(key, targetVal);
      }
    };
    applyDraggedParam(w1Key, wx);
    if (w2Key !== w1Key) {
      applyDraggedParam(w2Key, wy);
    }
  };

  const handleResetLeftViewport = (): void => {
    const tpl = getTemplateById(graph.activeTemplateId);
    const fallback =
      tpl?.buildInitialState().leftViewport ??
      (graph.activeTemplateId === 'T-00'
        ? { xMin: -10, xMax: 10, yMin: -6, yMax: 6 }
        : { xMin: -5, xMax: 5, yMin: -3.5, yMax: 3.5 });

    const nextVp = computeChartFocusViewport({
      dataPoints: graph.dataPoints,
      curves,
      fallbackViewport: fallback,
      lock1to1: graph.lock1to1 !== false,
      width: leftSize.width,
      height: leftSize.height,
    });

    storeState.setLeftViewport(nextVp);
  };

  const handleResetRightViewport = (): void => {
    const tpl = getTemplateById(graph.activeTemplateId);
    const fallback = tpl?.buildInitialState().rightViewport ?? {
      xMin: -4,
      xMax: 4,
      yMin: -4,
      yMax: 4,
    };
    const nextRightVp = computeSurfaceFocusViewport({
      sliderW1: graph.sliders[w1Key],
      sliderW2: w2Key !== w1Key ? graph.sliders[w2Key] : undefined,
      w1,
      w2,
      fallbackViewport: fallback,
    });
    storeState.setRightViewport(nextRightVp);
    storeState.setOrbit3D(
      0.55,
      -0.65,
      graph.surface3DZScale > 0.01 ? 0.65 : 0.0
    );
  };

  // Split mode: each pane can be maximized in place (replaces the old duplicate pane tab row)
  const renderPaneMaximizeBtn = (pane: 'data' | 'loss'): JSX.Element | null => {
    if (graph.viewMode !== 'dual') return null;
    const isMaximized = mobileTab === pane;
    const label = isMaximized ? t('pane_restore') : t('pane_maximize');
    return (
      <button
        type="button"
        onClick={() => storeState.setMobileTab(isMaximized ? 'split' : pane)}
        aria-pressed={isMaximized}
        aria-label={label}
        title={label}
        class={`flex items-center justify-center w-6 h-6 rounded border shadow-2xs transition-colors ${
          isMaximized
            ? 'bg-orange-500 text-white border-orange-500'
            : 'bg-white/90 dark:bg-neutral-900/90 border-neutral-300 dark:border-neutral-700 text-neutral-600 dark:text-neutral-300 hover:border-orange-500'
        }`}
      >
        {isMaximized ? <IconMinimize class="w-3 h-3" /> : <IconMaximize class="w-3 h-3" />}
      </button>
    );
  };

  const wbTools: { id: WhiteboardTool; labelKey: string; icon: JSX.Element }[] = [
    { id: 'cursor', labelKey: 'wb_cursor', icon: <IconCursor /> },
    { id: 'pen', labelKey: 'wb_pen', icon: <IconPen /> },
    { id: 'highlighter', labelKey: 'wb_highlighter', icon: <IconHighlighter /> },
    { id: 'eraser', labelKey: 'wb_eraser', icon: <IconEraser /> },
  ];

  // Consistent [ 2D | 3D ] toggle on the Left Graph pane top-left toolbar
  const renderGraphDimensionToggle = (): JSX.Element => (
    <div
      data-testid="graph-dimension-toggle"
      role="group"
      aria-label={t('graph_dim_toggle_label')}
      class="inline-flex rounded border border-neutral-300 dark:border-neutral-700 bg-white/90 dark:bg-neutral-900/90 overflow-hidden shadow-2xs shrink-0"
    >
      {(['2d', '3d'] as const).map((dim) => {
        const active = graph.graphDimension === dim;
        return (
          <button
            key={dim}
            type="button"
            onClick={() => storeState.setGraphDimension(dim)}
            aria-pressed={active}
            title={dim === '2d' ? t('graph_dim_2d_tooltip') : t('graph_dim_3d_tooltip')}
            class={`px-2 py-0.5 font-mono font-bold transition-colors border-r last:border-r-0 border-neutral-200 dark:border-neutral-800 ${
              active
                ? 'bg-orange-500 text-white'
                : 'text-neutral-600 dark:text-neutral-300 hover:bg-orange-500/15 hover:text-orange-600 dark:hover:text-orange-400'
            }`}
          >
            {dim.toUpperCase()}
          </button>
        );
      })}
    </div>
  );

  // Left Graph 3D Options Popover Menu (Axes/Box/Grid & 3D Domain Box)
  const renderGraph3DOptionsMenu = (): JSX.Element => {
    const b3 = graph.viewport3D ?? DEFAULT_VIEWPORT_3D;
    const updateBound = (key: keyof typeof b3, raw: string): void => {
      const val = Number(raw);
      if (!Number.isFinite(val)) return;
      const next = { ...b3, [key]: val };
      const minGap = Math.max(Math.abs(val) * 1e-4, 1e-9);
      if (next.xMax <= next.xMin) {
        if (key === 'xMin') next.xMax = next.xMin + minGap;
        else next.xMin = next.xMax - minGap;
      }
      if (next.yMax <= next.yMin) {
        if (key === 'yMin') next.yMax = next.yMin + minGap;
        else next.yMin = next.yMax - minGap;
      }
      if (next.zMax <= next.zMin) {
        if (key === 'zMin') next.zMax = next.zMin + minGap;
        else next.zMin = next.zMax - minGap;
      }
      storeState.setViewport3D(next);
      storeState.setCamera3D(
        computeDefaultCamera3D(next, graph.camera3D?.projection ?? 'perspective')
      );
    };

    return (
      <div
        onClick={(e) => e.stopPropagation()}
        class="relative flex flex-col items-end pointer-events-auto shrink-0"
      >
        <button
          type="button"
          onClick={() => {
            setLeft3DOptionsOpen((prev) => {
              const next = !prev;
              if (next) {
                setLeftToolsOpen(false);
                setRightToolsOpen(false);
              }
              return next;
            });
          }}
          aria-expanded={left3DOptionsOpen}
          aria-label={t('view3d_options_btn')}
          class={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md border font-semibold shadow-2xs transition-colors shrink-0 ${
            left3DOptionsOpen
              ? 'bg-orange-500 text-white border-orange-500'
              : 'bg-white/90 dark:bg-neutral-900/90 border-neutral-300 dark:border-neutral-700 text-neutral-700 dark:text-neutral-200 hover:border-orange-500'
          }`}
          title={t('view3d_options_btn')}
        >
          <span aria-hidden="true">⚙️</span>
          <span class="hidden xl:inline">{t('view3d_options_btn')}</span>
          <span>{left3DOptionsOpen ? '▴' : '▾'}</span>
        </button>

        {left3DOptionsOpen && (
          <div
            class={`absolute right-0 top-full mt-1.5 z-30 w-64 max-w-[calc(100vw-1.5rem)] ${
              graph.viewMode === 'dual'
                ? 'max-h-[min(175px,31vh)]'
                : 'max-h-[min(220px,45vh)]'
            } sm:max-h-[min(320px,55vh)] overflow-y-auto overscroll-contain p-2.5 rounded-lg bg-white/95 dark:bg-neutral-900/95 border border-neutral-200 dark:border-neutral-700 shadow-xl flex flex-col gap-2 text-xs`}
          >
            <div class="flex flex-col gap-1">
              <label class="flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={graph.show3DAxes !== false}
                  onChange={(e) =>
                    storeState.setMath3DFlags({
                      show3DAxes: (e.target as HTMLInputElement).checked,
                    })
                  }
                />
                <span>{t('math3d_show_axes')}</span>
              </label>
              <label class="flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={graph.show3DBox !== false}
                  onChange={(e) =>
                    storeState.setMath3DFlags({
                      show3DBox: (e.target as HTMLInputElement).checked,
                    })
                  }
                />
                <span>{t('math3d_show_box')}</span>
              </label>
              <label class="flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={graph.show3DGrid !== false}
                  onChange={(e) =>
                    storeState.setMath3DFlags({
                      show3DGrid: (e.target as HTMLInputElement).checked,
                    })
                  }
                />
                <span>{t('math3d_show_grid')}</span>
              </label>
            </div>

            <div class="flex flex-col gap-1 pt-1 border-t border-neutral-200 dark:border-neutral-800">
              <span class="text-[10px] font-bold uppercase tracking-wider text-neutral-400">
                {t('math3d_domain_bounds')}
              </span>
              {(
                [
                  { axis: 'X', minKey: 'xMin', maxKey: 'xMax' },
                  { axis: 'Y', minKey: 'yMin', maxKey: 'yMax' },
                  { axis: 'Z', minKey: 'zMin', maxKey: 'zMax' },
                ] as const
              ).map((row) => (
                <div
                  key={row.axis}
                  class="grid grid-cols-[18px_1fr_1fr] items-center gap-1 font-mono text-[11px]"
                >
                  <span class="font-bold text-neutral-500">{row.axis}</span>
                  <input
                    type="number"
                    step="any"
                    value={b3[row.minKey]}
                    aria-label={`${row.axis} min`}
                    aria-valuetext={String(b3[row.minKey])}
                    onChange={(e) =>
                      updateBound(row.minKey, (e.target as HTMLInputElement).value)
                    }
                    class="w-full h-6 px-1.5 rounded bg-neutral-50 dark:bg-neutral-800 border border-neutral-300 dark:border-neutral-700"
                  />
                  <input
                    type="number"
                    step="any"
                    value={b3[row.maxKey]}
                    aria-label={`${row.axis} max`}
                    aria-valuetext={String(b3[row.maxKey])}
                    onChange={(e) =>
                      updateBound(row.maxKey, (e.target as HTMLInputElement).value)
                    }
                    class="w-full h-6 px-1.5 rounded bg-neutral-50 dark:bg-neutral-800 border border-neutral-300 dark:border-neutral-700"
                  />
                </div>
              ))}
            </div>

            <div class="flex flex-col gap-1 pt-1 border-t border-neutral-200 dark:border-neutral-800">
              <span class="text-[10px] font-bold uppercase tracking-wider text-neutral-400">
                {t('math3d_aspect_label')}
              </span>
              <div class="grid grid-cols-2 gap-1">
                {(
                  [
                    { id: 'equal' as const, label: t('math3d_aspect_equal'), testId: 'math3d-aspect-equal' },
                    { id: 'box_fit' as const, label: t('math3d_aspect_box_fit'), testId: 'math3d-aspect-box-fit' },
                  ] as const
                ).map((mode) => {
                  const active = (graph.aspectMode3D ?? 'equal') === mode.id;
                  return (
                    <button
                      key={mode.id}
                      type="button"
                      data-testid={mode.testId}
                      aria-pressed={active}
                      onClick={() => storeState.setMath3DFlags({ aspectMode3D: mode.id })}
                      class={`h-6 px-1.5 rounded border text-[10px] font-semibold transition-colors ${
                        active
                          ? 'bg-orange-500 text-white border-orange-500'
                          : 'bg-neutral-50 dark:bg-neutral-800 border-neutral-300 dark:border-neutral-700 text-neutral-600 dark:text-neutral-300 hover:border-orange-500'
                      }`}
                    >
                      {mode.label}
                    </button>
                  );
                })}
              </div>
              <button
                type="button"
                data-testid="math3d-autofit-btn"
                title={t('math3d_autofit_tooltip')}
                onClick={() => {
                  const fitted = computeAutoFitBounds3D(storeState.math3DPackets);
                  if (!fitted) return;
                  storeState.setViewport3D(fitted);
                  const cam = computeCameraPreset('iso', fitted);
                  storeState.setCamera3D({
                    ...cam,
                    projection: graph.camera3D?.projection ?? 'perspective',
                  });
                }}
                class="mt-1 h-6 w-full rounded border border-orange-500/40 bg-orange-500/10 hover:bg-orange-500/20 text-orange-700 dark:text-orange-300 font-semibold text-[10px] transition-colors"
              >
                {t('math3d_autofit_btn')}
              </button>
            </div>
          </div>
        )}
      </div>
    );
  };

  // Consolidated Right Optimization / ML Viewport Options Popover Menu
  const renderRightOptionsMenu = (): JSX.Element => (
    <div
      onClick={(e) => e.stopPropagation()}
      class="relative flex flex-col items-end pointer-events-auto shrink-0"
    >
      <button
        type="button"
        onClick={() => {
          setRightToolsOpen((prev) => {
            const next = !prev;
            if (next) {
              setLeftToolsOpen(false);
              setLeft3DOptionsOpen(false);
            }
            return next;
          });
        }}
        aria-expanded={rightToolsOpen}
        aria-label={t('loss_options_btn')}
        class={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md border font-semibold shadow-2xs transition-colors shrink-0 ${
          rightToolsOpen
            ? 'bg-orange-500 text-white border-orange-500'
            : 'bg-white/90 dark:bg-neutral-900/90 border-neutral-300 dark:border-neutral-700 text-neutral-700 dark:text-neutral-200 hover:border-orange-500'
        }`}
        title={t('loss_options_btn')}
      >
        <span aria-hidden="true">⚙️</span>
        <span class="hidden xl:inline">{t('loss_options_btn')}</span>
        <span>{rightToolsOpen ? '▴' : '▾'}</span>
      </button>

      {rightToolsOpen && (
        <div
          class={`absolute right-0 top-full mt-1.5 z-30 w-64 max-w-[calc(100vw-1.5rem)] ${
            graph.viewMode === 'dual'
              ? 'max-h-[min(175px,31vh)]'
              : 'max-h-[min(220px,45vh)]'
          } sm:max-h-[min(320px,55vh)] overflow-y-auto overscroll-contain p-2.5 rounded-lg bg-white/95 dark:bg-neutral-900/95 border border-neutral-200 dark:border-neutral-700 shadow-xl flex flex-col gap-2 text-xs`}
        >
          <label class="flex flex-col gap-1">
            <span class="text-[10px] font-bold uppercase tracking-wider text-neutral-400">
              Right Space Mode
            </span>
            <select
              aria-label="Right Viewport Visualizer Mode"
              value={graph.rightViewportMode}
              onChange={(e) =>
                storeState.setRightViewportMode(
                  (e.target as HTMLSelectElement).value as RightViewportMode
                )
              }
              class="h-7 px-2 rounded bg-neutral-50 dark:bg-neutral-800 border border-neutral-300 dark:border-neutral-700 font-medium"
            >
              <option value="loss_surface">{t('right_mode_surface')}</option>
              <option value="softmax_simplex">{t('right_mode_simplex')}</option>
              <option value="roc_curve">{t('right_mode_roc')}</option>
              <option value="svm_feature_3d">{t('right_mode_rbf')}</option>
              <option value="mlp_grid_warp">{t('right_mode_mlp')}</option>
            </select>
          </label>

          {graph.rightViewportMode === 'loss_surface' && (
            <>
              <label class="flex flex-col gap-1">
                <span class="text-[10px] font-bold uppercase tracking-wider text-neutral-400">
                  Objective / Loss Function
                </span>
                <select
                  aria-label="Loss Function Type"
                  value={graph.lossKind}
                  onChange={(e) =>
                    storeState.setLossKind(
                      (e.target as HTMLSelectElement).value as LossKind
                    )
                  }
                  class="h-7 px-2 rounded bg-neutral-50 dark:bg-neutral-800 border border-neutral-300 dark:border-neutral-700 font-medium"
                >
                  <option value="mse">MSE (Quadratic)</option>
                  <option value="mae">MAE (L1 Absolute)</option>
                  <option value="huber">Huber Loss</option>
                  <option value="bce">BCEWithLogits</option>
                  <option value="hinge">Hinge (SVM Margin)</option>
                  <option value="gaussian_nll">Gaussian NLL</option>
                  <option value="kl_div">Forward KL D(P||Q)</option>
                  <option value="reverse_kl_div">Reverse KL D(Q||P)</option>
                  <option value="rastrigin">Rastrigin Non-Convex</option>
                </select>
              </label>

              <label class="flex flex-col gap-1">
                <span class="text-[10px] font-bold uppercase tracking-wider text-neutral-400">
                  Regularization
                </span>
                <select
                  aria-label="Regularization Geometry"
                  value={graph.regularizationKind}
                  onChange={(e) =>
                    storeState.setRegularization(
                      (e.target as HTMLSelectElement).value as RegularizationKind
                    )
                  }
                  class="h-7 px-2 rounded bg-neutral-50 dark:bg-neutral-800 border border-neutral-300 dark:border-neutral-700 font-medium"
                >
                  <option value="none">{t('reg_none')}</option>
                  <option value="l1">{t('reg_l1')}</option>
                  <option value="l2">{t('reg_l2')}</option>
                </select>
              </label>

              <div class="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-neutral-200 dark:border-neutral-800">
                <label class="flex items-center gap-1.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={graph.batchNormEnabled}
                    onChange={(e) =>
                      storeState.setBatchNormEnabled(
                        (e.target as HTMLInputElement).checked
                      )
                    }
                  />
                  <span>{t('batchnorm_toggle')}</span>
                </label>

                <label class="flex items-center gap-1.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={graph.showResiduals}
                    onChange={(e) =>
                      storeState.setShowResiduals(
                        (e.target as HTMLInputElement).checked
                      )
                    }
                  />
                  <span>Residuals r²</span>
                </label>
              </div>

              <div class="flex flex-col gap-1 pt-1 border-t border-neutral-200 dark:border-neutral-800">
                <span class="text-[10px] font-bold uppercase tracking-wider text-neutral-400">
                  3D Surface Parameter Axes ({w1Key}, {w2Key})
                </span>
                {paramSliderKeys.length >= 2 && (
                  <div class="grid grid-cols-2 gap-1.5">
                    <select
                      aria-label="Surface Axis 1 Parameter"
                      value={w1Key}
                      onChange={(e) => {
                        const nextW1 = (e.target as HTMLSelectElement).value;
                        const nextW2 =
                          nextW1 === w2Key
                            ? (paramSliderKeys.find((k) => k !== nextW1) ?? w2Key)
                            : w2Key;
                        storeState.setSurfaceParamAxes(nextW1, nextW2);
                      }}
                      class="h-6 px-1.5 rounded bg-neutral-50 dark:bg-neutral-800 border border-neutral-300 dark:border-neutral-700 font-mono text-[11px]"
                    >
                      {paramSliderKeys.map((k) => (
                        <option key={k} value={k}>
                          X: {k}
                        </option>
                      ))}
                    </select>
                    <select
                      aria-label="Surface Axis 2 Parameter"
                      value={w2Key}
                      onChange={(e) => {
                        const nextW2 = (e.target as HTMLSelectElement).value;
                        const nextW1 =
                          nextW2 === w1Key
                            ? (paramSliderKeys.find((k) => k !== nextW2) ?? w1Key)
                            : w1Key;
                        storeState.setSurfaceParamAxes(nextW1, nextW2);
                      }}
                      class="h-6 px-1.5 rounded bg-neutral-50 dark:bg-neutral-800 border border-neutral-300 dark:border-neutral-700 font-mono text-[11px]"
                    >
                      {paramSliderKeys.map((k) => (
                        <option key={k} value={k}>
                          Y: {k}
                        </option>
                      ))}
                    </select>
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );

  return (
    <div class="relative z-10 flex-1 flex flex-col min-h-0">
      {/* Main Split Viewports */}
      <div class="flex-1 grid grid-cols-1 auto-rows-fr md:grid-cols-2 min-h-0 relative">
        {/* LEFT PANE: Graph Space — 2D Canvas + Whiteboard OR 3D Math Viewport */}
        {showLeft && (
          <div
            ref={leftContainerRef}
            class={`relative min-h-0 lg:min-h-[260px] h-full border-b md:border-b-0 md:border-r border-neutral-200 dark:border-neutral-800 ${
              !showRight ? 'md:col-span-2' : ''
            }`}
          >
            {graph.graphDimension === '3d' ? (
              <Math3DViewport
                storeState={storeState}
                isDark={isDark}
                width={leftSize.width}
                height={leftSize.height}
                dpr={dpr}
                canvasRef={effectiveMath3DCanvasRef}
                topLeftPrefix={
                  <>
                    {renderPaneMaximizeBtn('data')}
                    {renderGraphDimensionToggle()}
                  </>
                }
                topRightSlot={renderGraph3DOptionsMenu()}
              />
            ) : (
            <>
            <div class="absolute inset-0 overflow-hidden">
            <canvas
              ref={leftCanvasRef}
              width={Math.round(leftSize.width * dpr)}
              height={Math.round(leftSize.height * dpr)}
              class={`w-full h-full block touch-none ${
                whiteboardTool === 'cursor' ? 'cursor-crosshair' : 'cursor-pointer'
              }`}
              onPointerDown={(e) => {
                const canvasEl = e.currentTarget as HTMLCanvasElement;
                try {
                  canvasEl.setPointerCapture?.(e.pointerId);
                } catch {
                  /* ignore synthetic pointerId in automated tests */
                }
                const rect = canvasEl.getBoundingClientRect();
                const W = Math.max(rect.width, 1);
                const H = Math.max(rect.height, 1);
                const sx = e.clientX - rect.left;
                const sy = e.clientY - rect.top;

                if (e.pointerType === 'touch') {
                  touchMapLeftRef.current.set(e.pointerId, { x: sx, y: sy });
                  if (touchMapLeftRef.current.size >= 2) {
                    const pts = Array.from(touchMapLeftRef.current.values());
                    prevPinchDistLeftRef.current = Math.hypot(
                      pts[1].x - pts[0].x,
                      pts[1].y - pts[0].y
                    );
                    isPanningLeftRef.current = false;
                    isBrushingLeftRef.current = false;
                    pendingTouchBrushLeftRef.current = null;
                    draggingPointIdRef.current = null;
                    isDraggingProbeLeftRef.current = false;
                    isErasingWhiteboardRef.current = false;
                    if (draftStrokeRef.current) {
                      draftStrokeRef.current = null;
                      setDraftStroke(null);
                    }
                    return;
                  }
                }

                // Whiteboard Freehand Pen / Highlighter / Eraser Mode
                if (whiteboardTool === 'pen' || whiteboardTool === 'highlighter') {
                  const { wx, wy } = screenToWorld(sx, sy, graph.leftViewport, W, H);
                  const newStroke: WhiteboardStroke = {
                    id: `wb-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                    tool: whiteboardTool,
                    color: whiteboardColor,
                    width: whiteboardTool === 'highlighter' ? 14 : 2.8,
                    points: [{ x: wx, y: wy }],
                  };
                  draftStrokeRef.current = newStroke;
                  setDraftStroke(newStroke);
                  return;
                }

                if (whiteboardTool === 'eraser') {
                  isErasingWhiteboardRef.current = true;
                  eraseSnapshotRecordedRef.current = false;
                  if (e.pointerType !== 'touch') {
                    const { wx, wy } = screenToWorld(sx, sy, graph.leftViewport, W, H);
                    const radiusWorld =
                      ((graph.leftViewport.xMax - graph.leftViewport.xMin) / W) * 18;
                    if (storeState.eraseWhiteboardAt(wx, wy, radiusWorld, true)) {
                      eraseSnapshotRecordedRef.current = true;
                    }
                  }
                  return;
                }

                if (brushActive) {
                  lastMouseLeftRef.current = { x: sx, y: sy };
                  const { wx, wy } = screenToWorld(sx, sy, graph.leftViewport, W, H);
                  if (e.pointerType === 'touch') {
                    // Defer initial spray point until 1-finger drag (> 6px) or 1-finger tap release
                    // so a 2-finger pinch never sprays an accidental data point!
                    pendingTouchBrushLeftRef.current = { pointerId: e.pointerId, sx, sy, wx, wy };
                    isBrushingLeftRef.current = true;
                  } else {
                    isBrushingLeftRef.current = true;
                    storeState.addDataPoint({ x: wx, y: wy, split: 'train' });
                  }
                  return;
                }

                const hit = hitTestDataPoint(
                  sx,
                  sy,
                  graph.dataPoints,
                  graph.leftViewport,
                  W,
                  H
                );
                if (hit) {
                  draggingPointIdRef.current = hit.id;
                  storeState.setHoveredDataPoint(hit.id);
                  return;
                }

                const { wx } = screenToWorld(sx, sy, graph.leftViewport, W, H);
                if (
                  e.shiftKey ||
                  (graph.probeX !== null &&
                    Math.abs(wx - graph.probeX) <
                      (graph.leftViewport.xMax - graph.leftViewport.xMin) * 0.03)
                ) {
                  isDraggingProbeLeftRef.current = true;
                  storeState.setProbeX(wx);
                } else {
                  isPanningLeftRef.current = true;
                  lastMouseLeftRef.current = { x: sx, y: sy };
                }
              }}
              onPointerMove={(e) => {
                const rect = (e.currentTarget as HTMLCanvasElement).getBoundingClientRect();
                const W = Math.max(rect.width, 1);
                const H = Math.max(rect.height, 1);
                const sx = e.clientX - rect.left;
                const sy = e.clientY - rect.top;

                if (touchMapLeftRef.current.has(e.pointerId)) {
                  touchMapLeftRef.current.set(e.pointerId, { x: sx, y: sy });
                }

                // 2-Finger Touch Pinch-to-Zoom
                if (touchMapLeftRef.current.size >= 2) {
                  const pts = Array.from(touchMapLeftRef.current.values());
                  const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
                  if (prevPinchDistLeftRef.current && dist > 8) {
                    const factor = prevPinchDistLeftRef.current / dist;
                    const midX = (pts[0].x + pts[1].x) * 0.5;
                    const midY = (pts[0].y + pts[1].y) * 0.5;
                    storeState.setLeftViewport(
                      zoomViewportAt(graph.leftViewport, factor, midX, midY, W, H)
                    );
                  }
                  prevPinchDistLeftRef.current = dist;
                  return;
                }

                if (draftStrokeRef.current) {
                  const { wx, wy } = screenToWorld(sx, sy, graph.leftViewport, W, H);
                  const updated: WhiteboardStroke = {
                    ...draftStrokeRef.current,
                    points: [...draftStrokeRef.current.points, { x: wx, y: wy }],
                  };
                  draftStrokeRef.current = updated;
                  setDraftStroke(updated);
                  return;
                }

                if (isErasingWhiteboardRef.current && whiteboardTool === 'eraser') {
                  const { wx, wy } = screenToWorld(sx, sy, graph.leftViewport, W, H);
                  const radiusWorld =
                    ((graph.leftViewport.xMax - graph.leftViewport.xMin) / W) * 18;
                  if (
                    storeState.eraseWhiteboardAt(
                      wx,
                      wy,
                      radiusWorld,
                      !eraseSnapshotRecordedRef.current
                    )
                  ) {
                    eraseSnapshotRecordedRef.current = true;
                  }
                  return;
                }

                if (isBrushingLeftRef.current && brushActive) {
                  if (pendingTouchBrushLeftRef.current) {
                    const pending = pendingTouchBrushLeftRef.current;
                    if (Math.hypot(sx - pending.sx, sy - pending.sy) <= 6) {
                      return;
                    }
                    pendingTouchBrushLeftRef.current = null;
                    storeState.addDataPoint({ x: pending.wx, y: pending.wy, split: 'train' });
                  }
                  const distPx = Math.hypot(
                    sx - lastMouseLeftRef.current.x,
                    sy - lastMouseLeftRef.current.y
                  );
                  if (distPx >= 16) {
                    lastMouseLeftRef.current = { x: sx, y: sy };
                    const { wx, wy } = screenToWorld(sx, sy, graph.leftViewport, W, H);
                    storeState.addDataPoint({ x: wx, y: wy, split: 'train' });
                  }
                  return;
                }

                if (isDraggingProbeLeftRef.current) {
                  const { wx } = screenToWorld(sx, sy, graph.leftViewport, W, H);
                  storeState.setProbeX(wx);
                  return;
                }

                if (draggingPointIdRef.current) {
                  const { wx, wy } = screenToWorld(sx, sy, graph.leftViewport, W, H);
                  storeState.updateDataPoint(draggingPointIdRef.current, wx, wy);
                  return;
                }

                if (isPanningLeftRef.current) {
                  const dx = sx - lastMouseLeftRef.current.x;
                  const dy = sy - lastMouseLeftRef.current.y;
                  lastMouseLeftRef.current = { x: sx, y: sy };
                  storeState.setLeftViewport(
                    panViewport(graph.leftViewport, dx, dy, W, H)
                  );
                  return;
                }

                const hit = hitTestDataPoint(
                  sx,
                  sy,
                  graph.dataPoints,
                  graph.leftViewport,
                  W,
                  H
                );
                if (hit?.id !== graph.hoveredDataPointId) {
                  storeState.setHoveredDataPoint(hit?.id ?? null);
                }
              }}
              onPointerUp={(e) => {
                touchMapLeftRef.current.delete(e.pointerId);
                if (touchMapLeftRef.current.size < 2) {
                  prevPinchDistLeftRef.current = null;
                }
                if (
                  pendingTouchBrushLeftRef.current &&
                  pendingTouchBrushLeftRef.current.pointerId === e.pointerId
                ) {
                  const pending = pendingTouchBrushLeftRef.current;
                  pendingTouchBrushLeftRef.current = null;
                  storeState.addDataPoint({ x: pending.wx, y: pending.wy, split: 'train' });
                }
                if (
                  isErasingWhiteboardRef.current &&
                  whiteboardTool === 'eraser' &&
                  e.pointerType === 'touch' &&
                  !eraseSnapshotRecordedRef.current
                ) {
                  const rect = (e.currentTarget as HTMLCanvasElement).getBoundingClientRect();
                  const W = Math.max(rect.width, 1);
                  const H = Math.max(rect.height, 1);
                  const sx = e.clientX - rect.left;
                  const sy = e.clientY - rect.top;
                  const { wx, wy } = screenToWorld(sx, sy, graph.leftViewport, W, H);
                  const radiusWorld =
                    ((graph.leftViewport.xMax - graph.leftViewport.xMin) / W) * 18;
                  storeState.eraseWhiteboardAt(wx, wy, radiusWorld, true);
                }
                if (draftStrokeRef.current) {
                  storeState.addWhiteboardStroke(draftStrokeRef.current);
                  draftStrokeRef.current = null;
                  setDraftStroke(null);
                }
                isErasingWhiteboardRef.current = false;
                eraseSnapshotRecordedRef.current = false;
                draggingPointIdRef.current = null;
                isPanningLeftRef.current = false;
                isBrushingLeftRef.current = false;
                isDraggingProbeLeftRef.current = false;
              }}
              onPointerCancel={(e) => {
                touchMapLeftRef.current.delete(e.pointerId);
                prevPinchDistLeftRef.current = null;
                pendingTouchBrushLeftRef.current = null;
                draftStrokeRef.current = null;
                setDraftStroke(null);
                isErasingWhiteboardRef.current = false;
                eraseSnapshotRecordedRef.current = false;
                draggingPointIdRef.current = null;
                isPanningLeftRef.current = false;
                isBrushingLeftRef.current = false;
                isDraggingProbeLeftRef.current = false;
              }}
              onWheel={(e) => {
                e.preventDefault();
                const rect = (e.currentTarget as HTMLCanvasElement).getBoundingClientRect();
                const W = Math.max(rect.width, 1);
                const H = Math.max(rect.height, 1);
                const sx = e.clientX - rect.left;
                const sy = e.clientY - rect.top;
                const factor = e.deltaY > 0 ? 1.1 : 0.9;
                storeState.setLeftViewport(
                  zoomViewportAt(graph.leftViewport, factor, sx, sy, W, H)
                );
              }}
            />
            </div>

            {/* Top-Left & Top-Right Overlay Controls: Compact & Decluttered */}
            <div class="absolute top-2 left-2 right-2 z-20 flex items-start justify-between gap-1.5 pointer-events-none text-[11px]">
              {/* Left Compact Pill Row: 2D/3D Toggle, Reset, 1:1, Tangent Probe */}
              <div class="flex flex-wrap items-center gap-1 min-w-0 pointer-events-auto">
                {renderPaneMaximizeBtn('data')}
                {renderGraphDimensionToggle()}
                <button
                  type="button"
                  onClick={handleResetLeftViewport}
                  aria-label={t('reset_view_btn')}
                  class="flex items-center gap-1 px-2 py-0.5 rounded bg-white/90 dark:bg-neutral-900/90 border border-neutral-300 dark:border-neutral-700 text-neutral-700 dark:text-neutral-200 hover:border-orange-500 font-medium shadow-2xs transition-colors"
                  title={t('reset_view_tooltip')}
                >
                  <IconTarget class="w-3 h-3" />
                  <span class="hidden xl:inline">{t('reset_view_btn')}</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const nextLock = !(graph.lock1to1 ?? true);
                    storeState.setLock1to1(nextLock);
                    if (nextLock) {
                      storeState.setLeftViewport(
                        squareViewport(graph.leftViewport, leftSize.width, leftSize.height)
                      );
                    }
                  }}
                  class={`px-1.5 py-0.5 rounded font-mono font-semibold shadow-2xs transition-colors border ${
                    graph.lock1to1 !== false
                      ? 'bg-orange-500 text-white border-orange-500'
                      : 'bg-white/90 dark:bg-neutral-900/90 border-neutral-300 dark:border-neutral-700 text-neutral-600 dark:text-neutral-300 hover:border-orange-500'
                  }`}
                  title={t('lock_1to1_tooltip')}
                >
                  1:1
                </button>
                {(() => {
                  const activePrimaryVar =
                    curves.find(
                      (c) => c.exprId === fitLossExprId && c.visible && c.primaryVar
                    )?.primaryVar ||
                    curves.find((c) => c.visible && c.primaryVar)?.primaryVar ||
                    curves.find((c) => c.primaryVar)?.primaryVar ||
                    'x';
                  const displayVar =
                    activePrimaryVar === 'theta'
                      ? 'θ'
                      : activePrimaryVar === 'phi'
                      ? 'φ'
                      : activePrimaryVar === 'psi'
                      ? 'ψ'
                      : activePrimaryVar === 'omega'
                      ? 'ω'
                      : activePrimaryVar === 'mu'
                      ? 'μ'
                      : activePrimaryVar === 'lambda'
                      ? 'λ'
                      : activePrimaryVar === 'eta'
                      ? 'η'
                      : activePrimaryVar === 'alpha'
                      ? 'α'
                      : activePrimaryVar === 'beta'
                      ? 'β'
                      : activePrimaryVar === 'gamma'
                      ? 'γ'
                      : activePrimaryVar;
                  return (
                    <button
                      type="button"
                      onClick={() =>
                        storeState.setProbeX(graph.probeX === null ? 0.0 : null)
                      }
                      aria-pressed={graph.probeX !== null}
                      class={`px-2 py-0.5 rounded border font-medium shadow-2xs transition-colors ${
                        graph.probeX !== null
                          ? 'bg-orange-500 text-white border-orange-500'
                          : 'bg-white/90 dark:bg-neutral-900/90 border-neutral-300 dark:border-neutral-700 text-neutral-700 dark:text-neutral-200 hover:border-orange-500'
                      }`}
                      title={`Toggle draggable Tangent Probe on primary curve (${displayVar})`}
                    >
                      {graph.probeX !== null ? `Probe ${displayVar}₀=${graph.probeX.toFixed(2)}` : 'Probe'}
                    </button>
                  );
                })()}
                {graph.dataPoints.length > 0 && (
                  <button
                    type="button"
                    onClick={() => storeState.setShowResiduals(!graph.showResiduals)}
                    class={`px-1.5 py-0.5 rounded border font-mono font-semibold shadow-2xs transition-colors ${
                      graph.showResiduals
                        ? 'bg-orange-500 text-white border-orange-500'
                        : 'bg-white/90 dark:bg-neutral-900/90 border-neutral-300 dark:border-neutral-700 text-neutral-600 dark:text-neutral-300 hover:border-orange-500'
                    }`}
                    title={t('residuals_btn')}
                  >
                    r²
                  </button>
                )}
              </div>

              {/* Right: Compact Whiteboard Dropdown / Popover Toolbar */}
              <div
                onClick={(e) => e.stopPropagation()}
                class="relative flex flex-col items-end pointer-events-auto shrink-0"
              >
                <button
                  type="button"
                  onClick={() => {
                    setLeftToolsOpen((prev) => {
                      const next = !prev;
                      if (next) {
                        setLeft3DOptionsOpen(false);
                        setRightToolsOpen(false);
                      }
                      return next;
                    });
                  }}
                  aria-expanded={leftToolsOpen || whiteboardTool !== 'cursor'}
                  class={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md border font-semibold shadow-2xs transition-colors ${
                    leftToolsOpen || whiteboardTool !== 'cursor'
                      ? 'bg-orange-500 text-white border-orange-500'
                      : 'bg-white/90 dark:bg-neutral-900/90 border-neutral-300 dark:border-neutral-700 text-neutral-700 dark:text-neutral-200 hover:border-orange-500'
                  }`}
                  title="Toggle Whiteboard Drawing Tools"
                  aria-label={t('wb_menu_btn')}
                >
                  <span aria-hidden="true">✏️</span>
                  <span class="hidden xl:inline">{t('wb_menu_btn')}</span>
                  <span>{leftToolsOpen || whiteboardTool !== 'cursor' ? '▴' : '▾'}</span>
                </button>

                {(leftToolsOpen || whiteboardTool !== 'cursor') && (
                  <div class="absolute right-0 top-full mt-1.5 z-30 flex items-center gap-1 px-1.5 py-1 max-w-[calc(100vw-1.5rem)] overflow-x-auto whitespace-nowrap rounded-lg bg-white/95 dark:bg-neutral-900/95 border border-neutral-200 dark:border-neutral-800 shadow-lg">
                    {wbTools.map((tool) => {
                      const active = whiteboardTool === tool.id;
                      return (
                        <button
                          key={tool.id}
                          type="button"
                          onClick={() => {
                            storeState.setWhiteboardTool(tool.id);
                            if (tool.id === 'cursor') {
                              setLeftToolsOpen(false);
                            }
                          }}
                          class={`flex items-center gap-1 px-1.5 py-0.5 rounded font-medium transition-colors ${
                            active
                              ? 'bg-orange-500 text-white'
                              : 'text-neutral-600 dark:text-neutral-300 hover:bg-neutral-100 dark:hover:bg-neutral-800'
                          }`}
                          title={t(tool.labelKey)}
                        >
                          {tool.icon}
                          <span class="hidden md:inline">{t(tool.labelKey)}</span>
                        </button>
                      );
                    })}

                    {/* Color Swatches */}
                    <div class="flex items-center gap-1 px-1 border-l border-neutral-200 dark:border-neutral-700">
                      {WHITEBOARD_COLORS.map((col) => (
                        <button
                          key={col}
                          type="button"
                          onClick={() => {
                            storeState.setWhiteboardColor(col);
                            if (whiteboardTool === 'cursor' || whiteboardTool === 'eraser') {
                              storeState.setWhiteboardTool('pen');
                            }
                          }}
                          class={`w-3.5 h-3.5 rounded-full transition-transform ${
                            whiteboardColor === col
                              ? 'scale-125 ring-2 ring-neutral-900 dark:ring-white'
                              : 'opacity-75 hover:opacity-100'
                          }`}
                          style={{ backgroundColor: col }}
                          title={`Ink color ${col}`}
                        />
                      ))}
                    </div>

                    {/* Whiteboard Undo / Redo */}
                    {(whiteboardUndoStack.length > 0 || whiteboardRedoStack.length > 0) && (
                      <div class="flex items-center gap-0.5 pl-1 border-l border-neutral-200 dark:border-neutral-700">
                        <button
                          type="button"
                          disabled={whiteboardUndoStack.length === 0}
                          onClick={() => storeState.undoWhiteboard()}
                          class="flex items-center justify-center w-6 h-6 rounded text-neutral-600 dark:text-neutral-300 hover:bg-neutral-100 dark:hover:bg-neutral-800 disabled:opacity-35"
                          title={t('wb_undo')}
                          aria-label={t('wb_undo')}
                        >
                          <IconUndo class="w-3 h-3" />
                        </button>
                        <button
                          type="button"
                          disabled={whiteboardRedoStack.length === 0}
                          onClick={() => storeState.redoWhiteboard()}
                          class="flex items-center justify-center w-6 h-6 rounded text-neutral-600 dark:text-neutral-300 hover:bg-neutral-100 dark:hover:bg-neutral-800 disabled:opacity-35"
                          title={t('wb_redo')}
                          aria-label={t('wb_redo')}
                        >
                          <IconRedo class="w-3 h-3" />
                        </button>
                      </div>
                    )}

                    {whiteboardStrokes.length > 0 && (
                      <button
                        type="button"
                        onClick={() => storeState.clearWhiteboard()}
                        class="flex items-center gap-1 px-1.5 py-0.5 rounded text-red-600 dark:text-red-400 hover:bg-red-500/10 font-medium"
                        title={t('wb_clear')}
                      >
                        <IconTrash class="w-3 h-3" />
                      </button>
                    )}
                  </div>
                )}
              </div>
            </div>

            {/* Active Point Brush Floating Indicator Pill */}
            {brushActive && (
              <div class="absolute bottom-2.5 left-1/2 -translate-x-1/2 z-20 pointer-events-auto max-w-[calc(100%-1rem)]">
                <button
                  type="button"
                  onClick={() => storeState.setBrushActive(false)}
                  class="px-3 py-1 rounded-full bg-orange-500 hover:bg-orange-600 text-white text-[11px] font-semibold shadow-lg border border-orange-400/50 truncate transition-colors"
                >
                  {t('brush_active_pill')}
                </button>
              </div>
            )}
            </>
            )}
          </div>
        )}

        {/* RIGHT PANE: 3D WebGL2 Loss Surface + 2D Particle Overlay / Specialized ML View */}
        {showRight && (
          <div
            ref={rightContainerRef}
            class={`relative min-h-0 lg:min-h-[260px] h-full ${
              !showLeft ? 'md:col-span-2' : ''
            }`}
          >
            <div class="absolute inset-0 overflow-hidden">
            <canvas
              ref={rightGlCanvasRef}
              width={Math.round(rightSize.width * dpr)}
              height={Math.round(rightSize.height * dpr)}
              class={`w-full h-full block ${
                graph.rightViewportMode === 'loss_surface' ? '' : 'hidden'
              }`}
            />
            <canvas
              ref={rightOverlayCanvasRef}
              width={Math.round(rightSize.width * dpr)}
              height={Math.round(rightSize.height * dpr)}
              class="absolute inset-0 w-full h-full block cursor-pointer touch-none"
              onPointerDown={(e) => {
                if (graph.rightViewportMode !== 'loss_surface') return;
                const canvasEl = e.currentTarget as HTMLCanvasElement;
                try {
                  canvasEl.setPointerCapture?.(e.pointerId);
                } catch {
                  /* ignore synthetic pointerId in automated tests */
                }
                const rect = canvasEl.getBoundingClientRect();
                const W = Math.max(rect.width, 1);
                const H = Math.max(rect.height, 1);
                const sx = e.clientX - rect.left;
                const sy = e.clientY - rect.top;
                lastMouseRightRef.current = { x: sx, y: sy };

                if (e.pointerType === 'touch') {
                  touchMapRightRef.current.set(e.pointerId, { x: sx, y: sy });
                  if (touchMapRightRef.current.size >= 2) {
                    const pts = Array.from(touchMapRightRef.current.values());
                    prevPinchDistRightRef.current = Math.hypot(
                      pts[1].x - pts[0].x,
                      pts[1].y - pts[0].y
                    );
                    pendingTouchParamRightRef.current = null;
                    rightDragModeRef.current = 'none';
                    return;
                  }
                }

                if (e.shiftKey) {
                  rightDragModeRef.current = 'orbit';
                  return;
                }

                const is3D = graph.surface3DZScale > 0.01;
                if (is3D) {
                  const projParams = {
                    zScale: graph.surface3DZScale,
                    pitch: graph.surface3DOrbitPitch,
                    yaw: graph.surface3DOrbitYaw,
                    width: W,
                    height: H,
                  };
                  const currentNormH = sampleNormalizedSurfaceHeight(
                    w1,
                    w2,
                    graph.rightViewport,
                    lossGrid,
                    minLoss,
                    maxLoss,
                    trainLoss
                  );
                  const rawScreen = projectSurface3DPoint(
                    w1,
                    w2,
                    currentNormH,
                    graph.rightViewport,
                    projParams,
                    true
                  );
                  const pScreen = {
                    sx: Math.min(Math.max(rawScreen.sx, 8), Math.max(W - 8, 8)),
                    sy: Math.min(Math.max(rawScreen.sy, 8), Math.max(H - 8, 8)),
                  };
                  const distToParam = Math.hypot(sx - pScreen.sx, sy - pScreen.sy);
                  if (distToParam > 24) {
                    rightDragModeRef.current = 'orbit';
                    return;
                  }
                  rightDragModeRef.current = 'param';
                  const { wx, wy } = screenToWorldSurface3D(
                    sx,
                    sy,
                    graph.rightViewport,
                    projParams,
                    currentNormH,
                    lossGrid,
                    minLoss,
                    maxLoss
                  );
                  if (e.pointerType === 'touch') {
                    pendingTouchParamRightRef.current = { pointerId: e.pointerId, sx, sy, wx, wy };
                  } else {
                    updateRightParamsFromWorld(wx, wy);
                    storeState.updateOptimizerRace({
                      startW1: wx,
                      startW2: wy,
                      currentStep: graph.optimizerRace.steps,
                      playing: false,
                    });
                  }
                  return;
                }

                const { wx, wy } = screenToWorld(sx, sy, graph.rightViewport, W, H);
                if (graph.regularizationKind !== 'none') {
                  const normVal =
                    graph.regularizationKind === 'l1'
                      ? Math.abs(wx) + Math.abs(wy)
                      : Math.hypot(wx, wy);
                  if (Math.abs(normVal - graph.regularizationRadius) < 0.25) {
                    rightDragModeRef.current = 'reg_radius';
                    return;
                  }
                }

                rightDragModeRef.current = 'param';
                if (e.pointerType === 'touch') {
                  pendingTouchParamRightRef.current = { pointerId: e.pointerId, sx, sy, wx, wy };
                } else {
                  updateRightParamsFromWorld(wx, wy);
                  storeState.updateOptimizerRace({
                    startW1: wx,
                    startW2: wy,
                    currentStep: graph.optimizerRace.steps,
                    playing: false,
                  });
                }
              }}
              onPointerMove={(e) => {
                if (graph.rightViewportMode !== 'loss_surface') return;
                const rect = (e.currentTarget as HTMLCanvasElement).getBoundingClientRect();
                const W = Math.max(rect.width, 1);
                const H = Math.max(rect.height, 1);
                const sx = e.clientX - rect.left;
                const sy = e.clientY - rect.top;

                if (touchMapRightRef.current.has(e.pointerId)) {
                  touchMapRightRef.current.set(e.pointerId, { x: sx, y: sy });
                }

                // 2-Finger Touch Pinch-to-Zoom on Right Loss Surface / Contour Viewport
                if (touchMapRightRef.current.size >= 2) {
                  const pts = Array.from(touchMapRightRef.current.values());
                  const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
                  if (prevPinchDistRightRef.current && dist > 8) {
                    const factor = prevPinchDistRightRef.current / dist;
                    const is3D = graph.surface3DZScale > 0.01;
                    const midX = is3D ? W * 0.5 : (pts[0].x + pts[1].x) * 0.5;
                    const midY = is3D ? H * 0.5 : (pts[0].y + pts[1].y) * 0.5;
                    storeState.setRightViewport(
                      zoomViewportAt(graph.rightViewport, factor, midX, midY, W, H)
                    );
                  }
                  prevPinchDistRightRef.current = dist;
                  return;
                }

                if (rightDragModeRef.current === 'none') {
                  return;
                }

                if (pendingTouchParamRightRef.current) {
                  const pending = pendingTouchParamRightRef.current;
                  if (Math.hypot(sx - pending.sx, sy - pending.sy) <= 5) {
                    return;
                  }
                  pendingTouchParamRightRef.current = null;
                }

                if (rightDragModeRef.current === 'orbit') {
                  const dx = sx - lastMouseRightRef.current.x;
                  const dy = sy - lastMouseRightRef.current.y;
                  lastMouseRightRef.current = { x: sx, y: sy };
                  storeState.setOrbit3D(
                    graph.surface3DOrbitPitch + dy * 0.006,
                    graph.surface3DOrbitYaw + dx * 0.008
                  );
                  return;
                }

                const currentNormH =
                  graph.surface3DZScale > 0.01
                    ? sampleNormalizedSurfaceHeight(
                        w1,
                        w2,
                        graph.rightViewport,
                        lossGrid,
                        minLoss,
                        maxLoss,
                        trainLoss
                      )
                    : 0.5;
                const { wx, wy } =
                  graph.surface3DZScale > 0.01
                    ? screenToWorldSurface3D(
                        sx,
                        sy,
                        graph.rightViewport,
                        {
                          zScale: graph.surface3DZScale,
                          pitch: graph.surface3DOrbitPitch,
                          yaw: graph.surface3DOrbitYaw,
                          width: W,
                          height: H,
                        },
                        currentNormH,
                        lossGrid,
                        minLoss,
                        maxLoss
                      )
                    : screenToWorld(sx, sy, graph.rightViewport, W, H);
                if (rightDragModeRef.current === 'reg_radius') {
                  const nextRadius =
                    graph.regularizationKind === 'l1'
                      ? Math.abs(wx) + Math.abs(wy)
                      : Math.hypot(wx, wy);
                  storeState.setRegularization(
                    graph.regularizationKind,
                    Math.min(Math.max(nextRadius, 0.2), 4.0)
                  );
                  return;
                }

                updateRightParamsFromWorld(wx, wy);
                storeState.updateOptimizerRace({
                  startW1: wx,
                  startW2: wy,
                  currentStep: graph.optimizerRace.steps,
                  playing: false,
                });
              }}
              onPointerUp={(e) => {
                touchMapRightRef.current.delete(e.pointerId);
                if (touchMapRightRef.current.size < 2) {
                  prevPinchDistRightRef.current = null;
                }
                if (
                  pendingTouchParamRightRef.current &&
                  pendingTouchParamRightRef.current.pointerId === e.pointerId
                ) {
                  const pending = pendingTouchParamRightRef.current;
                  pendingTouchParamRightRef.current = null;
                  updateRightParamsFromWorld(pending.wx, pending.wy);
                  storeState.updateOptimizerRace({
                    startW1: pending.wx,
                    startW2: pending.wy,
                    currentStep: graph.optimizerRace.steps,
                    playing: false,
                  });
                }
                rightDragModeRef.current = 'none';
              }}
              onPointerCancel={(e) => {
                touchMapRightRef.current.delete(e.pointerId);
                prevPinchDistRightRef.current = null;
                pendingTouchParamRightRef.current = null;
                rightDragModeRef.current = 'none';
              }}
              onWheel={(e) => {
                if (graph.rightViewportMode !== 'loss_surface') return;
                e.preventDefault();
                const rect = (e.currentTarget as HTMLCanvasElement).getBoundingClientRect();
                const W = Math.max(rect.width, 1);
                const H = Math.max(rect.height, 1);
                const is3D = graph.surface3DZScale > 0.01;
                const sx = is3D ? W * 0.5 : e.clientX - rect.left;
                const sy = is3D ? H * 0.5 : e.clientY - rect.top;
                const factor = e.deltaY > 0 ? 1.1 : 0.9;
                storeState.setRightViewport(
                  zoomViewportAt(graph.rightViewport, factor, sx, sy, W, H)
                );
              }}
            />
            </div>

            {/* Top-Left Live Train/Test Loss Badges & Compact 3D Options Menu [FR-4.1, FR-4.3] */}
            <div class="absolute top-2 left-2 right-2 z-20 flex items-start justify-between gap-1.5 pointer-events-none text-[11px]">
              <div class="flex flex-wrap items-center gap-1 min-w-0 pointer-events-auto">
                {renderPaneMaximizeBtn('loss')}
                {graph.rightViewportMode === 'loss_surface' && (
                  <button
                    type="button"
                    onClick={handleResetRightViewport}
                    aria-label={t('reset_view_btn')}
                    class="flex items-center gap-1 px-2 py-0.5 rounded bg-white/90 dark:bg-neutral-900/90 border border-neutral-300 dark:border-neutral-700 text-neutral-700 dark:text-neutral-200 hover:border-orange-500 font-medium shadow-2xs transition-colors"
                    title={t('reset_view_tooltip')}
                  >
                    <IconTarget class="w-3 h-3" />
                    <span class="hidden xl:inline">{t('reset_view_btn')}</span>
                  </button>
                )}
                {graph.rightViewportMode === 'loss_surface' && (
                  <>
                    <span class="px-2 py-0.5 rounded bg-white/90 dark:bg-neutral-900/90 border border-neutral-200 dark:border-neutral-800 font-mono font-bold text-orange-600 dark:text-orange-400 shadow-2xs">
                      Loss:{' '}
                      {!Number.isFinite(trainLoss)
                        ? '—'
                        : Math.abs(trainLoss) >= 1e4
                          ? trainLoss.toExponential(2)
                          : trainLoss.toFixed(4)}
                    </span>
                    {testLoss > 0 && (
                      <span class="px-2 py-0.5 rounded bg-white/90 dark:bg-neutral-900/90 border border-neutral-200 dark:border-neutral-800 font-mono font-bold text-blue-600 dark:text-blue-400 shadow-2xs">
                        Test:{' '}
                        {!Number.isFinite(testLoss)
                          ? '—'
                          : Math.abs(testLoss) >= 1e4
                            ? testLoss.toExponential(2)
                            : testLoss.toFixed(4)}
                      </span>
                    )}
                  </>
                )}
                {graph.rightViewportMode === 'loss_surface' && (
                  <button
                    type="button"
                    onClick={() =>
                      storeState.setOrbit3D(
                        graph.surface3DOrbitPitch,
                        graph.surface3DOrbitYaw,
                        graph.surface3DZScale > 0.01 ? 0.0 : 0.65
                      )
                    }
                    class="px-2 py-0.5 rounded bg-white/90 dark:bg-neutral-900/90 border border-neutral-300 dark:border-neutral-700 hover:border-orange-500 font-semibold shadow-2xs"
                    title="Toggle 2D Contour vs 3D Surface Projection (Shift+drag to orbit)"
                  >
                    {graph.surface3DZScale > 0.01 ? '3D Orbit' : '2D Contour'}
                  </button>
                )}
              </div>

              {renderRightOptionsMenu()}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
