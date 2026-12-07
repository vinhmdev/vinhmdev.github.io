/**
 * 2x DPI High-Resolution PNG Graph Exporter.
 *
 * Composites the Left Data/Function Canvas (with Whiteboard annotations),
 * Right WebGL2 Surface Canvas, Right 2D Particle Overlay Canvas, and
 * Title/Formula Header into a single publication-ready `.png` image.
 */

export function exportDualViewportPng(opts: {
  leftCanvas: HTMLCanvasElement | null;
  leftMath3DCanvas?: HTMLCanvasElement | null;
  rightGlCanvas: HTMLCanvasElement | null;
  rightOverlayCanvas: HTMLCanvasElement | null;
  title: string;
  primaryLatex: string;
  isDark: boolean;
}): void {
  const {
    leftCanvas,
    leftMath3DCanvas = null,
    rightGlCanvas,
    rightOverlayCanvas,
    title,
    primaryLatex,
    isDark,
  } = opts;
  const isVisibleCanvas = (
    c: HTMLCanvasElement | null | undefined
  ): c is HTMLCanvasElement =>
    Boolean(c && !c.classList.contains('hidden') && c.width > 0 && c.height > 0);

  const activeLeftCanvas = isVisibleCanvas(leftMath3DCanvas)
    ? leftMath3DCanvas
    : isVisibleCanvas(leftCanvas)
      ? leftCanvas
      : null;
  const visibleRightOverlay = isVisibleCanvas(rightOverlayCanvas) ? rightOverlayCanvas : null;
  const visibleRightGl = isVisibleCanvas(rightGlCanvas) ? rightGlCanvas : null;

  if (!activeLeftCanvas && !visibleRightOverlay && !visibleRightGl) return;

  const activeCanvas = activeLeftCanvas ?? visibleRightOverlay ?? visibleRightGl;
  const dpr =
    activeCanvas && activeCanvas.clientWidth > 0
      ? Math.max(activeCanvas.width / activeCanvas.clientWidth, 1)
      : typeof window !== 'undefined'
        ? Math.max(window.devicePixelRatio || 1, 2)
        : 2;

  const headerH = Math.round(56 * dpr);
  const lW = activeLeftCanvas?.width ?? 0;
  const lH = activeLeftCanvas?.height ?? 0;
  const rawRW = visibleRightOverlay?.width ?? visibleRightGl?.width ?? 0;
  const rawRH = visibleRightOverlay?.height ?? visibleRightGl?.height ?? 0;

  // Match right pane height to left pane in Split mode if DPR caps differ (e.g. 2x WebGL vs 3x 2D)
  const scaleRight = lH > 0 && rawRH > 0 && lH !== rawRH ? lH / rawRH : 1;
  const rW = Math.round(rawRW * scaleRight);
  const rH = Math.round(rawRH * scaleRight);

  const totalW = lW + rW;
  const maxPaneH = Math.max(lH, rH);
  if (totalW <= 0 || maxPaneH <= 0) return;

  const outCanvas = document.createElement('canvas');
  outCanvas.width = totalW;
  outCanvas.height = maxPaneH + headerH;

  const ctx = outCanvas.getContext('2d');
  if (!ctx) return;

  ctx.fillStyle = isDark ? '#171717' : '#fafafa';
  ctx.fillRect(0, 0, outCanvas.width, outCanvas.height);

  // Header bar scaled to HiDPI
  ctx.fillStyle = isDark ? '#f5f5f5' : '#171717';
  ctx.font = `bold ${Math.round(18 * dpr)}px Inter, system-ui, sans-serif`;
  ctx.fillText(
    `${title}  —  ${primaryLatex}`,
    Math.round(20 * dpr),
    Math.round(35 * dpr)
  );

  if (activeLeftCanvas && lW > 0) {
    ctx.drawImage(activeLeftCanvas, 0, headerH, lW, lH);
  }
  if (visibleRightGl && rW > 0) {
    ctx.drawImage(visibleRightGl, lW, headerH, rW, rH);
  }
  if (visibleRightOverlay && rW > 0) {
    ctx.drawImage(visibleRightOverlay, lW, headerH, rW, rH);
  }

  const dataUrl = outCanvas.toDataURL('image/png');
  const a = document.createElement('a');
  a.href = dataUrl;
  a.download = 'graphstudio-export.png';
  a.click();
}
