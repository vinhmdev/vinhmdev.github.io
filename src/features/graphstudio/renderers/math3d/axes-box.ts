/**
 * 3D Coordinate Axes, Bounding Box, XY & XZ Reference Grids & Crisp Sprite Labels
 * (Math Z-up mapped to normalized Three.js Y-up via `createSceneTransform` / `mathToSceneThree`).
 */
import * as THREE from 'three';
import type { Math3DAspectMode, Viewport3DBounds } from '../../types/state';
import {
  createSceneTransform,
  mathToSceneThree,
  NORM_SCENE_EXTENT,
} from './three-types';

export function computeNiceStep(span: number): number {
  const safeSpan = Math.max(Math.abs(span), 1e-12);
  const rough = safeSpan / 6;
  const pow10 = Math.pow(10, Math.floor(Math.log10(rough)));
  const norm = rough / pow10;
  if (norm < 1.5) return pow10;
  if (norm < 3.5) return 2 * pow10;
  if (norm < 7.5) return 5 * pow10;
  return 10 * pow10;
}

export function formatTickLabel(v: number, span?: number): string {
  const zeroEps = span !== undefined ? Math.max(Math.abs(span), 1e-12) * 1e-9 : 1e-12;
  const absV = Math.abs(v);
  if (absV <= zeroEps) return '0';
  if (absV < 1e-2 || absV >= 1e5) {
    return v.toExponential(2).replace(/\.?0+e/, 'e').replace('e+', 'e');
  }
  return Number(v.toPrecision(4)).toString();
}

export function createTextSprite(
  text: string,
  color: string,
  fontSizePx = 36,
  scaleFactor = 0.55
): THREE.Sprite {
  const canvas = document.createElement('canvas');
  const padX = 16;
  const padY = 10;
  const ctx = canvas.getContext('2d');
  const font = `700 ${fontSizePx}px Inter, system-ui, -apple-system, sans-serif`;

  if (ctx) {
    ctx.font = font;
    const metrics = ctx.measureText(text);
    const w = Math.max(64, Math.ceil(metrics.width + padX * 2));
    const h = Math.max(48, Math.ceil(fontSizePx * 1.35 + padY * 2));
    canvas.width = w;
    canvas.height = h;

    ctx.font = font;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = color;
    ctx.fillText(text, w * 0.5, h * 0.5);
  } else {
    canvas.width = 64;
    canvas.height = 48;
  }

  const texture = new THREE.CanvasTexture(canvas);
  texture.minFilter = THREE.LinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.needsUpdate = true;

  const mat = new THREE.SpriteMaterial({
    map: texture,
    transparent: true,
    depthTest: false,
    depthWrite: false,
  });
  const sprite = new THREE.Sprite(mat);
  const aspect = canvas.width / Math.max(canvas.height, 1);
  sprite.scale.set(scaleFactor * aspect, scaleFactor, 1);
  return sprite;
}

export function disposeObjectTree(root: THREE.Object3D): void {
  const seenGeos = new Set<THREE.BufferGeometry>();
  const seenMats = new Set<THREE.Material>();
  const seenTexs = new Set<THREE.Texture>();

  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (mesh.geometry && !seenGeos.has(mesh.geometry)) {
      seenGeos.add(mesh.geometry);
      mesh.geometry.dispose();
    }
    const mat = (mesh as { material?: THREE.Material | THREE.Material[] }).material;
    if (Array.isArray(mat)) {
      for (const m of mat) {
        disposeSingleMaterial(m, seenMats, seenTexs);
      }
    } else if (mat) {
      disposeSingleMaterial(mat, seenMats, seenTexs);
    }
  });
}

function disposeSingleMaterial(
  mat: THREE.Material,
  seenMats: Set<THREE.Material>,
  seenTexs: Set<THREE.Texture>
): void {
  if (seenMats.has(mat)) return;
  seenMats.add(mat);
  const spriteMat = mat as THREE.SpriteMaterial;
  if (spriteMat.map && !seenTexs.has(spriteMat.map)) {
    seenTexs.add(spriteMat.map);
    spriteMat.map.dispose();
  }
  mat.dispose();
}

