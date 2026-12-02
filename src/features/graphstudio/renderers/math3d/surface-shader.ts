/**
 * Custom GLSL Two-Sided Blinn-Phong + Hardware `fwidth()` Contour & Grid Shader
 * for Three.js Math 3D Surfaces.
 *
 * Features:
 * - Two-sided lighting with subtle back-face tint so folds & interiors stay clear
 * - 3 shading modes: Solid (user color), Heightmap (perceptual Turbo-like ramp), Wireframe
 * - Anti-aliased `fwidth()` iso-Z contour bands & parametric/XY grid overlay
 * - Exact Math Z-up bounding box clipping (`discard` fragments outside domain box)
 */
import * as THREE from 'three';
import type { SurfaceShadingMode, Viewport3DBounds } from '../../types/state';

const VERTEX_SHADER = /* glsl */ `
  attribute vec2 aGridUv;
  varying vec3 vNormalView;
  varying vec3 vViewPos;
  varying vec3 vMathPos;
  varying vec2 vGridUv;

  void main() {
    // Convert Three.js Y-up position back to Math Z-up for box clipping & contours
    vMathPos = vec3(position.x, -position.z, position.y);
    vGridUv = aGridUv;
    vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
    vViewPos = -mvPos.xyz;
    vNormalView = normalize(normalMatrix * normal);
    gl_Position = projectionMatrix * mvPos;
  }
`;

const FRAGMENT_SHADER = /* glsl */ `
  uniform vec3 uBaseColor;
  uniform float uOpacity;
  uniform int uShadingMode; // 0 = solid, 1 = heightmap, 2 = wireframe
  uniform float uShowContours;
  uniform float uShowWireframe;
  uniform float uZMin;
  uniform float uZMax;
  uniform vec3 uBoxMin;
  uniform vec3 uBoxMax;
  uniform float uIsDark;

  varying vec3 vNormalView;
  varying vec3 vViewPos;
  varying vec3 vMathPos;
  varying vec2 vGridUv;

  // Smooth scientific heightmap palette (indigo -> cyan -> emerald -> amber -> coral)
  vec3 heightPalette(float t) {
    float x = clamp(t, 0.0, 1.0);
    vec3 c0 = vec3(0.16, 0.24, 0.68);
    vec3 c1 = vec3(0.08, 0.62, 0.78);
    vec3 c2 = vec3(0.16, 0.76, 0.52);
    vec3 c3 = vec3(0.95, 0.72, 0.18);
    vec3 c4 = vec3(0.92, 0.28, 0.24);
    if (x < 0.25) return mix(c0, c1, x * 4.0);
    if (x < 0.50) return mix(c1, c2, (x - 0.25) * 4.0);
    if (x < 0.75) return mix(c2, c3, (x - 0.50) * 4.0);
    return mix(c3, c4, (x - 0.75) * 4.0);
  }

  void main() {
    // Exact Math Z-up bounding box clip with tiny epsilon
    vec3 eps = vec3(0.015);
    if (
      vMathPos.x < uBoxMin.x - eps.x || vMathPos.x > uBoxMax.x + eps.x ||
      vMathPos.y < uBoxMin.y - eps.y || vMathPos.y > uBoxMax.y + eps.y ||
      vMathPos.z < uBoxMin.z - eps.z || vMathPos.z > uBoxMax.z + eps.z
    ) {
      discard;
    }

    vec3 N = normalize(vNormalView);
    if (!gl_FrontFacing) {
      N = -N;
    }
    vec3 V = normalize(vViewPos);

    // Three-point studio Blinn-Phong lighting
    vec3 L1 = normalize(vec3(0.55, 0.78, 0.62));
    vec3 L2 = normalize(vec3(-0.65, -0.30, 0.50));
    vec3 H1 = normalize(L1 + V);

    float diff1 = max(dot(N, L1), 0.0);
    float diff2 = max(dot(N, L2), 0.0) * 0.35;
    float spec = pow(max(dot(N, H1), 0.0), 42.0) * 0.28;
    float rim = pow(1.0 - max(dot(N, V), 0.0), 2.5) * 0.14;

    float zRange = max(uZMax - uZMin, 1e-4);
    float hNorm = clamp((vMathPos.z - uZMin) / zRange, 0.0, 1.0);

    vec3 albedo = uShadingMode == 1 ? heightPalette(hNorm) : uBaseColor;
    // Slight cool/warm tonal shift on back-faces for immediate orientation clarity
    if (!gl_FrontFacing) {
      albedo = mix(albedo, vec3(0.28, 0.34, 0.44), 0.25);
    }

    float ambient = uIsDark > 0.5 ? 0.30 : 0.36;
    vec3 lit = albedo * (ambient + 0.68 * diff1 + diff2) + vec3(spec + rim * 0.6);

    // Hardware screen-space anti-aliased grid lines (uShowWireframe or wireframe shading)
    float gridMask = 0.0;
    if (uShowWireframe > 0.5 || uShadingMode == 2) {
      vec2 coord = vGridUv;
      vec2 grid = abs(fract(coord - 0.5) - 0.5) / max(fwidth(coord), vec2(1e-4));
      float line = min(grid.x, grid.y);
      gridMask = 1.0 - min(line, 1.0);
    }

    // Hardware screen-space anti-aliased iso-Z contour lines
    float contourMask = 0.0;
    if (uShowContours > 0.5 && uShadingMode != 2) {
      float stepZ = max(zRange / 10.0, 0.25);
      float cCoord = vMathPos.z / stepZ;
      float cDist = abs(fract(cCoord - 0.5) - 0.5) / max(fwidth(cCoord), 1e-4);
      contourMask = 1.0 - min(cDist, 1.0);
    }

    vec3 lineCol = uIsDark > 0.5 ? vec3(0.96, 0.97, 1.0) : vec3(0.08, 0.10, 0.14);

    if (uShadingMode == 2) {
      // Wireframe mode: crisp grid lines over faint tinted fill
      vec3 wfCol = mix(lit, mix(uBaseColor, lineCol, 0.35), gridMask);
      float wfAlpha = clamp(max(gridMask * 0.92, uOpacity * 0.18), 0.08, 1.0);
      gl_FragColor = vec4(wfCol, wfAlpha);
      return;
    }

    vec3 finalCol = lit;
    if (gridMask > 0.001) {
      finalCol = mix(finalCol, lineCol, gridMask * 0.22);
    }
    if (contourMask > 0.001) {
      finalCol = mix(finalCol, lineCol, contourMask * 0.42);
    }

    gl_FragColor = vec4(finalCol, clamp(uOpacity, 0.08, 1.0));
  }
`;

