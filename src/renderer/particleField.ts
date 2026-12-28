import * as THREE from "three";
import type { FeatureSampler } from "@/model/evaluate";
import type { VisualClip } from "@/model/types";
import { evaluateParam } from "@/model/evaluate";
import { PhaseIntegrator } from "@/renderer/phase";
import { paramDescriptor } from "@/renderer/presets";
import {
  clamp01,
  configureDepthCamera,
  particleFamilyGates,
  particleVisualEnergy,
  reactiveGates,
} from "@/renderer/renderDynamics";
import { createRng } from "@/renderer/rng";

/** Concentric orbits: ten in a shared disc, then thin ones crossing it. */
export const ORBIT_COUNT = 14;
/** Overlapping lobes that give the loose dust a lit, billowing body. */
export const PUFF_COUNT = 14;
/** Samples of recent hits, spread from the centre to the rim. */
export const RIPPLE_STEPS = 16;
/** Seconds a hit takes to travel from the centre to the outermost orbit. */
const RIPPLE_TRAVEL = 0.42;

const VERTEX_SHADER = /* glsl */ `
#define ORBIT_COUNT ${ORBIT_COUNT}
#define PUFF_COUNT ${PUFF_COUNT}
#define RIPPLE_STEPS ${RIPPLE_STEPS}

uniform float uTime;
uniform float uSpread;
uniform float uPhase;
uniform float uTurbulence;
uniform float uBurst;
uniform float uSize;
uniform float uPixelRatio;
uniform float uOrbits;
uniform mat3 uDisc;
uniform vec4 uOrbit[ORBIT_COUNT];     // radius, width, inclination, node
uniform vec2 uOrbitLight[ORBIT_COUNT]; // brightness, arcs per turn
uniform vec4 uPuff[PUFF_COUNT];       // centre, radius
uniform float uRipple[RIPPLE_STEPS];

attribute vec4 aSeed; // independent uniform randoms
attribute vec4 aKind; // x: orbit or cloud, y: which one, z: magnitude, w: scatter

varying float vAlpha;
varying float vSoft;

const float TAU = 6.28318530718;
const vec3 LIGHT = vec3(-0.52, 0.68, 0.52);

vec3 sphere(float a, float b) {
  float y = 2.0 * b - 1.0;
  float r = sqrt(max(0.0, 1.0 - y * y));
  return vec3(r * cos(a * TAU), y, r * sin(a * TAU));
}

/** Strength of the hit passing through radius r (0 = centre, 1 = rim). */
float rippleAt(float r) {
  float x = clamp(r, 0.0, 1.0) * float(RIPPLE_STEPS - 1);
  int i = int(x);
  return mix(uRipple[i], uRipple[min(i + 1, RIPPLE_STEPS - 1)], fract(x));
}

// Dust on inclined circular orbits. Inner orbits turn faster, and each keeps
// its arcs of denser dust, so the rotation stays readable.
vec3 orbitPosition(out float light, out float hit) {
  int k = int(aKind.y * float(ORBIT_COUNT));
  vec4 orbit = uOrbit[k];
  float offset = (aSeed.x + aSeed.z + aKind.w - 1.5) * 1.6;
  bool sheet = aSeed.w < 0.3 && k < 10;
  float radius = sheet ? mix(0.36, 1.0, sqrt(aSeed.x)) : orbit.x + offset * orbit.y;
  float theta = aSeed.y * TAU;
  float arcs = uOrbitLight[k].y;
  theta += 0.55 / arcs * sin(theta * arcs + orbit.w);
  theta += uPhase * 0.42 * pow(sheet ? radius : orbit.x, -1.5);

  hit = rippleAt(radius);
  float lift = (aSeed.z - 0.5) * (sheet ? 0.05 : 0.025);
  lift += (aKind.w - 0.5) * hit * 0.16;
  vec3 pos = vec3(radius * cos(theta), lift, radius * sin(theta));
  float inc = orbit.z;
  pos.yz = mat2(cos(inc), sin(inc), -sin(inc), cos(inc)) * pos.yz;
  float node = orbit.w;
  pos.xz = mat2(cos(node), sin(node), -sin(node), cos(node)) * pos.xz;
  light = sheet ? 0.2 : 0.5 * uOrbitLight[k].x;
  return pos;
}

// Dust on the surface of overlapping lobes, lit from the upper left. Lobes in
// front dim what they cover, so the cloud reads as a volume, not a flat glow.
vec3 cloudPosition(out float light, out float hit) {
  int k = int(aKind.y * float(PUFF_COUNT));
  vec3 normal = sphere(aSeed.x, aSeed.y);
  float ruffle = sin(normal.x * 7.0 + float(k) + uTime * 0.21) * sin(normal.y * 8.0 + uTime * 0.17)
    * sin(normal.z * 6.0 + float(k) * 2.0);
  hit = rippleAt(length(uPuff[k].xyz));
  float shell = pow(aSeed.z, 0.38) * (1.0 + ruffle * 0.32);
  vec3 pos = uPuff[k].xyz + normal * uPuff[k].w * shell * (1.0 + hit * 0.1);
  // A few strays soften the silhouette into dust.
  if (aSeed.w > 0.3) pos *= 1.0 + 0.35 * pow(aKind.w, 12.0);

  float cover = 1.0;
  float shade = 1.0;
  for (int j = 0; j < PUFF_COUNT; j++) {
    if (j == k) continue;
    vec3 to = uPuff[j].xyz - pos;
    float r = uPuff[j].w;
    float front = smoothstep(0.0, r, to.z);
    cover *= 1.0 - 0.8 * front * smoothstep(r, r * 0.55, length(to.xy));
    float along = dot(to, LIGHT);
    shade *= 1.0 - 0.6 * smoothstep(0.0, r, along) * smoothstep(r, r * 0.4, length(to - LIGHT * along));
  }
  float facing = smoothstep(-0.35, 0.6, normal.z);
  float lit = max(0.0, dot(normal, LIGHT) * 0.6 + 0.4);
  light = (0.03 + 0.97 * lit * lit * shade) * cover * facing * (1.0 + ruffle * 1.4);
  return pos;
}

void main() {
  float light;
  float hit;
  bool onOrbit = aKind.x < uOrbits;
  // With orbits around it the cloud shrinks to a dense, bright core.
  float inCore = smoothstep(0.0, 0.8, uOrbits);
  float coreScale = mix(1.0, 0.3, inCore);
  vec3 pos = onOrbit ? orbitPosition(light, hit) : cloudPosition(light, hit) * coreScale;
  // Some cloud dust is drawn as wide, faint wisps: together they fill the
  // volume with smooth shading that the fine dust then gives texture.
  bool wisp = !onOrbit && aSeed.w < mix(0.09, 0.3, inCore);
  // Larger grains cover more of the packed disc and core, so they thin out.
  light *= mix(1.0, 1.5 / max(1.5, uSize), inCore) * (onOrbit ? 1.0 : mix(1.0, 3.0, inCore));
  vSoft = 0.0;
  // A little dust drifts far off the disc: depth, and near motes out of focus.
  bool stray = onOrbit && aKind.w > 0.965;
  if (stray) {
    pos = sphere(aSeed.x + uPhase * 0.02, aSeed.y) * mix(0.5, 1.75, aSeed.z);
    light = 0.5;
  }
  if (onOrbit) pos = uDisc * pos;

  // Turbulent drift, pure in time.
  float t = uTime * (0.6 + aSeed.w);
  pos += uTurbulence * (onOrbit ? 0.05 : 0.07) * vec3(
    sin(t * 1.7 + aSeed.x * 43.0),
    sin(t * 1.3 + aSeed.y * 91.0),
    sin(t * 2.1 + aSeed.z * 17.0)
  );
  // Hits throw a share of the dust outward; most of it holds the structure.
  float thrown = stray || wisp ? 0.0 : pow(aKind.w, 5.0);
  pos += normalize(pos + vec3(1e-5)) * uBurst * (0.06 + (onOrbit ? 0.75 : 0.3) * thrown);
  // Drifting motes ignore the pulse; near the lens it would make them jump.
  if (!stray) pos *= uSpread;

  vec4 mvPosition = modelViewMatrix * vec4(pos, 1.0);
  gl_Position = projectionMatrix * mvPosition;
  float distance = max(0.1, -mvPosition.z);
  // Motes near the lens grow and thin out like out-of-focus dust.
  float blur = onOrbit ? smoothstep(1.35, 0.5, distance) : 0.0;

  // Many fine grains, few large bodies.
  float body = pow(aKind.z, 26.0);
  float magnitude = onOrbit ? 0.75 + 0.6 * aKind.z + 3.0 * body : 0.6 + 0.7 * aKind.z;
  float shine = 0.4 + 0.6 * aSeed.w + 2.2 * body;
  if (!onOrbit) {
    if (wisp) magnitude = 10.0 + 9.0 * aKind.z;
    shine = wisp ? mix(0.17, 0.05, inCore) : mix(0.35, 0.7, inCore) * (1.0 + aSeed.w);
    vSoft = wisp ? 1.0 : 0.0;
  }
  // uPixelRatio carries the resolution scale so preview and export look the
  // same proportionally; 2.2 normalizes for the default camera distance.
  float size = uSize * magnitude * (1.0 + 0.35 * hit) * (1.0 + 3.0 * blur) * uPixelRatio * (2.2 / distance);
  // A sprite under ~2.5 px flickers as it crosses pixels. Draw it at that size
  // with the same total light instead, which also matches larger renders.
  float drawn = max(size, 2.5);
  gl_PointSize = drawn;

  float depth = smoothstep(3.3, 1.5, distance);
  float alpha = light * mix(0.35, 1.25, depth) * shine;
  alpha *= onOrbit ? 0.75 + 1.9 * hit * hit : 1.0 + hit * hit * mix(0.3, 0.9, inCore);
  alpha *= (size * size) / (drawn * drawn) / ((1.0 + 3.0 * blur) * (1.0 + 3.0 * blur));
  if (onOrbit) {
    // The core hides the far side of the orbits.
    float core = coreScale * 0.8 * uSpread;
    alpha *= 1.0 - 0.85 * (1.0 - smoothstep(0.6, 1.0, length(pos.xy) / core)) * step(pos.z, 0.0) * step(uOrbits, 0.98);
  }
  vAlpha = alpha;
  // Dust on the far, unlit side adds nothing; skip filling its pixels.
  if (light < 0.004) gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
}
`;

