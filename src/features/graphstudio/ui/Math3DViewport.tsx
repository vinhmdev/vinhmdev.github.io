/**
 * Lazy-Loaded 3D Mathematical Graphing Viewport (Three.js).
 *
 * SSR-safe: statically imports zero Three.js runtime code. Dynamically imports
 * `../renderers/math3d/math3d-engine` inside `useEffect` only when mounted in the browser.
 */
import type { JSX, RefObject } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import {
  computeDefaultCamera3D,
  DEFAULT_CAMERA_3D,
  DEFAULT_VIEWPORT_3D,
  type Math3DEngineController,
  type Math3DViewPreset,
} from '../renderers/math3d/three-types';
import { t } from '../scripts/i18n-client';
import type { GraphStoreState } from '../state/store';
import { IconTarget } from './icons';

interface Math3DViewportProps {
  storeState: GraphStoreState;
  isDark: boolean;
  width: number;
  height: number;
  dpr: number;
  canvasRef: RefObject<HTMLCanvasElement | null>;
  topLeftPrefix?: JSX.Element | null;
  topRightSlot?: JSX.Element | null;
}

export function Math3DViewport({
  storeState,
  isDark,
  width,
  height,
  dpr,
  canvasRef,
  topLeftPrefix,
  topRightSlot,
}: Math3DViewportProps): JSX.Element {
  const { graph, math3DPackets, math3DProbe } = storeState;
  const engineRef = useRef<Math3DEngineController | null>(null);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');

  const bounds = graph.viewport3D ?? DEFAULT_VIEWPORT_3D;
  const projection = graph.camera3D?.projection ?? DEFAULT_CAMERA_3D.projection;
  const showAxes = graph.show3DAxes !== false;
  const showBox = graph.show3DBox !== false;
  const showGrid = graph.show3DGrid !== false;
  const showProbe = graph.show3DProbe === true;
  const aspectMode = graph.aspectMode3D ?? 'equal';

  // Keep latest props in a ref so the async dynamic import() callback always
  // initializes the Three.js engine with the freshest packets, dimensions, and flags.
  const latestRef = useRef({
    bounds,
    camera: graph.camera3D ?? computeDefaultCamera3D(bounds, projection),
    isDark,
    showAxes,
    showBox,
    showGrid,
    showProbe,
    aspectMode,
    width,
    height,
    dpr,
    math3DPackets,
    setCamera3D: storeState.setCamera3D,
    setMath3DProbe: storeState.setMath3DProbe,
  });
  latestRef.current = {
    bounds,
    camera: graph.camera3D ?? computeDefaultCamera3D(bounds, projection),
    isDark,
    showAxes,
    showBox,
    showGrid,
    showProbe,
    aspectMode,
    width,
    height,
    dpr,
    math3DPackets,
    setCamera3D: storeState.setCamera3D,
    setMath3DProbe: storeState.setMath3DProbe,
  };
  const lastEmittedCamRef = useRef<typeof graph.camera3D | null>(null);

  // Dynamically load Three.js engine in browser only
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const canvas = canvasRef.current;
    if (!canvas) return;

    let cancelled = false;
    setStatus('loading');

    import('../renderers/math3d/math3d-engine')
      .then(({ createMath3DEngine }) => {
        if (cancelled) return;
        try {
          const cur = latestRef.current;
          const ctrl = createMath3DEngine(canvas, {
            bounds: cur.bounds,
            camera: cur.camera,
            flags: {
              isDark: cur.isDark,
              showAxes: cur.showAxes,
              showBox: cur.showBox,
              showGrid: cur.showGrid,
              showProbe: cur.showProbe,
              aspectMode: cur.aspectMode,
            },
            onCameraChange: (cam) => {
              lastEmittedCamRef.current = cam;
              latestRef.current.setCamera3D(cam);
            },
            onProbeChange: (probe) => {
              latestRef.current.setMath3DProbe(probe);
            },
          });
          engineRef.current = ctrl;
          ctrl.resize(cur.width, cur.height, cur.dpr);
          ctrl.setPackets(cur.math3DPackets);
          ctrl.renderNow();
          setStatus('ready');
        } catch {
          setStatus('error');
        }
      })
      .catch(() => {
        if (!cancelled) setStatus('error');
      });

    return () => {
      cancelled = true;
      engineRef.current?.dispose();
      engineRef.current = null;
    };
  }, []);

  // Sync packets
  useEffect(() => {
    engineRef.current?.setPackets(math3DPackets);
  }, [math3DPackets]);

  // Clear stale 3D probe visuals when store clears probe (e.g., template switch / reset)
  useEffect(() => {
    if (math3DProbe === null) {
      engineRef.current?.clearProbeVisuals();
    }
  }, [math3DProbe]);

  // Sync domain bounds
  useEffect(() => {
    engineRef.current?.setBounds(bounds);
  }, [bounds.xMin, bounds.xMax, bounds.yMin, bounds.yMax, bounds.zMin, bounds.zMax]);

  // Sync flags & theme
  useEffect(() => {
    engineRef.current?.setFlags({
      isDark,
      showAxes,
      showBox,
      showGrid,
      showProbe,
      aspectMode,
    });
  }, [isDark, showAxes, showBox, showGrid, showProbe, aspectMode]);

  // Sync camera projection and external camera changes (e.g., URL hash load / undo / template switch)
  useEffect(() => {
    const cam = graph.camera3D;
    if (cam && cam !== lastEmittedCamRef.current) {
      engineRef.current?.setCamera(cam);
    } else {
      engineRef.current?.setProjection(projection);
    }
  }, [graph.camera3D, projection]);

  // Sync latest compute time to read-only debug hook
  useEffect(() => {
    engineRef.current?.setLastComputeMs?.(storeState.computeDurationMs);
  }, [storeState.computeDurationMs]);

  // Sync resize
  useEffect(() => {
    engineRef.current?.resize(width, height, dpr);
  }, [width, height, dpr]);

  const handlePreset = (preset: Math3DViewPreset): void => {
    engineRef.current?.setViewPreset(preset);
  };

  const handleToggleProjection = (): void => {
    const nextProj = projection === 'perspective' ? 'orthographic' : 'perspective';
    const cur =
      engineRef.current?.getCamera() ??
      graph.camera3D ??
      computeDefaultCamera3D(bounds, projection);
    storeState.setCamera3D({ ...cur, projection: nextProj });
  };

  const presets: { id: Math3DViewPreset; labelKey: string }[] = [
    { id: 'iso', labelKey: 'math3d_preset_iso' },
    { id: 'xy', labelKey: 'math3d_preset_xy' },
    { id: 'xz', labelKey: 'math3d_preset_xz' },
    { id: 'yz', labelKey: 'math3d_preset_yz' },
  ];

  return (
    <div class="absolute inset-0 select-none">
      <div class="absolute inset-0 overflow-hidden">
        <canvas
          ref={canvasRef}
          data-testid="math3d-canvas"
          class="w-full h-full block cursor-grab active:cursor-grabbing touch-none"
        />

        {/* Loading / WebGL Error Overlay */}
        {status === 'loading' && (
          <div class="pointer-events-none absolute inset-0 flex items-center justify-center bg-neutral-50/60 dark:bg-neutral-950/60 backdrop-blur-[1px]">
            <span class="px-3 py-1.5 rounded-full bg-white/95 dark:bg-neutral-900/95 border border-neutral-200 dark:border-neutral-800 text-xs font-semibold text-neutral-600 dark:text-neutral-300 shadow-sm">
              {t('math3d_loading')}
            </span>
          </div>
        )}
        {status === 'error' && (
          <div class="absolute inset-0 flex items-center justify-center p-4 bg-neutral-100/90 dark:bg-neutral-950/90">
            <p class="px-3.5 py-2 rounded-lg border border-red-400/50 bg-red-500/10 text-xs font-semibold text-red-600 dark:text-red-400">
              {t('math3d_webgl_error')}
            </p>
          </div>
        )}
      </div>

      {/* Top-Left & Top-Right Overlay Controls: Aligned with 2D Pane Layout */}
      <div
        data-testid="math3d-top-toolbar"
        class="absolute top-2 left-2 right-2 z-20 flex items-start justify-between gap-1.5 pointer-events-none text-[11px]"
      >
        <div class="flex flex-wrap items-center gap-1 min-w-0 pointer-events-auto">
          {topLeftPrefix}
          <button
            type="button"
            onClick={() => handlePreset('reset')}
            aria-label={t('math3d_preset_reset')}
            class="flex items-center gap-1 px-2 py-0.5 rounded bg-white/90 dark:bg-neutral-900/90 border border-neutral-300 dark:border-neutral-700 text-neutral-700 dark:text-neutral-200 hover:border-orange-500 font-medium shadow-2xs transition-colors"
            title={t('math3d_preset_reset')}
          >
            <IconTarget class="w-3 h-3" />
            <span class="hidden xl:inline">{t('math3d_preset_reset')}</span>
          </button>

          <div class="inline-flex rounded border border-neutral-300 dark:border-neutral-700 bg-white/90 dark:bg-neutral-900/90 overflow-hidden shadow-2xs">
            {presets.map((p) => (
              <button
                key={p.id}
                type="button"
                onClick={() => handlePreset(p.id)}
                class="px-1.5 py-0.5 font-mono font-semibold text-neutral-700 dark:text-neutral-200 hover:bg-orange-500/15 hover:text-orange-600 dark:hover:text-orange-400 border-r last:border-r-0 border-neutral-200 dark:border-neutral-800 transition-colors"
                title={t(p.labelKey)}
              >
                {t(p.labelKey)}
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={handleToggleProjection}
            aria-pressed={projection === 'orthographic'}
            class={`px-2 py-0.5 rounded border font-medium shadow-2xs transition-colors ${
              projection === 'orthographic'
                ? 'bg-orange-500 text-white border-orange-500'
                : 'bg-white/90 dark:bg-neutral-900/90 border-neutral-300 dark:border-neutral-700 text-neutral-700 dark:text-neutral-200 hover:border-orange-500'
            }`}
            title="Toggle Perspective / Orthographic camera"
          >
            {projection === 'orthographic' ? t('math3d_proj_ortho') : t('math3d_proj_persp')}
          </button>

          <button
            type="button"
            onClick={() => storeState.setMath3DFlags({ show3DProbe: !showProbe })}
            aria-pressed={showProbe}
            class={`px-2 py-0.5 rounded border font-medium shadow-2xs transition-colors ${
              showProbe
                ? 'bg-orange-500 text-white border-orange-500'
                : 'bg-white/90 dark:bg-neutral-900/90 border-neutral-300 dark:border-neutral-700 text-neutral-700 dark:text-neutral-200 hover:border-orange-500'
            }`}
            title={t('math3d_probe_hint')}
          >
            {t('math3d_probe_btn')}
          </button>
        </div>

        {topRightSlot}
      </div>

      {/* Bottom-Right Surface / Curve / Point / Vector Probe HUD */}
      {showProbe && (
        <div
          data-testid="math3d-probe-hud"
          class="absolute bottom-2.5 right-2.5 z-20 max-w-[280px] rounded-lg border border-neutral-200 dark:border-neutral-800 bg-white/95 dark:bg-neutral-900/95 shadow-lg px-2.5 py-2 text-[11px] pointer-events-auto"
        >
          {math3DProbe ? (
            <div class="flex flex-col gap-1 font-mono">
              <div class="flex items-center justify-between gap-2">
                <span class="flex items-center gap-1.5 font-sans font-bold text-neutral-800 dark:text-neutral-100 truncate">
                  <span
                    class="w-2 h-2 rounded-full shrink-0"
                    style={{ backgroundColor: math3DProbe.color }}
                  />
                  <span class="truncate">{math3DProbe.label || 'Object'}</span>
                </span>
                <button
                  type="button"
                  onClick={() => engineRef.current?.clearProbe()}
                  class="text-neutral-400 hover:text-neutral-700 dark:hover:text-neutral-200 px-1"
                  aria-label="Clear probe"
                >
                  ×
                </button>
              </div>
              <div class="text-neutral-700 dark:text-neutral-200">
                P = ({math3DProbe.x.toFixed(2)}, {math3DProbe.y.toFixed(2)},{' '}
                {math3DProbe.z.toFixed(2)})
              </div>
              {math3DProbe.targetKind === 'curve' ? (
                <>
                  {math3DProbe.paramT !== undefined && (
                    <div class="text-neutral-500 dark:text-neutral-400 text-[10px]">
                      t = {math3DProbe.paramT.toFixed(3)}
                    </div>
                  )}
                  {math3DProbe.tangent && (
                    <div class="text-orange-600 dark:text-orange-400 text-[10px] font-semibold">
                      r&apos;(t) = ({math3DProbe.tangent[0].toFixed(2)},{' '}
                      {math3DProbe.tangent[1].toFixed(2)},{' '}
                      {math3DProbe.tangent[2].toFixed(2)})
                    </div>
                  )}
                  {math3DProbe.speed !== undefined && (
                    <div class="text-neutral-600 dark:text-neutral-300 text-[10px]">
                      |r&apos;(t)| = {math3DProbe.speed.toFixed(3)}
                    </div>
                  )}
                </>
              ) : math3DProbe.targetKind === 'vector' ? (
                <div class="text-orange-600 dark:text-orange-400 text-[10px] font-semibold">
                  |v| = {(math3DProbe.speed ?? 0).toFixed(3)}
                </div>
              ) : math3DProbe.targetKind === 'point' ? null : (
                <>
                  <div class="text-neutral-500 dark:text-neutral-400 text-[10px]">
                    n̂ = ({math3DProbe.nx.toFixed(2)}, {math3DProbe.ny.toFixed(2)},{' '}
                    {math3DProbe.nz.toFixed(2)})
                  </div>
                  {math3DProbe.dzdx !== undefined && math3DProbe.dzdy !== undefined && (
                    <div class="text-orange-600 dark:text-orange-400 text-[10px] font-semibold">
                      ∂z/∂x = {math3DProbe.dzdx.toFixed(3)} · ∂z/∂y = {math3DProbe.dzdy.toFixed(3)}
                    </div>
                  )}
                </>
              )}
            </div>
          ) : (
            <p class="text-neutral-500 dark:text-neutral-400 text-[10px] leading-snug">
              {t('math3d_probe_hint')}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