export function shadingModeToInt(mode: SurfaceShadingMode): number {
  if (mode === 'heightmap') return 1;
  if (mode === 'wireframe') return 2;
  return 0;
}

export function createSurfaceShaderMaterial(opts: {
  color: string;
  opacity: number;
  shading: SurfaceShadingMode;
  showContours: boolean;
  showWireframe: boolean;
  zMin: number;
  zMax: number;
  bounds: Viewport3DBounds;
  isDark: boolean;
}): THREE.ShaderMaterial {
  const baseColor = new THREE.Color(opts.color || '#f97316');
  const isTranslucent = opts.opacity < 0.98 || opts.shading === 'wireframe';
  // Keep depthWrite enabled for non-wireframe surfaces with opacity >= 0.35 so curved
  // folded meshes (torus, sphere, gyroid, wave) never self-occlude inside-out.
  const writeDepth = opts.shading !== 'wireframe' && opts.opacity >= 0.35;

  return new THREE.ShaderMaterial({
    vertexShader: VERTEX_SHADER,
    fragmentShader: FRAGMENT_SHADER,
    side: THREE.DoubleSide,
    transparent: isTranslucent,
    depthWrite: writeDepth,
    uniforms: {
      uBaseColor: { value: baseColor },
      uOpacity: { value: opts.opacity },
      uShadingMode: { value: shadingModeToInt(opts.shading) },
      uShowContours: { value: opts.showContours ? 1.0 : 0.0 },
      uShowWireframe: { value: opts.showWireframe ? 1.0 : 0.0 },
      uZMin: { value: opts.zMin },
      uZMax: { value: opts.zMax },
      uBoxMin: { value: new THREE.Vector3(opts.bounds.xMin, opts.bounds.yMin, opts.bounds.zMin) },
      uBoxMax: { value: new THREE.Vector3(opts.bounds.xMax, opts.bounds.yMax, opts.bounds.zMax) },
      uIsDark: { value: opts.isDark ? 1.0 : 0.0 },
    },
  });
}
