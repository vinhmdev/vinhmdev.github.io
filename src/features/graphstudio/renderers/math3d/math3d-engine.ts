/**
 * Lazy-Loaded Three.js Math 3D Engine.
 *
 * Dynamically imported ONLY when the user activates 3D mode (`graphDimension === '3d'`),
 * keeping Three.js completely out of the initial 2D bundle and SSR render path.
 *
 * Supports:
 * - Multiple explicit / parametric / implicit 3D surfaces with custom GLSL shader
 * - 3D parametric curves and 2D curves lifted onto z = 0
 * - 3D points and 3D vector arrows
 * - Perspective & Orthographic camera toggle + OrbitControls with smooth damping
 * - Interactive 3D raycast surface probe + normal vector + translucent tangent plane
 * - Strict GPU `.dispose()` cleanup on every packet rebuild and unmount
 */
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { Line2 } from 'three/examples/jsm/lines/Line2.js';
import { LineGeometry } from 'three/examples/jsm/lines/LineGeometry.js';
import { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js';
import type {
  Math3DCameraState,
  Math3DProbeState,
  Math3DRenderPacket,
  Viewport3DBounds,
} from '../../types/state';
import { buildAxesAndBoxGroup, createTextSprite, disposeObjectTree } from './axes-box';
import { createSurfaceShaderMaterial } from './surface-shader';
import {
  cleanLatexSymbolForCanvas,
  computeCameraPreset,
  computeDefaultCamera3D,
  createSceneTransform,
  mathDeltaToSceneThree,
  mathToSceneThree,
  NORM_SCENE_EXTENT,
  sceneThreeToMath,
  type Math3DEngineController,
  type Math3DEngineOptions,
  type Math3DSceneFlags,
  type Math3DSceneTransform,
  type Math3DViewPreset,
} from './three-types';

interface SurfaceMeshMeta {
  targetKind: 'surface';
  exprId: string;
  label?: string;
  color: string;
  isExplicit?: boolean;
}

interface CurveHitMeta {
  targetKind: 'curve';
  exprId: string;
  label?: string;
  color: string;
  mathPoints: Float64Array;
  params?: Float64Array;
  tangents?: Float64Array;
}

interface PointHitMeta {
  targetKind: 'point';
  exprId: string;
  label?: string;
  color: string;
  position: [number, number, number];
}

interface VectorHitMeta {
  targetKind: 'vector';
  exprId: string;
  label?: string;
  color: string;
  origin: [number, number, number];
  direction: [number, number, number];
}

type ProbeTargetMeta = SurfaceMeshMeta | CurveHitMeta | PointHitMeta | VectorHitMeta;

interface CachedSceneEntry {
  hash: string;
  group: THREE.Group;
  targets: THREE.Object3D[];
  lineMaterials: LineMaterial[];
  isCurve: boolean;
  line2Count: number;
}

export interface GSDebugInfo {
  readonly memory: { readonly geometries: number; readonly textures: number };
  readonly render: {
    readonly calls: number;
    readonly triangles: number;
    readonly lines: number;
    readonly points: number;
  };
  readonly activeCurveCount: number;
  readonly activeLine2Count: number;
  readonly activeObjectCount: number;
  readonly lastComputeMs: number;
  readonly contextLost: boolean;
  readonly aspectMode: 'equal' | 'box_fit';
  readonly bounds: Viewport3DBounds;
}

declare global {
  interface Window {
    __GS_DEBUG__?: GSDebugInfo;
  }
}

export function hashTypedBytes(seed: number, arr?: ArrayBufferView): number {
  let h = seed >>> 0;
  if (!arr || arr.byteLength === 0) return h;
  h = Math.imul(h ^ arr.byteLength, 0x01000193) >>> 0;

  const u32Count = arr.byteLength >>> 2;
  if (u32Count > 0) {
    const u32 = new Uint32Array(
      arr.buffer,
      arr.byteOffset,
      arr.byteOffset % 4 === 0 ? u32Count : 0
    );
    if (u32.length > 0) {
      let step = 1;
      if (arr.byteLength > 131072) {
        step = Math.max(1, Math.floor(u32.length / 4096));
        if (step % 3 === 0) step += 1;
      }
      for (let i = 0; i < u32.length; i += step) {
        h = Math.imul(h ^ u32[i], 0x01000193) >>> 0;
      }
      if (step > 1) {
        for (let i = Math.max(0, u32.length - 12); i < u32.length; i++) {
          h = Math.imul(h ^ u32[i], 0x01000193) >>> 0;
        }
      }
      const remStart = u32.length * 4;
      if (remStart < arr.byteLength) {
        const u8 = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
        for (let i = remStart; i < u8.length; i++) {
          h = Math.imul(h ^ u8[i], 0x01000193) >>> 0;
        }
      }
      return h >>> 0;
    }
  }

  // Fallback for unaligned byte offsets
  const u8 = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
  let step = 1;
  if (u8.byteLength > 131072) {
    step = Math.max(1, Math.floor(u8.byteLength / 4096));
    if (step % 3 === 0) step += 1;
  }
  for (let i = 0; i < u8.byteLength; i += step) {
    h = Math.imul(h ^ u8[i], 0x01000193) >>> 0;
  }
  if (step > 1) {
    for (let i = Math.max(0, u8.byteLength - 32); i < u8.byteLength; i++) {
      h = Math.imul(h ^ u8[i], 0x01000193) >>> 0;
    }
  }
  return h >>> 0;
}

function hashPacket(pkt: Math3DRenderPacket, xfKey: string, isDark: boolean): string {
  const base = `${pkt.kind}|${pkt.exprId}|${pkt.visible ? 1 : 0}|${pkt.color}|${pkt.label ?? ''}|${xfKey}|${isDark ? 1 : 0}`;
  if (pkt.kind === 'surface') {
    let h = 0x811c9dc5;
    h = hashTypedBytes(h, pkt.positions);
    h = hashTypedBytes(h, pkt.normals);
    h = hashTypedBytes(h, pkt.indices);
    h = hashTypedBytes(h, pkt.uvs);
    const ox = pkt.originOffset ? pkt.originOffset.join(',') : '';
    return `${base}|${pkt.opacity}|${pkt.shading}|${pkt.showContours ? 1 : 0}|${pkt.showWireframe ? 1 : 0}|${pkt.zMin}|${pkt.zMax}|${ox}|${h.toString(16)}`;
  }
  if (pkt.kind === 'curve') {
    let h = 0x811c9dc5;
    h = hashTypedBytes(h, pkt.positions);
    h = hashTypedBytes(h, pkt.paramValues);
    h = hashTypedBytes(h, pkt.tangents);
    const ox = pkt.originOffset ? pkt.originOffset.join(',') : '';
    return `${base}|${pkt.lineWidth}|${pkt.lineStyle ?? 'solid'}|${pkt.isLifted2D ? 1 : 0}|${pkt.isDegeneratePoint ? 1 : 0}|${ox}|${h.toString(16)}`;
  }
  if (pkt.kind === 'point') {
    return `${base}|${pkt.position.join(',')}`;
  }
  if (pkt.kind === 'vector') {
    return `${base}|${pkt.origin.join(',')}|${pkt.direction.join(',')}`;
  }
  return `${base}|${pkt.errorMessage}`;
}

export function createMath3DEngine(
  canvas: HTMLCanvasElement,
  options: Math3DEngineOptions
): Math3DEngineController {
  let bounds: Viewport3DBounds = { ...options.bounds };
  let flags: Math3DSceneFlags = { ...options.flags };
  let sceneXf: Math3DSceneTransform = createSceneTransform(bounds, flags.aspectMode ?? 'equal');
  const sceneSpan = NORM_SCENE_EXTENT;
  let currentPackets: Math3DRenderPacket[] = [];
  let projectionMode: 'perspective' | 'orthographic' = options.camera?.projection ?? 'perspective';
  let viewportW = Math.max(canvas.clientWidth || 640, 1);
  let viewportH = Math.max(canvas.clientHeight || 480, 1);
  let disposed = false;
  let contextLost = false;
  let intentionalContextLoss = false;
  let lastComputeMs = 0;

  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: true,
    alpha: false,
    preserveDrawingBuffer: true,
    powerPreference: 'high-performance',
  });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setSize(viewportW, viewportH, false);

  const onContextLost = (e: Event): void => {
    e.preventDefault();
    if (!intentionalContextLoss) {
      contextLost = true;
    }
  };
  canvas.addEventListener('webglcontextlost', onContextLost);

  const scene = new THREE.Scene();
  const applyBackground = (): void => {
    scene.background = new THREE.Color(flags.isDark ? 0x141414 : 0xfafafa);
  };
  applyBackground();

  // Ambient + directional lights for standard meshes (points, vector cones, tangent probe)
  const ambientLight = new THREE.AmbientLight(0xffffff, 0.72);
  const dirLight = new THREE.DirectionalLight(0xffffff, 0.85);
  dirLight.position.set(12, 18, 10);
  scene.add(ambientLight, dirLight);

  const initialCam = options.camera ?? computeDefaultCamera3D(bounds, projectionMode);
  const initPos = mathToSceneThree(...initialCam.position, sceneXf);
  const initTarget = mathToSceneThree(...initialCam.target, sceneXf);

  const perspCam = new THREE.PerspectiveCamera(42, viewportW / viewportH, 0.05, 1000);
  perspCam.position.set(initPos[0], initPos[1], initPos[2]);

  const getOrthoHalfHeight = (): number => sceneSpan * 0.85;
  const halfH = getOrthoHalfHeight();
  const aspect = viewportW / viewportH;
  const orthoCam = new THREE.OrthographicCamera(
    -halfH * aspect,
    halfH * aspect,
    halfH,
    -halfH,
    -sceneSpan * 50,
    sceneSpan * 50
  );
  orthoCam.position.copy(perspCam.position);

  let activeCamera: THREE.PerspectiveCamera | THREE.OrthographicCamera =
    projectionMode === 'orthographic' ? orthoCam : perspCam;

  let needsRender = true;
  let rafId = 0;
  let controlsReady = false;

  function syncCameraPlanes(): void {
    if (!controlsReady) return;
    const dist = Math.max(activeCamera.position.distanceTo(controls.target), sceneSpan * 0.05);
    const nextNear = Math.max(dist * 0.001, 0.0005);
    const nextFar = Math.max(dist + sceneSpan * 25, 400);
    if (
      Math.abs(perspCam.near - nextNear) > nextNear * 0.05 ||
      Math.abs(perspCam.far - nextFar) > nextFar * 0.05
    ) {
      perspCam.near = nextNear;
      perspCam.far = nextFar;
      perspCam.updateProjectionMatrix();
    }
    const oHalf = Math.max(sceneSpan * 50, dist * 10);
    if (Math.abs(orthoCam.far - oHalf) > oHalf * 0.05) {
      orthoCam.near = -oHalf;
      orthoCam.far = oHalf;
      orthoCam.updateProjectionMatrix();
    }
  }

  let controls = createControls(activeCamera);
  controlsReady = true;
  controls.target.set(initTarget[0], initTarget[1], initTarget[2]);
  controls.update();
  syncCameraPlanes();

  let axesGroup: THREE.Group | null = null;
  const contentGroup = new THREE.Group();
  contentGroup.name = 'math3d-content';
  scene.add(contentGroup);

  const probeGroup = new THREE.Group();
  probeGroup.name = 'math3d-probe';
  scene.add(probeGroup);

  const packetCache = new Map<string, CachedSceneEntry>();
  let raycastTargets: THREE.Object3D[] = [];
  let activeCurveCount = 0;
  let activeLine2Count = 0;
  const raycaster = new THREE.Raycaster();
  (raycaster.params as THREE.RaycasterParameters & { Line2?: { threshold: number } }).Line2 = {
    threshold: 14,
  };

  const debugHook: GSDebugInfo = {
    get memory() {
      return {
        geometries: renderer.info.memory.geometries,
        textures: renderer.info.memory.textures,
      };
    },
    get render() {
      return {
        calls: renderer.info.render.calls,
        triangles: renderer.info.render.triangles,
        lines: renderer.info.render.lines,
        points: renderer.info.render.points,
      };
    },
    get activeCurveCount() {
      return activeCurveCount;
    },
    get activeLine2Count() {
      return activeLine2Count;
    },
    get activeObjectCount() {
      return packetCache.size;
    },
    get lastComputeMs() {
      return lastComputeMs;
    },
    get contextLost() {
      return contextLost;
    },
    get aspectMode() {
      return flags.aspectMode ?? 'equal';
    },
    get bounds() {
      return { ...bounds };
    },
  };
  if (typeof window !== 'undefined') {
    window.__GS_DEBUG__ = debugHook;
  }

  function createControls(cam: THREE.PerspectiveCamera | THREE.OrthographicCamera): OrbitControls {
    const ctrl = new OrbitControls(cam, canvas);
    ctrl.enableDamping = true;
    ctrl.dampingFactor = 0.09;
    ctrl.rotateSpeed = 0.75;
    ctrl.panSpeed = 0.75;
    ctrl.zoomSpeed = 0.95;
    ctrl.minPolarAngle = 0.01;
    ctrl.maxPolarAngle = Math.PI - 0.01;
    ctrl.minDistance = sceneSpan * 0.05;
    ctrl.maxDistance = sceneSpan * 30;
    ctrl.addEventListener('change', () => {
      syncCameraPlanes();
      needsRender = true;
    });
    ctrl.addEventListener('end', () => {
      if (!options.onCameraChange) return;
      const p = sceneThreeToMath(cam.position.x, cam.position.y, cam.position.z, sceneXf);
      const t = sceneThreeToMath(ctrl.target.x, ctrl.target.y, ctrl.target.z, sceneXf);
      options.onCameraChange({
        position: p,
        target: t,
        projection: projectionMode,
      });
    });
    return ctrl;
  }

  function rebuildAxes(): void {
    if (axesGroup) {
      scene.remove(axesGroup);
      disposeObjectTree(axesGroup);
      axesGroup = null;
    }
    axesGroup = buildAxesAndBoxGroup({
      bounds,
      isDark: flags.isDark,
      showAxes: flags.showAxes,
      showBox: flags.showBox,
      showGrid: flags.showGrid,
      aspectMode: flags.aspectMode ?? 'equal',
    });
    scene.add(axesGroup);
    needsRender = true;
  }

  function clearProbeVisuals(): void {
    while (probeGroup.children.length > 0) {
      const ch = probeGroup.children[0];
      probeGroup.remove(ch);
      disposeObjectTree(ch);
    }
    needsRender = true;
  }

  function renderProbeVisuals(probe: Math3DProbeState): void {
    clearProbeVisuals();
    const pThree = mathToSceneThree(probe.x, probe.y, probe.z, sceneXf);
    const nThree = mathDeltaToSceneThree(probe.nx, probe.ny, probe.nz, sceneXf);
    const nVec = new THREE.Vector3(nThree[0], nThree[1], nThree[2]);
    if (nVec.lengthSq() < 1e-10) {
      nVec.set(0, 1, 0);
    } else {
      nVec.normalize();
    }
    const pVec = new THREE.Vector3(pThree[0], pThree[1], pThree[2]);

    // 1. Glowing hit point sphere
    const dotGeo = new THREE.SphereGeometry(sceneSpan * 0.016, 16, 16);
    const dotMat = new THREE.MeshStandardMaterial({
      color: new THREE.Color('#f97316'),
      emissive: new THREE.Color('#f97316'),
      emissiveIntensity: 0.45,
      roughness: 0.25,
    });
    const dotMesh = new THREE.Mesh(dotGeo, dotMat);
    dotMesh.position.copy(pVec);
    dotMesh.renderOrder = 4;
    probeGroup.add(dotMesh);

    // 2. Normal / tangent vector arrow
    const arrowLen = sceneSpan * 0.14;
    const arrow = new THREE.ArrowHelper(
      nVec,
      pVec,
      arrowLen,
      0xf97316,
      arrowLen * 0.28,
      arrowLen * 0.16
    );
    arrow.renderOrder = 4;
    probeGroup.add(arrow);

    // 3. Translucent tangent plane patch perpendicular to normal (surface probe only)
    if (!probe.targetKind || probe.targetKind === 'surface') {
      const planeSize = sceneSpan * 0.26;
      const planeGeo = new THREE.PlaneGeometry(planeSize, planeSize);
      const planeMat = new THREE.MeshBasicMaterial({
        color: 0xf97316,
        transparent: true,
        opacity: 0.26,
        side: THREE.DoubleSide,
        depthWrite: false,
      });
      const planeMesh = new THREE.Mesh(planeGeo, planeMat);
      planeMesh.position.copy(pVec).addScaledVector(nVec, 0.004);
      planeMesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), nVec);
      planeMesh.renderOrder = 4;
      probeGroup.add(planeMesh);

      const edgesGeo = new THREE.EdgesGeometry(planeGeo);
      const edgesLine = new THREE.LineSegments(
        edgesGeo,
        new THREE.LineBasicMaterial({ color: 0xf97316 })
      );
      edgesLine.position.copy(planeMesh.position);
      edgesLine.quaternion.copy(planeMesh.quaternion);
      edgesLine.renderOrder = 4;
      probeGroup.add(edgesLine);
    }

    needsRender = true;
  }

  function buildEntryForPacket(pkt: Math3DRenderPacket): CachedSceneEntry | null {
    if (!pkt.visible || pkt.kind === 'error') return null;
    const [cx, cy, cz] = sceneXf.center;
    const [sx, sy, sz] = sceneXf.scale;
    const entryGroup = new THREE.Group();
    entryGroup.name = `math3d-expr-${pkt.exprId}`;
    const targets: THREE.Object3D[] = [];
    const mats: LineMaterial[] = [];
    let line2Count = 0;
    let isCurve = false;

    if (pkt.kind === 'surface') {
      if (pkt.positions.length === 0 || pkt.indices.length === 0) return null;
      const vertCount = pkt.positions.length / 3;
      const ox = pkt.originOffset?.[0] ?? 0;
      const oy = pkt.originOffset?.[1] ?? 0;
      const oz = pkt.originOffset?.[2] ?? 0;
      const threePos = new Float32Array(pkt.positions.length);
      const threeNorm = new Float32Array(pkt.normals.length);
      for (let i = 0; i < vertCount; i++) {
        const i3 = i * 3;
        const mx = pkt.positions[i3] + ox - cx;
        const my = pkt.positions[i3 + 1] + oy - cy;
        const mz = pkt.positions[i3 + 2] + oz - cz;
        threePos[i3] = mx * sx;
        threePos[i3 + 1] = mz * sz;
        threePos[i3 + 2] = -my * sy;

        const nx = pkt.normals[i3] / sx;
        const ny = pkt.normals[i3 + 1] / sy;
        const nz = pkt.normals[i3 + 2] / sz;
        const nLen = Math.hypot(nx, ny, nz) || 1;
        threeNorm[i3] = nx / nLen;
        threeNorm[i3 + 1] = nz / nLen;
        threeNorm[i3 + 2] = -ny / nLen;
      }

      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(threePos, 3));
      geo.setAttribute('normal', new THREE.BufferAttribute(threeNorm, 3));
      if (pkt.uvs && pkt.uvs.length === vertCount * 2) {
        geo.setAttribute('aGridUv', new THREE.BufferAttribute(pkt.uvs, 2));
      } else {
        const fallbackUvs = new Float32Array(vertCount * 2);
        for (let i = 0; i < vertCount; i++) {
          fallbackUvs[i * 2] = pkt.positions[i * 3] + ox;
          fallbackUvs[i * 2 + 1] = pkt.positions[i * 3 + 1] + oy;
        }
        geo.setAttribute('aGridUv', new THREE.BufferAttribute(fallbackUvs, 2));
      }
      geo.setIndex(new THREE.BufferAttribute(pkt.indices, 1));
      geo.computeBoundingSphere();

      const meta: SurfaceMeshMeta = {
        targetKind: 'surface',
        exprId: pkt.exprId,
        label: pkt.label,
        color: pkt.color,
        isExplicit: pkt.isExplicit,
      };

      const isTwoPassTranslucent = pkt.opacity < 0.85 && pkt.shading !== 'wireframe';
      if (isTwoPassTranslucent) {
        const backMat = createSurfaceShaderMaterial({
          color: pkt.color,
          opacity: pkt.opacity,
          shading: pkt.shading,
          showContours: pkt.showContours,
          showWireframe: pkt.showWireframe,
          zMin: pkt.zMin,
          zMax: pkt.zMax,
          bounds,
          isDark: flags.isDark,
          sceneTransform: sceneXf,
          side: THREE.BackSide,
          depthWrite: false,
        });
        const frontMat = createSurfaceShaderMaterial({
          color: pkt.color,
          opacity: pkt.opacity,
          shading: pkt.shading,
          showContours: pkt.showContours,
          showWireframe: pkt.showWireframe,
          zMin: pkt.zMin,
          zMax: pkt.zMax,
          bounds,
          isDark: flags.isDark,
          sceneTransform: sceneXf,
          side: THREE.FrontSide,
          depthWrite: false,
        });
        const backMesh = new THREE.Mesh(geo, backMat);
        backMesh.renderOrder = 1;
        backMesh.userData = meta;
        const frontMesh = new THREE.Mesh(geo, frontMat);
        frontMesh.renderOrder = 2;
        frontMesh.userData = meta;
        entryGroup.add(backMesh, frontMesh);
        targets.push(frontMesh);
      } else {
        const mat = createSurfaceShaderMaterial({
          color: pkt.color,
          opacity: pkt.opacity,
          shading: pkt.shading,
          showContours: pkt.showContours,
          showWireframe: pkt.showWireframe,
          zMin: pkt.zMin,
          zMax: pkt.zMax,
          bounds,
          isDark: flags.isDark,
          sceneTransform: sceneXf,
          side: THREE.DoubleSide,
          depthWrite: pkt.shading !== 'wireframe',
        });
        const mesh = new THREE.Mesh(geo, mat);
        mesh.renderOrder = pkt.shading === 'wireframe' ? 2 : 0;
        mesh.userData = meta;
        entryGroup.add(mesh);
        targets.push(mesh);
      }
    } else if (pkt.kind === 'curve') {
      isCurve = true;
      const ox = pkt.originOffset?.[0] ?? 0;
      const oy = pkt.originOffset?.[1] ?? 0;
      const oz = pkt.originOffset?.[2] ?? 0;
      const style = pkt.lineStyle ?? 'solid';
      const lineWidth = Math.max(0.5, pkt.lineWidth || 2.6);
      const col = new THREE.Color(pkt.color || '#f97316');
      const dedupEpsSq = (sceneSpan * 1e-6) ** 2;
      const degenerateSpan = sceneSpan * 1e-5;
      const liftBiasY = pkt.isLifted2D ? 0.015 : 0;

      interface BuiltSegment {
        threeCoords: number[];
        mathCoords: number[];
        params: number[];
        tangents: number[];
      }

      const segments: BuiltSegment[] = [];
      let seg: BuiltSegment = { threeCoords: [], mathCoords: [], params: [], tangents: [] };
      let lastTx = 0;
      let lastTy = 0;
      let lastTz = 0;
      let hasFirst = false;
      let firstTx = 0;
      let firstTy = 0;
      let firstTz = 0;
      let firstMx = 0;
      let firstMy = 0;
      let firstMz = 0;
      let maxDispSq = 0;

      const flushSegment = (): void => {
        if (seg.threeCoords.length >= 6) {
          segments.push(seg);
        }
        seg = { threeCoords: [], mathCoords: [], params: [], tangents: [] };
      };

      const numVerts = Math.floor(pkt.positions.length / 3);
      for (let vi = 0; vi < numVerts; vi++) {
        const i = vi * 3;
        const x = pkt.positions[i];
        const y = pkt.positions[i + 1];
        const z = pkt.positions[i + 2];
        if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
          flushSegment();
          continue;
        }
        const mx = x + ox;
        const my = y + oy;
        const mz = z + oz;
        const tp = mathDeltaToSceneThree(x + (ox - cx), y + (oy - cy), z + (oz - cz), sceneXf);
        tp[1] += liftBiasY;
        if (!hasFirst) {
          firstTx = tp[0];
          firstTy = tp[1];
          firstTz = tp[2];
          firstMx = mx;
          firstMy = my;
          firstMz = mz;
          hasFirst = true;
        } else {
          const dFirstSq =
            (tp[0] - firstTx) ** 2 + (tp[1] - firstTy) ** 2 + (tp[2] - firstTz) ** 2;
          if (dFirstSq > maxDispSq) maxDispSq = dFirstSq;
        }
        if (seg.threeCoords.length >= 3) {
          const dSq =
            (tp[0] - lastTx) ** 2 + (tp[1] - lastTy) ** 2 + (tp[2] - lastTz) ** 2;
          if (dSq < dedupEpsSq) continue;
        }
        seg.threeCoords.push(tp[0], tp[1], tp[2]);
        seg.mathCoords.push(mx, my, mz);
        if (pkt.paramValues && vi < pkt.paramValues.length) {
          seg.params.push(pkt.paramValues[vi]);
        }
        if (pkt.tangents && i + 2 < pkt.tangents.length) {
          seg.tangents.push(pkt.tangents[i], pkt.tangents[i + 1], pkt.tangents[i + 2]);
        }
        lastTx = tp[0];
        lastTy = tp[1];
        lastTz = tp[2];
      }
      flushSegment();

      if (pkt.isDegeneratePoint || (hasFirst && Math.sqrt(maxDispSq) <= degenerateSpan)) {
        if (hasFirst) {
          const markerGeo = new THREE.SphereGeometry(sceneSpan * 0.018, 20, 20);
          const markerMat = new THREE.MeshStandardMaterial({
            color: col,
            roughness: 0.3,
            metalness: 0.1,
          });
          const marker = new THREE.Mesh(markerGeo, markerMat);
          marker.position.set(firstTx, firstTy, firstTz);
          marker.renderOrder = 3;
          const ptMeta: PointHitMeta = {
            targetKind: 'point',
            exprId: pkt.exprId,
            label: pkt.label,
            color: pkt.color,
            position: [firstMx, firstMy, firstMz],
          };
          marker.userData = ptMeta;
          entryGroup.add(marker);
          targets.push(marker);
        }
      } else {
        const isDashed = style === 'dashed' || style === 'dotted';
        const dashSize = style === 'dotted' ? sceneSpan * 0.01 : sceneSpan * 0.036;
        const gapSize = style === 'dotted' ? sceneSpan * 0.022 : sceneSpan * 0.024;

        for (const segData of segments) {
          const geo = new LineGeometry();
          geo.setPositions(segData.threeCoords);
          const mat = new LineMaterial({
            color: col.getHex(),
            linewidth: lineWidth,
            worldUnits: false,
            resolution: new THREE.Vector2(viewportW, viewportH),
            dashed: isDashed,
            dashScale: 1,
            dashSize,
            gapSize,
            alphaToCoverage: false,
          });
          const line = new Line2(geo, mat);
          line.renderOrder = 3;
          // Prevent bounding-sphere culling when camera zooms inside a helix or close to origin
          line.frustumCulled = false;
          if (isDashed) {
            line.computeLineDistances();
          }
          const cMeta: CurveHitMeta = {
            targetKind: 'curve',
            exprId: pkt.exprId,
            label: pkt.label,
            color: pkt.color,
            mathPoints: new Float64Array(segData.mathCoords),
            ...(segData.params.length === segData.mathCoords.length / 3
              ? { params: new Float64Array(segData.params) }
              : {}),
            ...(segData.tangents.length === segData.mathCoords.length
              ? { tangents: new Float64Array(segData.tangents) }
              : {}),
          };
          line.userData = cMeta;
          entryGroup.add(line);
          targets.push(line);
          mats.push(mat);
          line2Count++;
        }
      }
    } else if (pkt.kind === 'point') {
      const tp = mathToSceneThree(...pkt.position, sceneXf);
      const sphereGeo = new THREE.SphereGeometry(sceneSpan * 0.018, 20, 20);
      const sphereMat = new THREE.MeshStandardMaterial({
        color: new THREE.Color(pkt.color || '#f97316'),
        roughness: 0.3,
        metalness: 0.1,
      });
      const sphere = new THREE.Mesh(sphereGeo, sphereMat);
      sphere.position.set(tp[0], tp[1], tp[2]);
      sphere.renderOrder = 3;
      const cleanPtLabel = pkt.label ? cleanLatexSymbolForCanvas(pkt.label) : undefined;
      const ptMeta: PointHitMeta = {
        targetKind: 'point',
        exprId: pkt.exprId,
        label: cleanPtLabel,
        color: pkt.color,
        position: [...pkt.position],
      };
      sphere.userData = ptMeta;
      entryGroup.add(sphere);
      targets.push(sphere);

      if (cleanPtLabel) {
        const lbl = createTextSprite(cleanPtLabel, pkt.color || '#f97316', 30, sceneSpan * 0.042);
        lbl.position.set(tp[0], tp[1] + sceneSpan * 0.045, tp[2]);
        entryGroup.add(lbl);
      }
    } else if (pkt.kind === 'vector') {
      const oThree = mathToSceneThree(...pkt.origin, sceneXf);
      const tipMath: [number, number, number] = [
        pkt.origin[0] + pkt.direction[0],
        pkt.origin[1] + pkt.direction[1],
        pkt.origin[2] + pkt.direction[2],
      ];
      const tThree = mathToSceneThree(...tipMath, sceneXf);
      const originVec = new THREE.Vector3(oThree[0], oThree[1], oThree[2]);
      const tipVec = new THREE.Vector3(tThree[0], tThree[1], tThree[2]);
      const diffVec = tipVec.clone().sub(originVec);
      const totalLen = diffVec.length();
      if (totalLen > 1e-6) {
        const dirNorm = diffVec.clone().normalize();
        const col = new THREE.Color(pkt.color || '#f97316');
        const headLen = Math.min(sceneSpan * 0.055, totalLen * 0.32);
        const headRad = headLen * 0.36;
        const shaftLen = Math.max(totalLen - headLen, 1e-4);
        const shaftRad = Math.max(sceneSpan * 0.006, 0.025);
        const cleanVecLabel = pkt.label ? cleanLatexSymbolForCanvas(pkt.label) : undefined;
        const vMeta: VectorHitMeta = {
          targetKind: 'vector',
          exprId: pkt.exprId,
          label: cleanVecLabel,
          color: pkt.color,
          origin: [...pkt.origin],
          direction: [...pkt.direction],
        };

        const shaftGeo = new THREE.CylinderGeometry(shaftRad, shaftRad, shaftLen, 12);
        const shaftMat = new THREE.MeshStandardMaterial({ color: col, roughness: 0.35 });
        const shaft = new THREE.Mesh(shaftGeo, shaftMat);
        shaft.position.copy(originVec).addScaledVector(dirNorm, shaftLen * 0.5);
        shaft.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dirNorm);
        shaft.renderOrder = 3;
        shaft.userData = vMeta;
        entryGroup.add(shaft);
        targets.push(shaft);

        const coneGeo = new THREE.ConeGeometry(headRad, headLen, 16);
        const coneMat = new THREE.MeshStandardMaterial({ color: col, roughness: 0.35 });
        const cone = new THREE.Mesh(coneGeo, coneMat);
        cone.position.copy(originVec).addScaledVector(dirNorm, shaftLen + headLen * 0.5);
        cone.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dirNorm);
        cone.renderOrder = 3;
        cone.userData = vMeta;
        entryGroup.add(cone);
        targets.push(cone);

        if (cleanVecLabel) {
          const lbl = createTextSprite(cleanVecLabel, pkt.color || '#f97316', 30, sceneSpan * 0.042);
          lbl.position.copy(tipVec).addScaledVector(dirNorm, sceneSpan * 0.04);
          entryGroup.add(lbl);
        }
      }
    }

    if (entryGroup.children.length === 0) return null;
    return { hash: '', group: entryGroup, targets, lineMaterials: mats, isCurve, line2Count };
  }

  function rebuildContent(): void {
    const nextIds = new Set<string>();
    const xfKey = sceneXf.key;

    for (const pkt of currentPackets) {
      if (!pkt.visible || pkt.kind === 'error') continue;
      nextIds.add(pkt.exprId);
      const nextHash = hashPacket(pkt, xfKey, flags.isDark);
      const existing = packetCache.get(pkt.exprId);
      if (existing && existing.hash === nextHash) {
        continue;
      }
      if (existing) {
        contentGroup.remove(existing.group);
        disposeObjectTree(existing.group);
        packetCache.delete(pkt.exprId);
      }
      const built = buildEntryForPacket(pkt);
      if (built) {
        built.hash = nextHash;
        contentGroup.add(built.group);
        packetCache.set(pkt.exprId, built);
      }
    }

    for (const [id, entry] of Array.from(packetCache.entries())) {
      if (!nextIds.has(id)) {
        contentGroup.remove(entry.group);
        disposeObjectTree(entry.group);
        packetCache.delete(id);
      }
    }

    raycastTargets = [];
    activeCurveCount = 0;
    activeLine2Count = 0;
    for (const entry of packetCache.values()) {
      for (const tObj of entry.targets) {
        raycastTargets.push(tObj);
      }
      if (entry.isCurve) activeCurveCount++;
      activeLine2Count += entry.line2Count;
    }

    needsRender = true;
  }

  // Click/Shift-Click raycast probe handler (distinguish click vs orbit drag via 5px threshold)
  let pointerDownPos: { x: number; y: number } | null = null;

  const onPointerDown = (e: PointerEvent): void => {
    pointerDownPos = { x: e.clientX, y: e.clientY };
  };

  const onPointerUp = (e: PointerEvent): void => {
    if (!pointerDownPos) return;
    const dist = Math.hypot(e.clientX - pointerDownPos.x, e.clientY - pointerDownPos.y);
    pointerDownPos = null;
    if (dist > 6) return; // Was an orbit/pan drag
    if (!flags.showProbe && !e.shiftKey) return;
    if (raycastTargets.length === 0) return;

    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const ndcX = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    const ndcY = -((e.clientY - rect.top) / rect.height) * 2 + 1;

    raycaster.setFromCamera(new THREE.Vector2(ndcX, ndcY), activeCamera);
    const hits = raycaster.intersectObjects(raycastTargets, false);

    // Filter out hits outside the clipped bounding box
    const epsTol = sceneXf.maxSpan * 0.02;
    const validHits = hits.filter((h) => {
      const m = sceneThreeToMath(h.point.x, h.point.y, h.point.z, sceneXf);
      return (
        m[0] >= bounds.xMin - epsTol &&
        m[0] <= bounds.xMax + epsTol &&
        m[1] >= bounds.yMin - epsTol &&
        m[1] <= bounds.yMax + epsTol &&
        m[2] >= bounds.zMin - epsTol &&
        m[2] <= bounds.zMax + epsTol
      );
    });

    if (validHits.length === 0) {
      clearProbeVisuals();
      options.onProbeChange?.(null);
      return;
    }

    // Prefer curves, points, and vectors over coplanar/deeper surfaces
    const nearestDist = validHits[0].distance;
    const priorityHit =
      validHits.find((h) => {
        const meta = h.object.userData as ProbeTargetMeta;
        return (
          meta.targetKind !== 'surface' &&
          h.distance <= nearestDist + sceneSpan * 0.15
        );
      }) ?? validHits[0];

    const meta = priorityHit.object.userData as ProbeTargetMeta;
    const hitPt =
      (priorityHit as THREE.Intersection & { pointOnLine?: THREE.Vector3 }).pointOnLine ??
      priorityHit.point;
    const mPos = sceneThreeToMath(hitPt.x, hitPt.y, hitPt.z, sceneXf);

    if (meta.targetKind === 'curve') {
      const numPts = meta.mathPoints.length / 3;
      const segIdx = Math.min(
        Math.max(priorityHit.faceIndex ?? 0, 0),
        Math.max(numPts - 2, 0)
      );
      let px = mPos[0];
      let py = mPos[1];
      let pz = mPos[2];
      let paramT: number | undefined;
      let tangent: [number, number, number] | undefined;

      if (numPts >= 2) {
        const i0 = segIdx * 3;
        const i1 = (segIdx + 1) * 3;
        const x0 = meta.mathPoints[i0];
        const y0 = meta.mathPoints[i0 + 1];
        const z0 = meta.mathPoints[i0 + 2];
        const x1 = meta.mathPoints[i1];
        const y1 = meta.mathPoints[i1 + 1];
        const z1 = meta.mathPoints[i1 + 2];
        const dx = x1 - x0;
        const dy = y1 - y0;
        const dz = z1 - z0;
        const lenSq = dx * dx + dy * dy + dz * dz;
        const alpha =
          lenSq > 1e-24
            ? Math.min(
                Math.max(
                  ((mPos[0] - x0) * dx + (mPos[1] - y0) * dy + (mPos[2] - z0) * dz) / lenSq,
                  0
                ),
                1
              )
            : 0;
        px = x0 + alpha * dx;
        py = y0 + alpha * dy;
        pz = z0 + alpha * dz;

        if (meta.params && segIdx + 1 < meta.params.length) {
          paramT = meta.params[segIdx] + alpha * (meta.params[segIdx + 1] - meta.params[segIdx]);
        }
        if (meta.tangents && i1 + 2 < meta.tangents.length) {
          const tx = meta.tangents[i0] + alpha * (meta.tangents[i1] - meta.tangents[i0]);
          const ty = meta.tangents[i0 + 1] + alpha * (meta.tangents[i1 + 1] - meta.tangents[i0 + 1]);
          const tz = meta.tangents[i0 + 2] + alpha * (meta.tangents[i1 + 2] - meta.tangents[i0 + 2]);
          tangent = [tx, ty, tz];
        } else if (lenSq > 1e-24) {
          tangent = [dx, dy, dz];
        }
      }

      const speed = tangent ? Math.hypot(tangent[0], tangent[1], tangent[2]) : undefined;
      const tNorm =
        tangent && speed && speed > 1e-12
          ? ([tangent[0] / speed, tangent[1] / speed, tangent[2] / speed] as [number, number, number])
          : ([0, 0, 1] as [number, number, number]);

      const probe: Math3DProbeState = {
        exprId: meta.exprId,
        label: meta.label,
        color: meta.color,
        targetKind: 'curve',
        x: px,
        y: py,
        z: pz,
        nx: tNorm[0],
        ny: tNorm[1],
        nz: tNorm[2],
        ...(paramT !== undefined ? { paramT } : {}),
        ...(tangent ? { tangent } : {}),
        ...(speed !== undefined ? { speed } : {}),
      };
      renderProbeVisuals(probe);
      options.onProbeChange?.(probe);
      return;
    }

    if (meta.targetKind === 'point') {
      const probe: Math3DProbeState = {
        exprId: meta.exprId,
        label: meta.label,
        color: meta.color,
        targetKind: 'point',
        x: meta.position[0],
        y: meta.position[1],
        z: meta.position[2],
        nx: 0,
        ny: 0,
        nz: 1,
      };
      renderProbeVisuals(probe);
      options.onProbeChange?.(probe);
      return;
    }

    if (meta.targetKind === 'vector') {
      const mag = Math.hypot(meta.direction[0], meta.direction[1], meta.direction[2]);
      const dirN: [number, number, number] =
        mag > 1e-12
          ? [meta.direction[0] / mag, meta.direction[1] / mag, meta.direction[2] / mag]
          : [0, 0, 1];
      const probe: Math3DProbeState = {
        exprId: meta.exprId,
        label: meta.label,
        color: meta.color,
        targetKind: 'vector',
        x: meta.origin[0] + meta.direction[0],
        y: meta.origin[1] + meta.direction[1],
        z: meta.origin[2] + meta.direction[2],
        nx: dirN[0],
        ny: dirN[1],
        nz: dirN[2],
        speed: mag,
      };
      renderProbeVisuals(probe);
      options.onProbeChange?.(probe);
      return;
    }

    // Smoothly interpolate vertex normals via barycentric coordinates for high-accuracy ∂z/∂x, ∂z/∂y
    let interpNormal = priorityHit.face?.normal
      ? priorityHit.face.normal.clone()
      : new THREE.Vector3(0, 1, 0);
    if (priorityHit.face && priorityHit.object instanceof THREE.Mesh) {
      const geo = priorityHit.object.geometry as THREE.BufferGeometry;
      const posAttr = geo.getAttribute('position');
      const normAttr = geo.getAttribute('normal');
      if (posAttr && normAttr) {
        const { a, b, c } = priorityHit.face;
        const vA = new THREE.Vector3().fromBufferAttribute(posAttr, a);
        const vB = new THREE.Vector3().fromBufferAttribute(posAttr, b);
        const vC = new THREE.Vector3().fromBufferAttribute(posAttr, c);
        const nA = new THREE.Vector3().fromBufferAttribute(normAttr, a);
        const nB = new THREE.Vector3().fromBufferAttribute(normAttr, b);
        const nC = new THREE.Vector3().fromBufferAttribute(normAttr, c);
        const bary = new THREE.Vector3();
        if (THREE.Triangle.getBarycoord(priorityHit.point, vA, vB, vC, bary)) {
          const smoothN = new THREE.Vector3()
            .addScaledVector(nA, bary.x)
            .addScaledVector(nB, bary.y)
            .addScaledVector(nC, bary.z);
          if (smoothN.lengthSq() > 1e-10) {
            interpNormal = smoothN.normalize();
          }
        }
      }
    }

    const mNormRaw: [number, number, number] = [
      interpNormal.x * sceneXf.scale[0],
      -interpNormal.z * sceneXf.scale[1],
      interpNormal.y * sceneXf.scale[2],
    ];
    const nLen = Math.hypot(mNormRaw[0], mNormRaw[1], mNormRaw[2]) || 1;
    let nx = mNormRaw[0] / nLen;
    let ny = mNormRaw[1] / nLen;
    let nz = mNormRaw[2] / nLen;
    if (meta.isExplicit && nz < 0) {
      nx = -nx;
      ny = -ny;
      nz = -nz;
    }

    const probe: Math3DProbeState = {
      exprId: meta.exprId,
      label: meta.label,
      color: meta.color,
      targetKind: 'surface',
      x: mPos[0],
      y: mPos[1],
      z: mPos[2],
      nx,
      ny,
      nz,
      ...(meta.isExplicit && Math.abs(nz) > 1e-4 ? { dzdx: -nx / nz, dzdy: -ny / nz } : {}),
    };
    renderProbeVisuals(probe);
    options.onProbeChange?.(probe);
  };

  canvas.addEventListener('pointerdown', onPointerDown);
  canvas.addEventListener('pointerup', onPointerUp);

  // Render loop (smooth OrbitControls damping + on-demand rendering)
  const tick = (): void => {
    if (disposed) return;
    rafId = requestAnimationFrame(tick);
    const dampingMoved = controls.update();
    if (dampingMoved || needsRender) {
      needsRender = false;
      renderer.render(scene, activeCamera);
    }
  };

  rebuildAxes();
  rafId = requestAnimationFrame(tick);

  return {
    setPackets(packets) {
      currentPackets = packets;
      rebuildContent();
    },

    setBounds(nextBounds) {
      const changed =
        nextBounds.xMin !== bounds.xMin ||
        nextBounds.xMax !== bounds.xMax ||
        nextBounds.yMin !== bounds.yMin ||
        nextBounds.yMax !== bounds.yMax ||
        nextBounds.zMin !== bounds.zMin ||
        nextBounds.zMax !== bounds.zMax;
      if (!changed) return;
      bounds = { ...nextBounds };
      sceneXf = createSceneTransform(bounds, flags.aspectMode ?? 'equal');
      const hh = getOrthoHalfHeight();
      const asp = viewportW / Math.max(viewportH, 1);
      orthoCam.left = -hh * asp;
      orthoCam.right = hh * asp;
      orthoCam.top = hh;
      orthoCam.bottom = -hh;
      orthoCam.updateProjectionMatrix();
      syncCameraPlanes();
      rebuildAxes();
      rebuildContent();
    },

    setFlags(nextFlags) {
      const themeChanged = nextFlags.isDark !== flags.isDark;
      const aspectChanged = (nextFlags.aspectMode ?? 'equal') !== (flags.aspectMode ?? 'equal');
      const axesChanged =
        themeChanged ||
        aspectChanged ||
        nextFlags.showAxes !== flags.showAxes ||
        nextFlags.showBox !== flags.showBox ||
        nextFlags.showGrid !== flags.showGrid;
      const probeTurnedOff = flags.showProbe && !nextFlags.showProbe;
      flags = { ...nextFlags };
      if (aspectChanged) {
        sceneXf = createSceneTransform(bounds, flags.aspectMode ?? 'equal');
        syncCameraPlanes();
      }

      if (themeChanged || aspectChanged) {
        applyBackground();
        rebuildContent();
      }
      if (axesChanged) {
        rebuildAxes();
      }
      if (probeTurnedOff) {
        clearProbeVisuals();
        options.onProbeChange?.(null);
      }
      needsRender = true;
    },

    setProjection(nextProj) {
      if (nextProj === projectionMode) return;
      const prevPos = activeCamera.position.clone();
      const prevTarget = controls.target.clone();
      controls.dispose();

      projectionMode = nextProj;
      if (nextProj === 'orthographic') {
        const hh = getOrthoHalfHeight();
        const asp = viewportW / Math.max(viewportH, 1);
        orthoCam.left = -hh * asp;
        orthoCam.right = hh * asp;
        orthoCam.top = hh;
        orthoCam.bottom = -hh;
        orthoCam.zoom = 1;
        orthoCam.position.copy(prevPos);
        orthoCam.updateProjectionMatrix();
        activeCamera = orthoCam;
      } else {
        perspCam.aspect = viewportW / Math.max(viewportH, 1);
        perspCam.position.copy(prevPos);
        perspCam.updateProjectionMatrix();
        activeCamera = perspCam;
      }

      controls = createControls(activeCamera);
      controls.target.copy(prevTarget);
      controls.update();
      needsRender = true;
    },

    setCamera(cam: Math3DCameraState) {
      if (cam.projection !== projectionMode) {
        const prevTarget = controls.target.clone();
        controls.dispose();
        projectionMode = cam.projection;
        if (cam.projection === 'orthographic') {
          const hh = getOrthoHalfHeight();
          const asp = viewportW / Math.max(viewportH, 1);
          orthoCam.left = -hh * asp;
          orthoCam.right = hh * asp;
          orthoCam.top = hh;
          orthoCam.bottom = -hh;
          orthoCam.zoom = 1;
          orthoCam.updateProjectionMatrix();
          activeCamera = orthoCam;
        } else {
          perspCam.aspect = viewportW / Math.max(viewportH, 1);
          perspCam.updateProjectionMatrix();
          activeCamera = perspCam;
        }
        controls = createControls(activeCamera);
        controls.target.copy(prevTarget);
      }
      const p3 = mathToSceneThree(...cam.position, sceneXf);
      const t3 = mathToSceneThree(...cam.target, sceneXf);
      activeCamera.position.set(p3[0], p3[1], p3[2]);
      controls.target.set(t3[0], t3[1], t3[2]);
      syncCameraPlanes();
      controls.update();
      needsRender = true;
    },

    getCamera(): Math3DCameraState {
      return {
        position: sceneThreeToMath(
          activeCamera.position.x,
          activeCamera.position.y,
          activeCamera.position.z,
          sceneXf
        ),
        target: sceneThreeToMath(controls.target.x, controls.target.y, controls.target.z, sceneXf),
        projection: projectionMode,
      };
    },

    setViewPreset(preset: Math3DViewPreset) {
      const { position, target } = computeCameraPreset(preset, bounds);
      const p3 = mathToSceneThree(...position, sceneXf);
      const t3 = mathToSceneThree(...target, sceneXf);
      activeCamera.position.set(p3[0], p3[1], p3[2]);
      if (activeCamera instanceof THREE.OrthographicCamera) {
        activeCamera.zoom = 1;
        activeCamera.updateProjectionMatrix();
      }
      controls.target.set(t3[0], t3[1], t3[2]);
      syncCameraPlanes();
      controls.update();
      needsRender = true;
      options.onCameraChange?.({ position, target, projection: projectionMode });
    },

    setLastComputeMs(ms: number) {
      lastComputeMs = ms;
    },

    clearProbe() {
      clearProbeVisuals();
      options.onProbeChange?.(null);
    },

    clearProbeVisuals() {
      clearProbeVisuals();
    },

    resize(width, height, dpr) {
      const w = Math.max(Math.round(width), 1);
      const h = Math.max(Math.round(height), 1);
      viewportW = w;
      viewportH = h;
      renderer.setPixelRatio(Math.min(Math.max(dpr, 1), 2));
      renderer.setSize(w, h, false);

      const asp = w / h;
      perspCam.aspect = asp;
      perspCam.updateProjectionMatrix();

      const hh = getOrthoHalfHeight();
      orthoCam.left = -hh * asp;
      orthoCam.right = hh * asp;
      orthoCam.top = hh;
      orthoCam.bottom = -hh;
      orthoCam.updateProjectionMatrix();
      for (const entry of packetCache.values()) {
        for (const mat of entry.lineMaterials) {
          mat.resolution.set(w, h);
        }
      }
      needsRender = true;
    },

    renderNow() {
      if (disposed) return;
      controls.update();
      renderer.render(scene, activeCamera);
    },

    dispose() {
      disposed = true;
      intentionalContextLoss = true;
      cancelAnimationFrame(rafId);
      canvas.removeEventListener('pointerdown', onPointerDown);
      canvas.removeEventListener('pointerup', onPointerUp);
      canvas.removeEventListener('webglcontextlost', onContextLost);
      controls.dispose();
      if (axesGroup) disposeObjectTree(axesGroup);
      for (const entry of packetCache.values()) {
        disposeObjectTree(entry.group);
      }
      packetCache.clear();
      disposeObjectTree(contentGroup);
      disposeObjectTree(probeGroup);
      raycastTargets = [];
      activeCurveCount = 0;
      activeLine2Count = 0;
      if (typeof window !== 'undefined' && window.__GS_DEBUG__ === debugHook) {
        delete window.__GS_DEBUG__;
      }
      renderer.dispose();
      renderer.forceContextLoss();
    },
  };
}
