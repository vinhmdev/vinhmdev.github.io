import { expect, test, type Page, type TestInfo } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { deflateRawSync } from 'node:zlib';

function resolveScreenshotPath(testInfo: TestInfo, filename: string): string {
  const customDir = process.env.PLAYWRIGHT_SCREENSHOT_DIR;
  return customDir ? join(customDir, filename) : testInfo.outputPath(filename);
}

function encodeCompactUrlHash(payload: Record<string, unknown>): string {
  const raw = deflateRawSync(Buffer.from(JSON.stringify(payload), 'utf8'));
  return `#v2.dr.${raw.toString('base64url')}`;
}

interface ErrorCollector {
  consoleErrors: string[];
  pageErrors: string[];
  webglWarnings: string[];
}

function attachErrorListeners(page: Page): ErrorCollector {
  const collector: ErrorCollector = {
    consoleErrors: [],
    pageErrors: [],
    webglWarnings: [],
  };
  page.on('console', (msg) => {
    const text = msg.text();
    if (msg.type() === 'error') {
      collector.consoleErrors.push(text);
    } else if (
      msg.type() === 'warning' &&
      /webgl|three\.js|shader|program|framebuffer|context lost/i.test(text) &&
      !/GPU stall due to ReadPixels/i.test(text)
    ) {
      collector.webglWarnings.push(text);
    }
  });
  page.on('pageerror', (err) => {
    collector.pageErrors.push(err.message);
  });
  return collector;
}

function assertNoErrors(collector: ErrorCollector): void {
  expect(collector.pageErrors, `pageerror(s): ${collector.pageErrors.join(' | ')}`).toEqual([]);
  expect(
    collector.consoleErrors,
    `console.error(s): ${collector.consoleErrors.join(' | ')}`
  ).toEqual([]);
  expect(
    collector.webglWarnings,
    `WebGL warning(s): ${collector.webglWarnings.join(' | ')}`
  ).toEqual([]);
}

async function waitFor3DEngine(page: Page): Promise<void> {
  await page.waitForSelector('[data-testid="math3d-canvas"]');
  await page.waitForFunction(() => Boolean(window.__GS_DEBUG__), { timeout: 20_000 });
  await page.waitForTimeout(250);
}

async function switchTo3D(page: Page): Promise<void> {
  const btn3d = page.locator('[data-testid="graph-dimension-toggle"] button', { hasText: '3D' });
  await btn3d.click();
  await waitFor3DEngine(page);
}

async function openExpressionInput(page: Page, which: 'first' | 'last'): Promise<void> {
  const input = page.locator('input[placeholder*="f(t)=sin(t)"]');
  if ((await input.count()) > 0) return;
  const formulaBtn = page.locator('button[title="Click to edit raw LaTeX / mathematical formula"]');
  await (which === 'first' ? formulaBtn.first() : formulaBtn.last()).click();
}

async function clearAndAddExpression(page: Page, latex: string): Promise<void> {
  const clearBtn = page.locator('button[title="Clear all expressions"]').first();
  if (await clearBtn.isEnabled()) {
    await clearBtn.click();
  }
  const addBtn = page.locator('button', { hasText: 'Add function' }).first();
  await addBtn.click();
  await openExpressionInput(page, 'first');
  const input = page.locator('input[placeholder*="f(t)=sin(t)"]').first();
  await input.fill(latex);
  await input.press('Enter');
  await waitFor3DEngine(page);
  await page.waitForTimeout(250);
}

async function addExtraExpression(page: Page, latex: string): Promise<void> {
  const addBtn = page.locator('button', { hasText: 'Add function' }).first();
  await addBtn.click();
  await openExpressionInput(page, 'last');
  const input = page.locator('input[placeholder*="f(t)=sin(t)"]').last();
  await input.fill(latex);
  await input.press('Enter');
  await page.waitForTimeout(250);
}