const FRAGMENT_SHADER = /* glsl */ `
uniform float uBrightness;
uniform float uEnergy;
varying float vAlpha;
varying float vSoft;

void main() {
  float d = length(gl_PointCoord - 0.5);
  if (d > 0.5) discard;
  float falloff = smoothstep(0.5, 0.0, d);
  falloff *= mix(1.0, falloff, vSoft);
  // Quadratic brightness response gives usable range before clipping.
  gl_FragColor = vec4(vec3(1.0), falloff * vAlpha * uBrightness * uBrightness * uEnergy);
}
`;

export interface Orbit {
  radius: number;
  width: number;
  inclination: number;
  node: number;
  light: number;
  arcs: number;
}

// Uneven spacing with one wide gap: the eye reads separate orbits, not a disc.
const DISC_RADII = [0.4, 0.45, 0.51, 0.58, 0.625, 0.67, 0.8, 0.84, 0.9, 0.98];
const DISC_WIDTHS = [0.012, 0.03, 0.01, 0.028, 0.008, 0.02, 0.01, 0.03, 0.01, 0.018];
const DISC_LIGHT = [1.5, 0.7, 1.3, 0.65, 1.6, 0.55, 1.5, 0.6, 1.2, 0.8];
const CROSSING_RADII = [0.74, 1.08, 1.2, 1.32];
const CROSSING_INCLINATIONS = [0.95, -0.62, 0.42, -0.24];

