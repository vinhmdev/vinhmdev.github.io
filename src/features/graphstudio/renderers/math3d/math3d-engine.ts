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
  computeCameraPreset,
  createSceneTransform,
  DEFAULT_CAMERA_3D,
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
  exprId: string;
  label?: string;
  color: string;
  isExplicit?: boolean;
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

  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: true,
    alpha: false,
    preserveDrawingBuffer: true,
    powerPreference: 'high-performance',
  });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setSize(viewportW, viewportH, false);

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

  const initialCam = options.camera ?? DEFAULT_CAMERA_3D;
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

  let controls = createControls(activeCamera);
  controls.target.set(initTarget[0], initTarget[1], initTarget[2]);
  controls.update();

  const syncCameraPlanes = (): void => {
    const dist = Math.max(activeCamera.position.distanceTo(controls.target), sceneSpan * 0.05);
    const nextNear = Math.max(dist * 0.002, 0.001);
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
  };
  syncCameraPlanes();

  let axesGroup: THREE.Group | null = null;
  const contentGroup = new THREE.Group();
  contentGroup.name = 'math3d-content';
  scene.add(contentGroup);

  const probeGroup = new THREE.Group();
  probeGroup.name = 'math3d-probe';
  scene.add(probeGroup);

  let raycastTargets: THREE.Mesh[] = [];
  let lineMaterials: LineMaterial[] = [];
  const raycaster = new THREE.Raycaster();
  let needsRender = true;
  let rafId = 0;

  function createControls(cam: THREE.PerspectiveCamera | THREE.OrthographicCamera): OrbitControls {
    const ctrl = new OrbitControls(cam, canvas);
    ctrl.enableDamping = true;
    ctrl.dampingFactor = 0.09;
    ctrl.rotateSpeed = 0.75;
    ctrl.panSpeed = 0.75;
    ctrl.zoomSpeed = 0.95;
    ctrl.minPolarAngle = 0.01;
    ctrl.maxPolarAngle = Math.PI - 0.01;
    ctrl.minDistance = sceneSpan * 0.02;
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

  function rebuildContent(): void {
    while (contentGroup.children.length > 0) {
      const ch = contentGroup.children[0];
      contentGroup.remove(ch);
      disposeObjectTree(ch);
    }
    raycastTargets = [];
    lineMaterials = [];

    const [cx, cy, cz] = sceneXf.center;
    const [sx, sy, sz] = sceneXf.scale;

    for (const pkt of currentPackets) {
      if (!pkt.visible) continue;

      if (pkt.kind === 'surface') {
        if (pkt.positions.length === 0 || pkt.indices.length === 0) continue;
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

          // Transform normals by inverse scale (covariant normal matrix)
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
          contentGroup.add(backMesh, frontMesh);
          raycastTargets.push(frontMesh);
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
          contentGroup.add(mesh);
          raycastTargets.push(mesh);
        }
      } else if (pkt.kind === 'curve') {
        const ox = pkt.originOffset?.[0] ?? 0;
        const oy = pkt.originOffset?.[1] ?? 0;
        const oz = pkt.originOffset?.[2] ?? 0;
        const style = pkt.lineStyle ?? 'solid';
        const lineWidth = Math.max(0.5, pkt.lineWidth || 2.6);
        const col = new THREE.Color(pkt.color || '#f97316');
        const dedupEpsSq = (sceneSpan * 1e-6) ** 2;
        const degenerateSpan = sceneSpan * 1e-5;
        const liftBiasY = pkt.isLifted2D ? 0.015 : 0;

        const addFallbackMarker = (tx: number, ty: number, tz: number): void => {
          const markerGeo = new THREE.SphereGeometry(sceneSpan * 0.018, 20, 20);
          const markerMat = new THREE.MeshStandardMaterial({
            color: col,
            roughness: 0.3,
            metalness: 0.1,
          });
          const marker = new THREE.Mesh(markerGeo, markerMat);
          marker.position.set(tx, ty, tz);
          marker.renderOrder = 3;
          contentGroup.add(marker);
        };

        // Gather contiguous segments with NaN breaks & deduplicate zero-length steps
        const segments: number[][] = [];
        let seg: number[] = [];
        let lastTx = 0;
        let lastTy = 0;
        let lastTz = 0;
        let hasFirst = false;
        let firstTx = 0;
        let firstTy = 0;
        let firstTz = 0;
        let maxDispSq = 0;

        const flushSegment = (): void => {
          if (seg.length >= 6) {
            segments.push(seg);
          }
          seg = [];
        };

        for (let i = 0; i + 2 < pkt.positions.length; i += 3) {
          const x = pkt.positions[i];
          const y = pkt.positions[i + 1];
          const z = pkt.positions[i + 2];
          if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
            flushSegment();
            continue;
          }
          const tp = mathDeltaToSceneThree(x + ox - cx, y + oy - cy, z + oz - cz, sceneXf);
          tp[1] += liftBiasY;
          if (!hasFirst) {
            firstTx = tp[0];
            firstTy = tp[1];
            firstTz = tp[2];
            hasFirst = true;
          } else {
            const dFirstSq =
              (tp[0] - firstTx) ** 2 + (tp[1] - firstTy) ** 2 + (tp[2] - firstTz) ** 2;
            if (dFirstSq > maxDispSq) maxDispSq = dFirstSq;
          }
          if (seg.length >= 3) {
            const dSq =
              (tp[0] - lastTx) ** 2 + (tp[1] - lastTy) ** 2 + (tp[2] - lastTz) ** 2;
            if (dSq < dedupEpsSq) continue;
          }
          seg.push(tp[0], tp[1], tp[2]);
          lastTx = tp[0];
          lastTy = tp[1];
          lastTz = tp[2];
        }
        flushSegment();

        if (pkt.isDegeneratePoint || (hasFirst && Math.sqrt(maxDispSq) <= degenerateSpan)) {
          if (hasFirst) {
            addFallbackMarker(firstTx, firstTy, firstTz);
          }
          continue;
        }

        const isDashed = style === 'dashed' || style === 'dotted';
        const dashSize = style === 'dotted' ? sceneSpan * 0.01 : sceneSpan * 0.036;
        const gapSize = style === 'dotted' ? sceneSpan * 0.022 : sceneSpan * 0.024;

        for (const segCoords of segments) {
          const geo = new LineGeometry();
          geo.setPositions(segCoords);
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
          if (isDashed) {
            line.computeLineDistances();
          }
          contentGroup.add(line);
          lineMaterials.push(mat);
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
        contentGroup.add(sphere);

        if (pkt.label) {
          const lbl = createTextSprite(pkt.label, pkt.color || '#f97316', 30, sceneSpan * 0.042);
          lbl.position.set(tp[0], tp[1] + sceneSpan * 0.045, tp[2]);
          contentGroup.add(lbl);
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

          const shaftGeo = new THREE.CylinderGeometry(shaftRad, shaftRad, shaftLen, 12);
          const shaftMat = new THREE.MeshStandardMaterial({ color: col, roughness: 0.35 });
          const shaft = new THREE.Mesh(shaftGeo, shaftMat);
          shaft.position.copy(originVec).addScaledVector(dirNorm, shaftLen * 0.5);
          shaft.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dirNorm);
          shaft.renderOrder = 3;
          contentGroup.add(shaft);

          const coneGeo = new THREE.ConeGeometry(headRad, headLen, 16);
          const coneMat = new THREE.MeshStandardMaterial({ color: col, roughness: 0.35 });
          const cone = new THREE.Mesh(coneGeo, coneMat);
          cone.position.copy(originVec).addScaledVector(dirNorm, shaftLen + headLen * 0.5);
          cone.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dirNorm);
          cone.renderOrder = 3;
          contentGroup.add(cone);

          if (pkt.label) {
            const lbl = createTextSprite(pkt.label, pkt.color || '#f97316', 30, sceneSpan * 0.042);
            lbl.position.copy(tipVec).addScaledVector(dirNorm, sceneSpan * 0.04);
            contentGroup.add(lbl);
          }
        }
      }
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
    const epsTol = sceneXf.maxSpan * 0.005;
    const validHit = hits.find((h) => {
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

    if (!validHit) {
      clearProbeVisuals();
      options.onProbeChange?.(null);
      return;
    }

    const meta = validHit.object.userData as SurfaceMeshMeta;
    const mPos = sceneThreeToMath(validHit.point.x, validHit.point.y, validHit.point.z, sceneXf);

    // Smoothly interpolate vertex normals via barycentric coordinates for high-accuracy ∂z/∂x, ∂z/∂y
    let interpNormal = validHit.face?.normal
      ? validHit.face.normal.clone()
      : new THREE.Vector3(0, 1, 0);
    if (validHit.face && validHit.object instanceof THREE.Mesh) {
      const geo = validHit.object.geometry as THREE.BufferGeometry;
      const posAttr = geo.getAttribute('position');
      const normAttr = geo.getAttribute('normal');
      if (posAttr && normAttr) {
        const { a, b, c } = validHit.face;
        const vA = new THREE.Vector3().fromBufferAttribute(posAttr, a);
        const vB = new THREE.Vector3().fromBufferAttribute(posAttr, b);
        const vC = new THREE.Vector3().fromBufferAttribute(posAttr, c);
        const nA = new THREE.Vector3().fromBufferAttribute(normAttr, a);
        const nB = new THREE.Vector3().fromBufferAttribute(normAttr, b);
        const nC = new THREE.Vector3().fromBufferAttribute(normAttr, c);
        const bary = new THREE.Vector3();
        if (THREE.Triangle.getBarycoord(validHit.point, vA, vB, vC, bary)) {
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
      for (const mat of lineMaterials) {
        mat.resolution.set(w, h);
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
      cancelAnimationFrame(rafId);
      canvas.removeEventListener('pointerdown', onPointerDown);
      canvas.removeEventListener('pointerup', onPointerUp);
      controls.dispose();
      if (axesGroup) disposeObjectTree(axesGroup);
      disposeObjectTree(contentGroup);
      disposeObjectTree(probeGroup);
      lineMaterials = [];
      renderer.dispose();
      renderer.forceContextLoss();
    },
  };
}