interface PixelStats {
  orangeCount: number;
  width: number;
  height: number;
  transitionsAlongMidRow: number;
  midRowOrangeCount: number;
  boxMinX: number;
  boxMaxX: number;
  boxMinY: number;
  boxMaxY: number;
  midGapOrangeCount: number;
}

async function scanCanvasOrangePixels(
  page: Page,
  options?: { midGapYFrac?: number }
): Promise<PixelStats> {
  return page.evaluate((opts) => {
    const canvas = document.querySelector('[data-testid="math3d-canvas"]') as HTMLCanvasElement;
    if (!canvas) throw new Error('math3d-canvas not found');
    const off = document.createElement('canvas');
    off.width = canvas.width;
    off.height = canvas.height;
    const ctx = off.getContext('2d')!;
    ctx.drawImage(canvas, 0, 0);
    const { data, width, height } = ctx.getImageData(0, 0, off.width, off.height);

    const isOrange = (i: number): boolean => {
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      // #f97316 (with shading/AA tolerance)
      return r > 180 && g > 70 && g < 165 && b < 85 && r - b > 120;
    };

    let orangeCount = 0;
    let boxMinX = width;
    let boxMaxX = -1;
    let boxMinY = height;
    let boxMaxY = -1;

    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const idx = (y * width + x) * 4;
        if (isOrange(idx)) {
          orangeCount++;
          if (x < boxMinX) boxMinX = x;
          if (x > boxMaxX) boxMaxX = x;
          if (y < boxMinY) boxMinY = y;
          if (y > boxMaxY) boxMaxY = y;
        }
      }
    }

    // Count transitions along the horizontal center band (for dashed lines viewed in XY)
    const midY = Math.floor(height * 0.5);
    let transitionsAlongMidRow = 0;
    let midRowOrangeCount = 0;
    let bestRowTransitions = 0;
    for (let dy = -12; dy <= 12; dy++) {
      const y = Math.min(Math.max(midY + dy, 0), height - 1);
      let prev = false;
      let tr = 0;
      let cnt = 0;
      for (let x = 0; x < width; x++) {
        const hit = isOrange((y * width + x) * 4);
        if (hit) cnt++;
        if (hit !== prev) {
          tr++;
          prev = hit;
        }
      }
      if (dy === 0) {
        midRowOrangeCount = cnt;
        transitionsAlongMidRow = tr;
      }
      if (tr > bestRowTransitions) bestRowTransitions = tr;
    }

    // Optional mid-gap scan around a vertical slice band
    let midGapOrangeCount = 0;
    if (opts?.midGapYFrac !== undefined) {
      const y0 = Math.floor(height * opts.midGapYFrac);
      const xStart = Math.floor(width * 0.3);
      const xEnd = Math.floor(width * 0.7);
      for (let x = xStart; x < xEnd; x++) {
        if (isOrange((y0 * width + x) * 4)) midGapOrangeCount++;
      }
    }

    return {
      orangeCount,
      width,
      height,
      transitionsAlongMidRow: Math.max(transitionsAlongMidRow, bestRowTransitions),
      midRowOrangeCount,
      boxMinX,
      boxMaxX,
      boxMinY,
      boxMaxY,
      midGapOrangeCount,
    };
  }, options ?? {});
}

