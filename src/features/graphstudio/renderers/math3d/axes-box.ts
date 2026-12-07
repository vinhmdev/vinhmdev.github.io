/**
 * 3D Coordinate Axes, Bounding Box, XY & XZ Reference Grids & Crisp Sprite Labels
 * (Math Z-up mapped to Three.js Y-up via `mathToThree`).
 */
import * as THREE from 'three';
import type { Viewport3DBounds } from '../../types/state';
import { mathToThree } from './three-types';

function computeNiceStep(span: number): number {
  const rough = Math.max(span, 1e-4) / 6;
  const pow10 = Math.pow(10, Math.floor(Math.log10(rough)));
  const norm = rough / pow10;
  if (norm < 1.5) return pow10;
  if (norm < 3.5) return 2 * pow10;
  if (norm < 7.5) return 5 * pow10;
  return 10 * pow10;
}

function formatTickLabel(v: number): string {
  if (Math.abs(v) < 1e-9) return '0';
  return Number(v.toFixed(2)).toString();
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
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (mesh.geometry) {
      mesh.geometry.dispose();
    }
    const mat = (mesh as { material?: THREE.Material | THREE.Material[] }).material;
    if (Array.isArray(mat)) {
      for (const m of mat) {
        disposeSingleMaterial(m);
      }
    } else if (mat) {
      disposeSingleMaterial(mat);
    }
  });
}