/** Orbit layout for a clip seed: a fixed composition with seeded variation. */
export function createOrbits(seed: number): Orbit[] {
  const rng = createRng(seed ^ 0x51ab);
  const around = (value: number, amount: number) => value * (1 + (rng() - 0.5) * amount);
  const disc = DISC_RADII.map((radius, i) => ({
    radius: around(radius, 0.03),
    width: around(DISC_WIDTHS[i], 0.6),
    inclination: (rng() - 0.5) * 0.07,
    node: rng() * Math.PI * 2,
    light: around(DISC_LIGHT[i], 0.4),
    arcs: 1 + Math.floor(rng() * 3),
  }));
  const crossing = CROSSING_RADII.map((radius, i) => ({
    radius: around(radius, 0.04),
    width: 0.008,
    inclination: around(CROSSING_INCLINATIONS[i], 0.3),
    node: rng() * Math.PI * 2,
    light: 0.75,
    arcs: 1,
  }));
  return [...disc, ...crossing];
}

export interface Puff {
  x: number;
  y: number;
  z: number;
  radius: number;
}

/** Cloud lobes: one large body, smaller ones budding from its surface. */
export function createPuffs(seed: number): Puff[] {
  const rng = createRng(seed ^ 0x9e37);
  const puffs: Puff[] = [{ x: 0, y: 0, z: 0, radius: 0.52 }];
  while (puffs.length < PUFF_COUNT) {
    // Golden-angle spacing keeps lobes from piling up on one side.
    const i = puffs.length;
    const y = 1 - (2 * (i - 0.5)) / (PUFF_COUNT - 1);
    const angle = i * 2.39996 + rng() * 0.9;
    const ring = Math.sqrt(1 - y * y);
    const reach = 0.4 + rng() * 0.28;
    puffs.push({
      x: Math.cos(angle) * ring * reach * 1.45,
      y: y * reach * 0.85,
      z: Math.sin(angle) * ring * reach,
      radius: 0.2 + rng() * 0.2,
    });
  }
  return puffs;
}