test.describe('GraphStudio 3D Line P0–P2 E2E (SwiftShader WebGL)', () => {
  test('renders real line thickness (`Bold` > `Thin`), dashed transitions, and clips `1/t` / `tan(t)` cleanly', async ({
    page,
  }) => {
    const errs = attachErrorListeners(page);
    await page.goto('/graphstudio/');
    await clearAndAddExpression(page, 'r(t) = (t, 0, 0) {-4 <= t <= 4}');

    // Top-down XY view for clean horizontal pixel measurement
    await page.locator('button[title="XY"]').click();
    await page.waitForTimeout(350);

    // Open style popover on expression card
    const styleBtn = page.locator('[data-testid^="expr-style-btn-"]').first();
    await styleBtn.click();
    await page.locator('button', { hasText: 'Thin' }).click();
    await page.waitForTimeout(300);
    const thinStats = await scanCanvasOrangePixels(page);

    await page.locator('button', { hasText: 'Bold' }).click();
    await page.waitForTimeout(300);
    const boldStats = await scanCanvasOrangePixels(page);

    expect(thinStats.orangeCount).toBeGreaterThan(50);
    expect(boldStats.orangeCount).toBeGreaterThan(thinStats.orangeCount * 1.4);

    // Dashed line style should produce many background <-> stroke transitions
    await page.locator('button', { hasText: 'Dashed' }).click();
    await page.waitForTimeout(300);
    const dashedStats = await scanCanvasOrangePixels(page);
    expect(dashedStats.transitionsAlongMidRow).toBeGreaterThanOrEqual(8);

    // Close style popover
    await page.keyboard.press('Escape');

    // Clipping test: (t, 1/t, 0) and (t, tan(t), 0) must stay inside the viewport canvas box
    await clearAndAddExpression(page, 'r(t) = (t, 1/t, 0) {-4 <= t <= 4}');
    await page.locator('button[title="XY"]').click();
    await page.waitForTimeout(350);
    const invStats = await scanCanvasOrangePixels(page);
    expect(invStats.orangeCount).toBeGreaterThan(40);
    expect(invStats.boxMinX).toBeGreaterThan(10);
    expect(invStats.boxMaxX).toBeLessThan(invStats.width - 10);
    expect(invStats.boxMinY).toBeGreaterThan(10);
    expect(invStats.boxMaxY).toBeLessThan(invStats.height - 10);

    await clearAndAddExpression(page, 'r(t) = (t, tan(t), 0) {-4 <= t <= 4}');
    await page.locator('button[title="XY"]').click();
    await page.waitForTimeout(350);
    const tanStats = await scanCanvasOrangePixels(page);
    expect(tanStats.orangeCount).toBeGreaterThan(40);
    expect(tanStats.boxMinY).toBeGreaterThan(10);
    expect(tanStats.boxMaxY).toBeLessThan(tanStats.height - 10);

    assertNoErrors(errs);
  });

  test('renders `floor(t)` with zero zigzag vertical connecting strokes', async ({ page }) => {
    const errs = attachErrorListeners(page);
    await page.goto('/graphstudio/');
    await clearAndAddExpression(page, 'r(t) = (t, floor(t), 0) {-3 <= t <= 3}');
    await page.locator('button[title="XY"]').click();
    await page.waitForTimeout(400);

    // Sample vertical slice halfway between step plateau y = 0 and y = 1:
    // find bounding Y of plateaus by scanning histogram rows
    const verticalGapOk = await page.evaluate(() => {
      const canvas = document.querySelector('[data-testid="math3d-canvas"]') as HTMLCanvasElement;
      const off = document.createElement('canvas');
      off.width = canvas.width;
      off.height = canvas.height;
      const ctx = off.getContext('2d')!;
      ctx.drawImage(canvas, 0, 0);
      const { data, width, height } = ctx.getImageData(0, 0, off.width, off.height);
      const rowCounts: number[] = new Array(height).fill(0);
      for (let y = 0; y < height; y++) {
        let cnt = 0;
        for (let x = 0; x < width; x++) {
          const i = (y * width + x) * 4;
          if (data[i] > 180 && data[i + 1] > 70 && data[i + 1] < 165 && data[i + 2] < 85 && data[i] - data[i + 2] > 120) {
            cnt++;
          }
        }
        rowCounts[y] = cnt;
      }
      // Find plateau peak rows (wide horizontal orange bands)
      const peakYs: number[] = [];
      for (let y = 2; y < height - 2; y++) {
        if (rowCounts[y] > 25 && rowCounts[y] >= rowCounts[y - 1] && rowCounts[y] >= rowCounts[y + 1]) {
          if (peakYs.length === 0 || y - peakYs[peakYs.length - 1] > 15) {
            peakYs.push(y);
          }
        }
      }
      if (peakYs.length < 2) return { ok: false, peakYs, gapMax: -1 };
      // Check mid row between first two plateaus — should have 0 (or negligible AA) vertical zigzag pixels
      const midRow = Math.floor((peakYs[0] + peakYs[1]) * 0.5);
      return { ok: rowCounts[midRow] === 0, peakYs, gapMax: rowCounts[midRow] };
    });

    expect(verticalGapOk.peakYs.length).toBeGreaterThanOrEqual(2);
    expect(verticalGapOk.gapMax).toBe(0);
    assertNoErrors(errs);
  });

  test('avoids z-fighting on 3D surface with curve, supports 3D Probe hit-test, and hides invalid derivative buttons', async ({
    page,
  }) => {
    const errs = attachErrorListeners(page);
    await page.goto('/graphstudio/');

    // Load explicit surface z = 0 with a curve sitting directly on z = 0 + helix
    await clearAndAddExpression(page, 'z = 0');
    await addExtraExpression(page, 'r(t) = (2*cos(t), 2*sin(t), 0) {0 <= t <= 6.283185}');

    // Derivative buttons: explicit_3d shows ∂z; parametric_curve_3d hides r', P', S', v' / Toggle 1st Derivative
    const sidebarText = await page.locator('aside').textContent();
    expect(sidebarText).toContain('∂z');
    expect(sidebarText).not.toContain("r'");
    expect(sidebarText).not.toContain("P'");
    expect(sidebarText).not.toContain("S'");
    expect(sidebarText).not.toContain("v'");

    // Confirm curve card [⋯] menu hides "2nd Derivative"
    const curveMoreBtn = page.locator('button[title="More options"], button[aria-label*="More"]').nth(1);
    if ((await curveMoreBtn.count()) > 0) {
      await curveMoreBtn.click();
      await page.waitForTimeout(100);
      const menuText = await page.locator('[role="menu"], .w-52').last().textContent().catch(() => '');
      expect(menuText ?? '').not.toContain('2nd Derivative');
      await page.keyboard.press('Escape');
    }

    // Set surface semi-transparent and verify curve remains strongly visible on top of surface
    const surfStyleBtn = page.locator('[data-testid^="expr-style-btn-"]').first();
    await surfStyleBtn.click();
    await page.locator('[data-testid^="expr-style-popover-"] button', { hasText: 'Solid' }).last().click();
    const opacitySlider = page.locator('input[aria-label="Opacity"]');
    await opacitySlider.fill('0.5');
    await page.keyboard.press('Escape');

    // Change curve color to distinct bright orange & bold
    const curveStyleBtn = page.locator('[data-testid^="expr-style-btn-"]').nth(1);
    await curveStyleBtn.click();
    await page.locator('button[aria-label="Select color #f97316"]').click();
    await page.locator('button', { hasText: 'Bold' }).click();
    await page.keyboard.press('Escape');
    await page.waitForTimeout(350);

    // Switch surface to blue so orange strictly identifies curve
    await surfStyleBtn.click();
    await page.locator('button[aria-label="Select color #3b82f6"]').click();
    await page.keyboard.press('Escape');
    await page.waitForTimeout(350);

    const zFightStats = await scanCanvasOrangePixels(page);
    expect(zFightStats.orangeCount).toBeGreaterThan(200);

    // Test 3D Probe hit-test on a bold horizontal curve through the center (0, 0, 0)
    await clearAndAddExpression(page, 'r(t) = (t, 0, 0) {-4 <= t <= 4}');
    await page.locator('button[title="XY"]').click();
    const probeStyleBtn = page.locator('[data-testid^="expr-style-btn-"]').first();
    await probeStyleBtn.click();
    await page.locator('button', { hasText: 'Bold' }).click();
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);

    await page.locator('[data-testid="math3d-top-toolbar"] button', { hasText: 'Probe' }).click();
    const hud = page.locator('[data-testid="math3d-probe-hud"]');
    await expect(hud).toBeVisible();
    await page.waitForTimeout(150);
    const box = (await page.locator('[data-testid="math3d-canvas"]').boundingBox())!;
    await page.mouse.click(box.x + box.width * 0.4, box.y + box.height * 0.5);
    await page.waitForTimeout(250);

    const hudText = await hud.textContent();
    expect(hudText).toContain('P =');
    expect(hudText).toContain('t =');
    expect(hudText).toContain("r'(t) =");
    expect(hudText).toContain("|r'(t)| =");

    // DEF-11: 40 wheel zoom ticks into curve through origin must NOT vanish
    await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.5);
    for (let i = 0; i < 40; i++) {
      await page.mouse.wheel(0, -120);
    }
    await page.waitForTimeout(250);
    const zoomedStats = await scanCanvasOrangePixels(page);
    expect(zoomedStats.orangeCount).toBeGreaterThan(50);

    assertNoErrors(errs);
  });

  test('verifies DEF-01 manual save isolation, DEF-07 anisotropic step/Box Fit, DEF-08/09 paramRange, DEF-10 Persp/Ortho undo, and DEF-14 no false Shadowed', async ({
    page,
  }) => {
    const errs = attachErrorListeners(page);
    await page.goto('/graphstudio/');
    await clearAndAddExpression(page, 'r(t) = (3*cos(t), 3*sin(t), 0)');
    await addExtraExpression(page, 'r(t) = (2*cos(t), 2*sin(t), 0.3*t)');

    // DEF-14: multiple r(t) curves must NOT display Shadowed or + Reuse
    const asideText = await page.locator('aside').textContent();
    expect(asideText).not.toContain('Shadowed');
    expect(asideText).not.toContain('+ Reuse');

    // DEF-08 & DEF-09: paramRange accepts symbolic `2*pi`, preserves precision on focus/blur, rejects `10` (>= max) with error
    const styleBtn = page.locator('[data-testid^="expr-style-btn-"]').first();
    await styleBtn.click();
    const tMaxInput = page.locator('input[aria-label="t max"]');
    await tMaxInput.fill('2*pi');
    await tMaxInput.press('Enter');
    await page.waitForTimeout(150);
    const valAfterPi = await page.locator('input[aria-label="t max"]').inputValue();
    expect(Number(valAfterPi)).toBeCloseTo(2 * Math.PI, 10);
    // Focus & blur unchanged must NOT round to 6.28
    await page.locator('input[aria-label="t max"]').focus();
    await page.locator('input[aria-label="t max"]').blur();
    const valAfterBlur = await page.locator('input[aria-label="t max"]').inputValue();
    expect(Number(valAfterBlur)).toBeCloseTo(2 * Math.PI, 10);

    // Inverted range [10, 2π] shows validation alert instead of silently mutating
    const tMinInput = page.locator('input[aria-label="t min"]');
    await tMinInput.fill('10');
    await tMinInput.press('Enter');
    await expect(page.locator('[data-testid="param-range-error"]')).toBeVisible();
    await page.keyboard.press('Escape');

    // DEF-07: Y: [-0.01, 0.01] passes native HTML5 validation + Box Fit toggle works
    await page.locator('button[aria-label="3D Options"]').click();
    const yMin = page.locator('input[aria-label="Y min"]');
    const yMax = page.locator('input[aria-label="Y max"]');
    await yMin.fill('-0.01');
    await yMin.dispatchEvent('change');
    await yMax.fill('0.01');
    await yMax.dispatchEvent('change');
    const validY = await yMin.evaluate((el) => (el as HTMLInputElement).checkValidity());
    expect(validY).toBe(true);
    await page.locator('[data-testid="math3d-aspect-box-fit"]').click();
    await page.waitForTimeout(150);
    expect(await page.evaluate(() => window.__GS_DEBUG__?.aspectMode)).toBe('box_fit');

    // DEF-10: X max = 8 then Persp -> Ortho; Undo #1 reverts Ortho -> Persp keeping X max = 8
    const xMax = page.locator('input[aria-label="X max"]');
    await xMax.fill('8');
    await xMax.dispatchEvent('change');
    await page.locator('button[aria-label="3D Options"]').click();
    await page.locator('[data-testid="math3d-top-toolbar"] button', { hasText: 'Persp' }).click();
    await expect(
      page.locator('[data-testid="math3d-top-toolbar"] button', { hasText: 'Ortho' })
    ).toBeVisible();
    await page.locator('button[aria-label="Undo"]').click();
    await page.waitForTimeout(150);
    await expect(
      page.locator('[data-testid="math3d-top-toolbar"] button', { hasText: 'Persp' })
    ).toBeVisible();
    expect(await page.evaluate(() => window.__GS_DEBUG__?.bounds.xMax)).toBe(8);

    // DEF-01: Save to browser -> reload clean URL -> wait 1s (past 500ms auto-save) -> Restore browser save
    await page.locator('button[title="More"]').click();
    await page.locator('button[role="menuitem"]', { hasText: 'Save to browser' }).click();
    await page.goto('/graphstudio/');
    await page.waitForTimeout(1000);
    await page.locator('button[title="More"]').click();
    await page.locator('button[role="menuitem"]', { hasText: 'Restore browser save' }).click();
    await waitFor3DEngine(page);
    expect(await page.evaluate(() => window.__GS_DEBUG__?.bounds.xMax)).toBe(8);
    expect(await page.evaluate(() => window.__GS_DEBUG__?.aspectMode)).toBe('box_fit');

    assertNoErrors(errs);
  });

  test('round-trips 3D style, lineWidth, paramRange, and viewport3D across Share URL reload', async ({
    page,
  }) => {
    const errs = attachErrorListeners(page);
    await page.goto('/graphstudio/');
    await clearAndAddExpression(page, 'r(t) = (2*cos(t), 2*sin(t), 0.3*t) {-3 <= t <= 9}');

    const styleBtn = page.locator('[data-testid^="expr-style-btn-"]').first();
    await styleBtn.click();
    await page.locator('button', { hasText: 'Dashed' }).click();
    await page.locator('button', { hasText: 'Bold' }).click();
    await page.keyboard.press('Escape');

    // Update 3D Domain Box X max to 8
    await page.locator('button[aria-label="3D Options"]').click();
    const xMaxInput = page.locator('input[aria-label="X max"]');
    await xMaxInput.fill('8');
    await xMaxInput.dispatchEvent('change');
    await page.waitForTimeout(450);

    const urlWithHash = page.url();
    expect(urlWithHash).toContain('#v2.dr.');

    await page.reload();
    await waitFor3DEngine(page);

    const boundsAfter = await page.evaluate(() => window.__GS_DEBUG__?.bounds);
    expect(boundsAfter?.xMax).toBe(8);

    // Confirm style popover retains Dashed & Bold
    await page.locator('[data-testid^="expr-style-btn-"]').first().click();
    const dashedClass = await page.locator('button', { hasText: 'Dashed' }).getAttribute('class');
    const boldClass = await page.locator('button', { hasText: 'Bold' }).getAttribute('class');
    expect(dashedClass).toContain('border-orange-500');
    expect(boldClass).toContain('border-orange-500');

    assertNoErrors(errs);
  });

  test('keeps 3D curve visible at micro (1e-6) and far-origin (1e6) scales across load and Persp <-> Ortho (B3)', async ({
    page,
  }) => {
    const errs = attachErrorListeners(page);
    const scenarios = [
      {
        name: 'micro-1e-6',
        latex: 'r(t) = (1e-6*cos(t), 1e-6*sin(t), 0.2e-6*t)',
        v3: [-2e-6, 2e-6, -2e-6, 2e-6, -2e-6, 2e-6],
      },
      {
        name: 'far-origin-1e6',
        latex: 'r(t) = (1e6 + 2*cos(t), 1e6 + 2*sin(t), 0.3*t)',
        v3: [999995, 1000005, 999995, 1000005, -5, 5],
      },
    ];

    for (const sc of scenarios) {
      const hash = encodeCompactUrlHash({
        v: 2,
        m: ['T-00', sc.name, 'inference', 'loss_surface', 'zero', 'mse', 'none', 1.5, 0, 1, 1, 1],
        e: [['expr-1', sc.latex, '#f97316', 1, 'r(t)']],
        s: [],
        db: '',
        vp: [-5, 5, -5, 5, -4, 4, -4, 4],
        r: [-2.8, 2.6, 60, 60, 63, 'constant'],
        gd: '3d',
        v3: sc.v3,
      });

      await page.goto(`/graphstudio/${hash}`);
      await waitFor3DEngine(page);
      await page.waitForTimeout(300);
      const perspStats = await scanCanvasOrangePixels(page);
      expect(perspStats.orangeCount, `${sc.name} Persp`).toBeGreaterThan(50);

      await page.locator('[data-testid="math3d-top-toolbar"] button', { hasText: 'Persp' }).click();
      await expect(
        page.locator('[data-testid="math3d-top-toolbar"] button', { hasText: 'Ortho' })
      ).toBeVisible();
      await page.waitForTimeout(300);
      const orthoStats = await scanCanvasOrangePixels(page);
      expect(orthoStats.orangeCount, `${sc.name} Ortho`).toBeGreaterThan(50);

      await page.locator('[data-testid="math3d-top-toolbar"] button', { hasText: 'Ortho' }).click();
      await expect(
        page.locator('[data-testid="math3d-top-toolbar"] button', { hasText: 'Persp' })
      ).toBeVisible();
      await page.waitForTimeout(200);
      const backPerspStats = await scanCanvasOrangePixels(page);
      expect(backPerspStats.orangeCount, `${sc.name} Back Persp`).toBeGreaterThan(50);
    }

    assertNoErrors(errs);
  });

  test('syncs inline {a <= t <= b} domain into Style Popover paramRange (S4)', async ({ page }) => {
    const errs = attachErrorListeners(page);
    await page.goto('/graphstudio/');
    await clearAndAddExpression(page, 'r(t) = (cos(t), sin(t), t) {0 <= t <= 20}');
    await page.locator('[data-testid^="expr-style-btn-"]').first().click();
    expect(await page.locator('input[aria-label="t min"]').inputValue()).toBe('0');
    expect(await page.locator('input[aria-label="t max"]').inputValue()).toBe('20');
    await page.keyboard.press('Escape');
    assertNoErrors(errs);
  });

  test('captures verified desktop (1280x800) & mobile (390x844) screenshots with clean mobile card layout', async ({
    page,
  }, testInfo) => {
    const errs = attachErrorListeners(page);
    const desktopShot = resolveScreenshotPath(testInfo, 'graphstudio-3d-desktop.png');
    const mobileShot = resolveScreenshotPath(testInfo, 'graphstudio-3d-mobile-390x844.png');
    mkdirSync(dirname(desktopShot), { recursive: true });
    mkdirSync(dirname(mobileShot), { recursive: true });

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/graphstudio/');
    const cookieBtn = page.locator('button', { hasText: 'Got it' });
    if (await cookieBtn.isVisible().catch(() => false)) {
      await cookieBtn.click();
    }
    await clearAndAddExpression(page, 'z = 0.25*(x^2 - y^2)');
    await addExtraExpression(page, 'r(t) = (2.5*cos(t), 2.5*sin(t), 0.35*t) {-6 <= t <= 6}');
    await page.waitForTimeout(500);
    await page.screenshot({ path: desktopShot });

    // Mobile 390x844 check
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(400);

    const overflowCheck = await page.evaluate(() => {
      const rootOverflow = document.documentElement.scrollWidth - window.innerWidth;
      const editBtns = Array.from(document.querySelectorAll('[data-testid="expr-edit-latex-btn"]'));
      const anyVisibleEdit = editBtns.some((el) => {
        const style = window.getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        return Number(style.opacity) > 0.5 && rect.width > 0 && rect.right <= window.innerWidth + 1;
      });
      return { rootOverflow, editCount: editBtns.length, anyVisibleEdit };
    });

    expect(overflowCheck.rootOverflow).toBeLessThanOrEqual(1);
    expect(overflowCheck.editCount).toBeGreaterThanOrEqual(1);
    expect(overflowCheck.anyVisibleEdit).toBe(true);

    await page.screenshot({ path: mobileShot });
    assertNoErrors(errs);
  });

  test('passes 100 add/edit/delete Line2 memory leak benchmark and 20x 2D<->3D toggle stability', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const errs = attachErrorListeners(page);
    await page.goto('/graphstudio/');
    await switchTo3D(page);

    // Warm up one expression cycle and snapshot baseline GPU memory
    await clearAndAddExpression(page, 'r(t) = (cos(t), sin(t), 0)');
    await page.locator('button[title="Clear all expressions"]').first().click();
    await page.waitForTimeout(200);
    const baseMem = await page.evaluate(() => window.__GS_DEBUG__?.memory);
    expect(baseMem).toBeDefined();

    for (let i = 0; i < 100; i++) {
      // Add
      await page.locator('button', { hasText: 'Add function' }).first().click();
      await openExpressionInput(page, 'first');
      const input = page.locator('input[placeholder*="f(t)=sin(t)"]').first();
      await input.fill(`r(t) = (${(1 + (i % 3) * 0.2).toFixed(1)}*cos(t), sin(t), 0.1*t)`);
      await input.press('Enter');
      // Edit (triggers Line2 dispose + rebuild via packetCache diff)
      await openExpressionInput(page, 'first');
      const editInput = page.locator('input[placeholder*="f(t)=sin(t)"]').first();
      await editInput.fill(`r(t) = (${(1.5 + (i % 2) * 0.3).toFixed(1)}*cos(t), 1.2*sin(t), 0.2*t)`);
      await editInput.press('Enter');
      // Delete
      await page.locator('button[title="Clear all expressions"]').first().click();
    }
    await page.waitForTimeout(300);

    const endMem = await page.evaluate(() => window.__GS_DEBUG__?.memory);
    expect(endMem).toBeDefined();
    expect(endMem!.geometries - baseMem!.geometries).toBe(0);
    expect(endMem!.textures - baseMem!.textures).toBe(0);

    // TC-38: Play a + 20x 2D <-> 3D mode toggles without WebGL context loss
    await clearAndAddExpression(page, 'r(t) = (a*cos(t), a*sin(t), 0.2*t)');
    const playBtn = page.locator('button[title*="Play"]').first();
    if ((await playBtn.count()) > 0) {
      await playBtn.click();
    }
    const btn2d = page.locator('[data-testid="graph-dimension-toggle"] button', { hasText: '2D' });
    const btn3d = page.locator('[data-testid="graph-dimension-toggle"] button', { hasText: '3D' });

    for (let i = 0; i < 20; i++) {
      await btn2d.click();
      await page.waitForTimeout(60);
      await btn3d.click();
      await page.waitForFunction(() => Boolean(window.__GS_DEBUG__), { timeout: 10_000 });
      await page.waitForTimeout(60);
    }

    const afterToggle = await page.evaluate(() => ({
      contextLost: window.__GS_DEBUG__?.contextLost,
      activeLine2Count: window.__GS_DEBUG__?.activeLine2Count,
    }));
    expect(afterToggle.contextLost).toBe(false);
    expect(afterToggle.activeLine2Count).toBeGreaterThanOrEqual(1);

    assertNoErrors(errs);
  });
});