function disposeSingleMaterial(mat: THREE.Material): void {
  const spriteMat = mat as THREE.SpriteMaterial;
  if (spriteMat.map) {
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
}): THREE.Group {
  const { bounds, isDark, showAxes, showBox, showGrid } = opts;
  const group = new THREE.Group();
  group.name = 'math3d-axes-box';

  const { xMin, xMax, yMin, yMax, zMin, zMax } = bounds;
  const xSpan = Math.max(xMax - xMin, 1e-4);
  const ySpan = Math.max(yMax - yMin, 1e-4);
  const zSpan = Math.max(zMax - zMin, 1e-4);
  const maxSpan = Math.max(xSpan, ySpan, zSpan);

  const boxColor = isDark ? 0x404040 : 0xc8c8c8;
  const gridColor = isDark ? 0x333333 : 0xdedede;
  const tickColor = isDark ? '#a3a3a3' : '#525252';

  // 1. Bounding box wireframe
  if (showBox) {
    const [cx, cy, cz] = mathToThree((xMin + xMax) * 0.5, (yMin + yMax) * 0.5, (zMin + zMax) * 0.5);
    const boxGeo = new THREE.BoxGeometry(xSpan, zSpan, ySpan);
    const edges = new THREE.EdgesGeometry(boxGeo);
    boxGeo.dispose();
    const boxLine = new THREE.LineSegments(
      edges,
      new THREE.LineBasicMaterial({ color: boxColor, transparent: true, opacity: 0.65 })
    );
    boxLine.position.set(cx, cy, cz);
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
      group.add(lines);
    };

    const gridZ = zMin <= 0 && zMax >= 0 ? 0 : zMin;
    const gridY = yMin <= 0 && yMax >= 0 ? 0 : yMin;
    const stepX = computeNiceStep(xSpan);
    const stepY = computeNiceStep(ySpan);
    const stepZ = computeNiceStep(zSpan);
    const startX = Math.ceil(xMin / stepX) * stepX;

    // XY plane (z = gridZ)
    const vertsXY: number[] = [];
    for (let x = startX; x <= xMax + 1e-6; x += stepX) {
      const a = mathToThree(x, yMin, gridZ);
      const b = mathToThree(x, yMax, gridZ);
      vertsXY.push(a[0], a[1], a[2], b[0], b[1], b[2]);
    }
    const startY = Math.ceil(yMin / stepY) * stepY;
    for (let y = startY; y <= yMax + 1e-6; y += stepY) {
      const a = mathToThree(xMin, y, gridZ);
      const b = mathToThree(xMax, y, gridZ);
      vertsXY.push(a[0], a[1], a[2], b[0], b[1], b[2]);
    }
    addGridSegments('math3d-grid-xy', vertsXY, isDark ? 0.55 : 0.75);

    // XZ plane (y = gridY)
    const vertsXZ: number[] = [];
    for (let x = startX; x <= xMax + 1e-6; x += stepX) {
      const a = mathToThree(x, gridY, zMin);
      const b = mathToThree(x, gridY, zMax);
      vertsXZ.push(a[0], a[1], a[2], b[0], b[1], b[2]);
    }
    const startZ = Math.ceil(zMin / stepZ) * stepZ;
    for (let z = startZ; z <= zMax + 1e-6; z += stepZ) {
      if (Math.abs(z - gridZ) < 1e-6) continue;
      const a = mathToThree(xMin, gridY, z);
      const b = mathToThree(xMax, gridY, z);
      vertsXZ.push(a[0], a[1], a[2], b[0], b[1], b[2]);
    }
    addGridSegments('math3d-grid-xz', vertsXZ, isDark ? 0.36 : 0.48);
  }

  // 3. Coordinate Axes (X = coral-red, Y = emerald-green, Z = sky-blue) + Arrowheads + Labels
  if (showAxes) {
    const ox = Math.min(Math.max(0, xMin), xMax);
    const oy = Math.min(Math.max(0, yMin), yMax);
    const oz = Math.min(Math.max(0, zMin), zMax);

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
        start: mathToThree(xMin, oy, oz),
        end: mathToThree(xMax, oy, oz),
        labelPos: mathToThree(xMax + maxSpan * 0.06, oy, oz),
      },
      {
        label: 'Y',
        colorHex: 0x10b981,
        cssColor: isDark ? '#34d399' : '#059669',
        start: mathToThree(ox, yMin, oz),
        end: mathToThree(ox, yMax, oz),
        labelPos: mathToThree(ox, yMax + maxSpan * 0.06, oz),
      },
      {
        label: 'Z',
        colorHex: 0x3b82f6,
        cssColor: isDark ? '#60a5fa' : '#2563eb',
        start: mathToThree(ox, oy, zMin),
        end: mathToThree(ox, oy, zMax),
        labelPos: mathToThree(ox, oy, zMax + maxSpan * 0.06),
      },
    ];

    const coneLen = maxSpan * 0.032;
    const coneRad = maxSpan * 0.012;
    const labelScale = maxSpan * 0.055;
    const tickScale = maxSpan * 0.036;

    for (const ax of axesSpec) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute([...ax.start, ...ax.end], 3));
      const mat = new THREE.LineBasicMaterial({ color: ax.colorHex });
      group.add(new THREE.Line(geo, mat));

      // Arrowhead cone at positive end
      const dir = new THREE.Vector3(
        ax.end[0] - ax.start[0],
        ax.end[1] - ax.start[1],
        ax.end[2] - ax.start[2]
      ).normalize();
      const coneGeo = new THREE.ConeGeometry(coneRad, coneLen, 12);
      const coneMat = new THREE.MeshBasicMaterial({ color: ax.colorHex });
      const cone = new THREE.Mesh(coneGeo, coneMat);
      cone.position.set(ax.end[0], ax.end[1], ax.end[2]);
      cone.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir);
      group.add(cone);

      const lbl = createTextSprite(ax.label, ax.cssColor, 40, labelScale);
      lbl.position.set(ax.labelPos[0], ax.labelPos[1], ax.labelPos[2]);
      group.add(lbl);
    }

    // Numeric ticks along outer bounding-box edges for clean readability
    const stepX = computeNiceStep(xSpan);
    const stepY = computeNiceStep(ySpan);
    const stepZ = computeNiceStep(zSpan);
    const off = maxSpan * 0.04;

    for (let x = Math.ceil(xMin / stepX) * stepX; x <= xMax + 1e-6; x += stepX) {
      if (Math.abs(x) < 1e-6) continue;
      const sp = createTextSprite(formatTickLabel(x), tickColor, 28, tickScale);
      const p = mathToThree(x, yMin - off, zMin);
      sp.position.set(p[0], p[1], p[2]);
      group.add(sp);
    }
    for (let y = Math.ceil(yMin / stepY) * stepY; y <= yMax + 1e-6; y += stepY) {
      if (Math.abs(y) < 1e-6) continue;
      const sp = createTextSprite(formatTickLabel(y), tickColor, 28, tickScale);
      const p = mathToThree(xMax + off, y, zMin);
      sp.position.set(p[0], p[1], p[2]);
      group.add(sp);
    }
    for (let z = Math.ceil(zMin / stepZ) * stepZ; z <= zMax + 1e-6; z += stepZ) {
      if (Math.abs(z) < 1e-6) continue;
      const sp = createTextSprite(formatTickLabel(z), tickColor, 28, tickScale);
      const p = mathToThree(xMin - off, yMin - off, z);
      sp.position.set(p[0], p[1], p[2]);
      group.add(sp);
    }
  }

  return group;
}