/**
 * How hard the dust is hit at a moment. The beat grid pulses even through
 * silence, so it only counts as far as there is low end or level behind it.
 */
export function hitStrength(features: FeatureSampler, time: number): number {
  const drive = clamp01(features("bass", time) * 0.6 + features("rms", time) * 0.5);
  return clamp01(
    (features("beat", time) * 0.75 + features("bar", time) * 0.25) * drive + features("onset", time) * 0.3 * drive,
  );
}

/** Recent hits by distance from the centre, so each one rolls outward. */
export function ripple(features: FeatureSampler, time: number, target: number[]): number[] {
  for (let i = 0; i < target.length; i++) {
    const delay = (i / Math.max(1, target.length - 1)) * RIPPLE_TRAVEL;
    target[i] = hitStrength(features, time - delay);
  }
  return target;
}

export interface ParticleAudioGates {
  motion: number;
  brightness: number;
}

export { particleVisualEnergy };

export function particleAudioGates(visualEnergy: number, reactivity: number): ParticleAudioGates {
  return reactiveGates(visualEnergy, reactivity);
}

/**
 * One particle-field instance per visual clip. Motion is a pure function of
 * (seed, time) in the vertex shader; only the trail accumulation buffer
 * carries state, decayed in a frame-rate-normalized way.
 */
export class ParticleFieldInstance {
  private readonly phase = new PhaseIntegrator();
  private readonly scene = new THREE.Scene();
  private readonly camera: THREE.PerspectiveCamera;
  private readonly material: THREE.ShaderMaterial;
  private points: THREE.Points | null = null;
  private currentCount = 0;
  private readonly seed: number;
  private readonly puffs: Puff[];
  private readonly euler = new THREE.Euler();
  private readonly rotation = new THREE.Matrix4();

  private targetA: THREE.WebGLRenderTarget;
  private targetB: THREE.WebGLRenderTarget;
  private readonly decayScene = new THREE.Scene();
  private readonly decayCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private readonly decayMaterial: THREE.ShaderMaterial;

