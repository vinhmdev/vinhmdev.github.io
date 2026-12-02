/**
 * Adaptive Interactive LOD Controller for Math 3D implicit meshing (`meshImplicitSurfaceNets`).
 *
 * Drops implicit meshing resolution (32 -> 20 via `interactive: true`) while any slider is
 * playing or actively scrubbed/dragged, then settles cleanly back to full resolution (`32`)
 * immediately on pointer release / pause / `once`-mode completion or after a 150ms idle window.
 */
import type { GraphStateV2, SliderState } from '../types/state';

export const RAPID_DRAG_WINDOW_MS = 180;
export const LOD_SETTLE_DELAY_MS = 150;

export interface InteractiveLodControllerOptions {
  dispatch: (graph: GraphStateV2, interactive: boolean) => void;
  getLatestGraph: () => GraphStateV2;
  now?: () => number;
  rapidDragWindowMs?: number;
  settleDelayMs?: number;
}

export interface InteractiveLodController {
  schedule: (
    graph: GraphStateV2,
    sliderScrubbing: boolean,
    nonSliderFieldsChanged: boolean
  ) => void;
  dispose: () => void;
}

function buildSliderMetaSignature(sliders: Record<string, SliderState>): string {
  const keys = Object.keys(sliders);
  if (keys.length === 0) return '';
  let sig = '';
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    const sl = sliders[k];
    sig += `${k}:${sl.min}:${sl.max}:${sl.domainMode ?? 'free'}:${sl.playing ? 1 : 0}|`;
  }
  return sig;
}

export function createInteractiveLodController(
  options: InteractiveLodControllerOptions
): InteractiveLodController {
  const {
    dispatch,
    getLatestGraph,
    rapidDragWindowMs = RAPID_DRAG_WINDOW_MS,
    settleDelayMs = LOD_SETTLE_DELAY_MS,
  } = options;
  const getNow =
    options.now ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));

  let prevSliderValues: Record<string, number> = {};
  let prevSliderMetaSig: string | null = null;
  let lastSliderChangeAt = Number.NEGATIVE_INFINITY;
  let lastDispatchedInteractive = false;
  let settleTimer: ReturnType<typeof setTimeout> | null = null;

  const clearSettleTimer = (): void => {
    if (settleTimer !== null) {
      clearTimeout(settleTimer);
      settleTimer = null;
    }
  };

  return {
    schedule(graph, sliderScrubbing, nonSliderFieldsChanged) {
      clearSettleTimer();

      const anySliderPlaying = Object.values(graph.sliders).some((sl) => sl.playing);

      let sliderValueChanged = false;
      const nextVals: Record<string, number> = {};
      for (const [k, sl] of Object.entries(graph.sliders)) {
        nextVals[k] = sl.value;
        if (prevSliderValues[k] !== undefined && prevSliderValues[k] !== sl.value) {
          sliderValueChanged = true;
        }
      }
      prevSliderValues = nextVals;

      const metaSig = buildSliderMetaSignature(graph.sliders);
      const sliderMetaChanged = prevSliderMetaSig === null || metaSig !== prevSliderMetaSig;
      prevSliderMetaSig = metaSig;

      const now = getNow();
      let isRapidSliderDrag = false;
      if (sliderValueChanged && !anySliderPlaying) {
        if (now - lastSliderChangeAt < rapidDragWindowMs) {
          isRapidSliderDrag = true;
        }
        lastSliderChangeAt = now;
      }

      const isMath3DActive =
        graph.rightViewportMode === 'math_3d' && graph.viewMode !== 'inference';
      const isDraggingSlider = sliderValueChanged && (sliderScrubbing || isRapidSliderDrag);
      const interactive = isMath3DActive && (anySliderPlaying || isDraggingSlider);

      // Skip redundant full-res compute on no-op pointerup commit after settle already ran
      if (
        !nonSliderFieldsChanged &&
        !sliderValueChanged &&
        !sliderMetaChanged &&
        !interactive &&
        !lastDispatchedInteractive
      ) {
        return;
      }

      lastDispatchedInteractive = interactive;
      dispatch(graph, interactive);

      if (interactive && !anySliderPlaying) {
        settleTimer = setTimeout(() => {
          settleTimer = null;
          const latest = getLatestGraph();
          const stillPlaying = Object.values(latest.sliders).some((sl) => sl.playing);
          if (
            !stillPlaying &&
            latest.rightViewportMode === 'math_3d' &&
            latest.viewMode !== 'inference'
          ) {
            lastDispatchedInteractive = false;
            dispatch(latest, false);
          }
        }, settleDelayMs);
      }
    },

    dispose() {
      clearSettleTimer();
    },
  };
}