export function buildAxesAndBoxGroup(opts: {
  bounds: Viewport3DBounds;
  isDark: boolean;
  showAxes: boolean;
  showBox: boolean;
  showGrid: boolean;
  aspectMode?: Math3DAspectMode;
}): THREE.Group {
  const { bounds, isDark, showAxes, showBox, showGrid, aspectMode = 'equal' } = opts;
  const group = new THREE.Group();
  group.name = 'math3d-axes-box';

  const { xMin, xMax, yMin, yMax, zMin, zMax } = bounds;
  const xSpan = Math.max(xMax - xMin, 1e-12);
  const ySpan = Math.max(yMax - yMin, 1e-12);
  const zSpan = Math.max(zMax - zMin, 1e-12);

  const xf = createSceneTransform(bounds, aspectMode);
  const [hx, hy, hz] = xf.sceneHalfExtent;
  const sceneSpan = NORM_SCENE_EXTENT;

  const boxColor = isDark ? 0x404040 : 0xc8c8c8;
  const gridColor = isDark ? 0x333333 : 0xdedede;
  const tickColor = isDark ? '#a3a3a3' : '#525252';

  // 1. Bounding box wireframe (centered at origin in normalized scene space)
  if (showBox) {
    const boxGeo = new THREE.BoxGeometry(hx * 2, hz * 2, hy * 2);
    const edges = new THREE.EdgesGeometry(boxGeo);
    boxGeo.dispose();
    const boxLine = new THREE.LineSegments(
      edges,
      new THREE.LineBasicMaterial({ color: boxColor, transparent: true, opacity: 0.65 })
    );
    boxLine.renderOrder = 0;
    group.add(boxLine);
  }

  // 2. Reference grid planes: XY at z = 0 and XZ at y = 0 (falling back to zMin / yMin if 0 is outside bounds)
  if (showGrid) {
    const addGridSegments = (name: string, verts: number[], opacity: number): void => {
      if (verts.length === 0) return;
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
      const lines = new THREE.LineSegments(
        geo,
        new THREE.LineBasicMaterial({
          color: gridColor,
          transparent: true,
          opacity,
          depthWrite: false,
        })
      );
      lines.name = name;
      lines.renderOrder = 0;
      group.add(lines);
    };

    const gridZ = zMin <= 0 && zMax >= 0 ? 0 : zMin;
    const gridY = yMin <= 0 && yMax >= 0 ? 0 : yMin;
    const stepX = computeNiceStep(xSpan);
    const stepY = computeNiceStep(ySpan);
    const stepZ = computeNiceStep(zSpan);
    const startX = Math.ceil(xMin / stepX) * stepX;
    const epsX = stepX * 1e-4;
    const epsY = stepY * 1e-4;
    const epsZ = stepZ * 1e-4;

    // XY plane (z = gridZ)
    const vertsXY: number[] = [];
    for (let x = startX, k = 0; x <= xMax + epsX && k < 64; x += stepX, k++) {
      const a = mathToSceneThree(x, yMin, gridZ, xf);
      const b = mathToSceneThree(x, yMax, gridZ, xf);
      vertsXY.push(a[0], a[1], a[2], b[0], b[1], b[2]);
    }
    const startY = Math.ceil(yMin / stepY) * stepY;
    for (let y = startY, k = 0; y <= yMax + epsY && k < 64; y += stepY, k++) {
      const a = mathToSceneThree(xMin, y, gridZ, xf);
      const b = mathToSceneThree(xMax, y, gridZ, xf);
      vertsXY.push(a[0], a[1], a[2], b[0], b[1], b[2]);
    }
    addGridSegments('math3d-grid-xy', vertsXY, isDark ? 0.55 : 0.75);

    // XZ plane (y = gridY)
    const vertsXZ: number[] = [];
    for (let x = startX, k = 0; x <= xMax + epsX && k < 64; x += stepX, k++) {
      const a = mathToSceneThree(x, gridY, zMin, xf);
      const b = mathToSceneThree(x, gridY, zMax, xf);
      vertsXZ.push(a[0], a[1], a[2], b[0], b[1], b[2]);
    }
    const startZ = Math.ceil(zMin / stepZ) * stepZ;
    for (let z = startZ, k = 0; z <= zMax + epsZ && k < 64; z += stepZ, k++) {
      if (Math.abs(z - gridZ) < epsZ) continue;
      const a = mathToSceneThree(xMin, gridY, z, xf);
      const b = mathToSceneThree(xMax, gridY, z, xf);
      vertsXZ.push(a[0], a[1], a[2], b[0], b[1], b[2]);
    }
    addGridSegments('math3d-grid-xz', vertsXZ, isDark ? 0.36 : 0.48);
  }

  // 3. Coordinate Axes (X = coral-red, Y = emerald-green, Z = sky-blue) + Arrowheads + Labels
  if (showAxes) {
    const ox = Math.min(Math.max(0, xMin), xMax);
    const oy = Math.min(Math.max(0, yMin), yMax);
    const oz = Math.min(Math.max(0, zMin), zMax);
    const off = sceneSpan * 0.04;

    const xEnd = mathToSceneThree(xMax, oy, oz, xf);
    const yEnd = mathToSceneThree(ox, yMax, oz, xf);
    const zEnd = mathToSceneThree(ox, oy, zMax, xf);

    const axesSpec: {
      label: string;
      colorHex: number;
      cssColor: string;
      start: [number, number, number];
      end: [number, number, number];
      labelPos: [number, number, number];
    }[] = [
      {
        label: 'X',
        colorHex: 0xef4444,
        cssColor: isDark ? '#f87171' : '#dc2626',
        start: mathToSceneThree(xMin, oy, oz, xf),
        end: xEnd,
        labelPos: [xEnd[0] + sceneSpan * 0.06, xEnd[1], xEnd[2]],
      },
      {
        label: 'Y',
        colorHex: 0x10b981,
        cssColor: isDark ? '#34d399' : '#059669',
        start: mathToSceneThree(ox, yMin, oz, xf),
        end: yEnd,
        labelPos: [yEnd[0], yEnd[1], yEnd[2] - sceneSpan * 0.06],
      },
      {
        label: 'Z',
        colorHex: 0x3b82f6,
        cssColor: isDark ? '#60a5fa' : '#2563eb',
        start: mathToSceneThree(ox, oy, zMin, xf),
        end: zEnd,
        labelPos: [zEnd[0], zEnd[1] + sceneSpan * 0.06, zEnd[2]],
      },
    ];

    const coneLen = sceneSpan * 0.032;
    const coneRad = sceneSpan * 0.012;
    const labelScale = sceneSpan * 0.055;
    const tickScale = sceneSpan * 0.036;

    for (const ax of axesSpec) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute([...ax.start, ...ax.end], 3));
      const mat = new THREE.LineBasicMaterial({ color: ax.colorHex });
      const line = new THREE.Line(geo, mat);
      line.renderOrder = 1;
      group.add(line);

      // Arrowhead cone at positive end
      const dir = new THREE.Vector3(
        ax.end[0] - ax.start[0],
        ax.end[1] - ax.start[1],
        ax.end[2] - ax.start[2]
      );
      if (dir.lengthSq() > 1e-12) {
        dir.normalize();
        const coneGeo = new THREE.ConeGeometry(coneRad, coneLen, 12);
        const coneMat = new THREE.MeshBasicMaterial({ color: ax.colorHex });
        const cone = new THREE.Mesh(coneGeo, coneMat);
        cone.position.set(ax.end[0], ax.end[1], ax.end[2]);
        cone.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir);
        group.add(cone);
      }

      const lbl = createTextSprite(ax.label, ax.cssColor, 40, labelScale);
      lbl.position.set(ax.labelPos[0], ax.labelPos[1], ax.labelPos[2]);
      group.add(lbl);
    }

    // Numeric ticks along outer bounding-box edges for clean readability
    const stepX = computeNiceStep(xSpan);
    const stepY = computeNiceStep(ySpan);
    const stepZ = computeNiceStep(zSpan);
    const epsX = stepX * 1e-4;
    const epsY = stepY * 1e-4;
    const epsZ = stepZ * 1e-4;

    for (let x = Math.ceil(xMin / stepX) * stepX, k = 0; x <= xMax + epsX && k < 64; x += stepX, k++) {
      if (Math.abs(x) < xSpan * 1e-9) continue;
      const sp = createTextSprite(formatTickLabel(x, xSpan), tickColor, 28, tickScale);
      const p = mathToSceneThree(x, yMin, zMin, xf);
      sp.position.set(p[0], p[1], p[2] + off);
      group.add(sp);
    }
    for (let y = Math.ceil(yMin / stepY) * stepY, k = 0; y <= yMax + epsY && k < 64; y += stepY, k++) {
      if (Math.abs(y) < ySpan * 1e-9) continue;
      const sp = createTextSprite(formatTickLabel(y, ySpan), tickColor, 28, tickScale);
      const p = mathToSceneThree(xMax, y, zMin, xf);
      sp.position.set(p[0] + off, p[1], p[2]);
      group.add(sp);
    }
    for (let z = Math.ceil(zMin / stepZ) * stepZ, k = 0; z <= zMax + epsZ && k < 64; z += stepZ, k++) {
      if (Math.abs(z) < zSpan * 1e-9) continue;
      const sp = createTextSprite(formatTickLabel(z, zSpan), tickColor, 28, tickScale);
      const p = mathToSceneThree(xMin, yMin, z, xf);
      sp.position.set(p[0] - off, p[1], p[2] + off);
      group.add(sp);
    }
  }

  return group;
}