  constructor(seed: number, width: number, height: number) {
    this.seed = seed;
    this.puffs = createPuffs(seed);
    const orbits = createOrbits(seed);
    this.camera = new THREE.PerspectiveCamera(60, width / height, 0.01, 50);
    this.camera.position.set(0, 0, 2.2);

    this.material = new THREE.ShaderMaterial({
      vertexShader: VERTEX_SHADER,
      fragmentShader: FRAGMENT_SHADER,
      uniforms: {
        uTime: { value: 0 },
        uSpread: { value: 1 },
        uPhase: { value: 0 },
        uTurbulence: { value: 0.3 },
        uBurst: { value: 0 },
        uSize: { value: 2 },
        uBrightness: { value: 0.8 },
        uEnergy: { value: 1 },
        uPixelRatio: { value: 1 },
        uOrbits: { value: 0.8 },
        uDisc: { value: new THREE.Matrix3() },
        uOrbit: { value: orbits.map((o) => new THREE.Vector4(o.radius, o.width, o.inclination, o.node)) },
        uOrbitLight: { value: orbits.map((o) => new THREE.Vector2(o.light, o.arcs)) },
        uPuff: { value: this.puffs.map((p) => new THREE.Vector4(p.x, p.y, p.z, p.radius)) },
        uRipple: { value: new Array<number>(RIPPLE_STEPS).fill(0) },
      },
      transparent: true,
      depthWrite: false,
      depthTest: false,
      blending: THREE.AdditiveBlending,
    });

    const targetOptions: THREE.RenderTargetOptions = {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      format: THREE.RGBAFormat,
      type: THREE.HalfFloatType,
      depthBuffer: false,
    };
    this.targetA = new THREE.WebGLRenderTarget(width, height, targetOptions);
    this.targetB = new THREE.WebGLRenderTarget(width, height, targetOptions);

    this.decayMaterial = new THREE.ShaderMaterial({
      vertexShader: /* glsl */ `
        varying vec2 vUv;
        void main() {
          vUv = uv;
          gl_Position = vec4(position.xy, 0.0, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform sampler2D uPrev;
        uniform float uDecay;
        varying vec2 vUv;
        void main() {
          vec4 prev = texture2D(uPrev, vUv);
          gl_FragColor = vec4(prev.rgb * uDecay, 1.0);
        }
      `,
      uniforms: {
        uPrev: { value: null },
        uDecay: { value: 0 },
      },
      depthWrite: false,
      depthTest: false,
    });
    const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.decayMaterial);
    this.decayScene.add(quad);
  }

  setSize(width: number, height: number): void {
    configureDepthCamera(this.camera, width / height, 0, 0.4, 0);
    this.targetA.setSize(width, height);
    this.targetB.setSize(width, height);
  }

  /** Texture holding the latest rendered (trailed) frame. */
  get texture(): THREE.Texture {
    return this.targetB.texture;
  }

  private rebuildGeometry(count: number): void {
    if (this.points) {
      this.scene.remove(this.points);
      this.points.geometry.dispose();
    }
    const rng = createRng(this.seed);
    const positions = new Float32Array(count * 3); // unused by shader, required by three
    const seeds = new Float32Array(count * 4).map(rng);
    const kinds = new Float32Array(count * 4).map(rng);
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute("aSeed", new THREE.BufferAttribute(seeds, 4));
    geometry.setAttribute("aKind", new THREE.BufferAttribute(kinds, 4));
    geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 10);
    this.points = new THREE.Points(geometry, this.material);
    this.points.frustumCulled = false;
    this.scene.add(this.points);
    this.currentCount = count;
  }

  /**
   * Renders the clip at an absolute timeline time into the trail buffer.
   * The clip is passed per-frame because the project document is immutable;
   * `dt` is the time since the previous rendered frame, used only for
   * frame-rate-normalized trail decay.
   */
  render(
    renderer: THREE.WebGLRenderer,
    clip: VisualClip,
    timelineTime: number,
    dt: number,
    features: FeatureSampler,
  ): void {
    const resolve = (key: string, time = timelineTime): number => {
      const desc = paramDescriptor(clip.presetId, key);
      if (!desc) return 0;
      return evaluateParam(
        clip,
        key,
        time,
        { min: desc.min, max: desc.max },
        desc.defaultValue,
        features,
      );
    };

    const count = Math.round(resolve("count"));
    if (count !== this.currentCount) this.rebuildGeometry(count);

    const clipTime = timelineTime - clip.start;
    const reactivity = resolve("reactivity");
    const gates = particleFamilyGates(features, timelineTime, reactivity);
    const uniforms = this.material.uniforms;
    const aspect = this.targetA.width / this.targetA.height;
    configureDepthCamera(this.camera, aspect, clipTime, gates.depth * 0.4, 0.08);
    uniforms.uTime.value = clipTime;
    uniforms.uSpread.value = resolve("spread") * (0.8 + 0.2 * clamp01((aspect - 0.56) / 0.64));
    const phase = this.phase.at(
      clip,
      timelineTime,
      features,
      ["speed", "reactivity"],
      (t) => {
        // Orbits keep turning in quiet passages, just slower.
        const { motion } = particleFamilyGates(features, t, resolve("reactivity", t));
        return resolve("speed", t) * (0.35 + 0.65 * motion);
      },
    );
    uniforms.uPhase.value = phase;
    uniforms.uTurbulence.value = resolve("turbulence") * (0.3 + 0.7 * gates.motion);
    uniforms.uBurst.value = resolve("burst") * gates.motion;
    uniforms.uSize.value = resolve("size");
    // Quiet verses dim but stay readable: the shader squares this value.
    uniforms.uBrightness.value = resolve("brightness") * (0.55 + 0.45 * gates.brightness);
    // Scale point size with vertical resolution so 1080p export matches the
    // smaller preview canvas proportionally.
    uniforms.uPixelRatio.value = this.targetA.height / 540;
    uniforms.uOrbits.value = resolve("orbits");
    const hits = ripple(features, timelineTime, uniforms.uRipple.value as number[]);
    this.updateDisc(clipTime, aspect);
    this.updatePuffs(clipTime, phase);

    const trail = resolve("trail");
    // Normalize decay so trails look the same at any frame rate: `trail` is
    // the per-frame keep factor at 30 FPS.
    const decay = trail <= 0 ? 0 : Math.exp(Math.log(trail) * dt * 30);
    // Compensate additive gain on two axes so the field reads as texture
    // instead of clipping to flat white: longer trails accumulate to
    // alpha/(1-decay), and more particles overlap more per pixel.
    const trailNorm = Math.min(1, Math.max(0.08, (1 - decay) * 2.0));
    // sqrt: perceived additive coverage grows with the square root of count,
    // so linear normalization over-dims dense fields into faint dust.
    const countNorm = Math.min(1, Math.sqrt(2000 / Math.max(1, count)));
    // A hit lights one band at a time. When fast hits light every band at once,
    // hold the exposure back so the orbits stay separate.
    const lit = hits.reduce((sum, hit) => sum + hit * hit, 0) / hits.length;
    uniforms.uEnergy.value = (trailNorm * countNorm * 5.4) / (1 + 0.8 * lit);

    // 1. Decay previous accumulation from B into A.
    this.decayMaterial.uniforms.uPrev.value = this.targetB.texture;
    this.decayMaterial.uniforms.uDecay.value = decay;
    renderer.setRenderTarget(this.targetA);
    renderer.render(this.decayScene, this.decayCamera);

    // 2. Draw particles additively on top.
    const prevAutoClear = renderer.autoClear;
    renderer.autoClear = false;
    renderer.render(this.scene, this.camera);
    renderer.autoClear = prevAutoClear;
    renderer.setRenderTarget(null);

    // 3. Swap: B always holds the latest frame.
    const tmp = this.targetA;
    this.targetA = this.targetB;
    this.targetB = tmp;
  }

  /**
   * Tips the orbits toward the viewer with a slow sway. The disc is wider than
   * a portrait frame, so there it rolls upright to run along the long side.
   */
  private updateDisc(clipTime: number, aspect: number): void {
    const roll = -0.24 - 0.85 * clamp01((1.2 - aspect) / 0.6);
    this.euler.set(
      0.42 + 0.1 * Math.sin(clipTime * 0.19),
      0,
      roll + 0.07 * Math.sin(clipTime * 0.13),
      "ZXY",
    );
    (this.material.uniforms.uDisc.value as THREE.Matrix3).setFromMatrix4(
      this.rotation.makeRotationFromEuler(this.euler),
    );
  }

  /** Turns the cloud slowly while its lobes swell and settle on their own. */
  private updatePuffs(clipTime: number, phase: number): void {
    const cos = Math.cos(phase * 0.35);
    const sin = Math.sin(phase * 0.35);
    const target = this.material.uniforms.uPuff.value as THREE.Vector4[];
    this.puffs.forEach((puff, i) => {
      const bob = Math.sin(clipTime * (0.31 + (i % 5) * 0.06) + i * 2.4);
      target[i].set(
        puff.x * cos + puff.z * sin,
        puff.y + bob * 0.04,
        puff.z * cos - puff.x * sin,
        puff.radius * (1 + bob * 0.1),
      );
    });
  }

  /** Clears trail accumulation (used on seek to keep output deterministic). */
  reset(renderer: THREE.WebGLRenderer): void {
    for (const target of [this.targetA, this.targetB]) {
      renderer.setRenderTarget(target);
      renderer.setClearColor(0x000000, 1);
      renderer.clear(true, false, false);
    }
    renderer.setRenderTarget(null);
  }

  dispose(): void {
    this.points?.geometry.dispose();
    this.material.dispose();
    this.decayMaterial.dispose();
    this.targetA.dispose();
    this.targetB.dispose();
  }
}
