import * as THREE from "three";
import { SPECTRAL_BIN_COUNT, type SpectralSampler } from "@/audio/features";
import type { FeatureSampler } from "@/model/evaluate";
import { evaluateParam } from "@/model/evaluate";
import type { VisualClip } from "@/model/types";
import { PhaseIntegrator } from "@/renderer/phase";
import { paramDescriptor } from "@/renderer/presets";
import { clamp01, flowFamilyGates } from "@/renderer/renderDynamics";
import { createRng } from "@/renderer/rng";

/** Ridges on screen. Each is a frozen slice of the spectrum. */
const ROWS = 52;
/** Points along one ridge; odd, so one point sits exactly in the centre. */
const COLUMNS = 257;
/** Spectrum samples folded into one ridge, so hits between ridges still show. */
const SLICES = 5;
/** Seconds a change in level needs to sweep from the front ridge to the last. */
const SWEEP_SECONDS = 0.42;
/** Search steps per second in `ridgeBirthTime`. */
const HISTORY_GRID = 30;

function smoothstep(from: number, to: number, value: number): number {
  const t = clamp01((value - from) / (to - from));
  return t * t * (3 - 2 * t);
}

function resolveParam(
  clip: VisualClip,
  key: string,
  timelineTime: number,
  features: FeatureSampler,
): number {
  const desc = paramDescriptor(clip.presetId, key);
  if (!desc) return 0;
  return evaluateParam(clip, key, timelineTime, { min: desc.min, max: desc.max }, desc.defaultValue, features);
}

export function spectralTerrainRidge(rawLevel: number, contrast: number): number {
  const level = Math.max(0, rawLevel);
  const drive = Math.max(0.001, contrast);
  const compressed = Math.log1p(level * drive) / Math.log1p(drive);
  return Math.pow(compressed, 1.35);
}

/**
 * New ridges per second for a `history` value. The rate stays far below the
 * frame rate: at one ridge per frame the rolling lines would appear to stand
 * still or run backwards.
 */
export function ridgeRate(history: number): number {
  return ROWS / (4.2 + 2.6 * Math.max(0, history));
}

/** Samples the bins with a cubic B-spline, which has no visible steps or kinks. */
export function smoothBin(bins: Float32Array, position: number): number {
  const last = bins.length - 1;
  const p = Math.min(last, Math.max(0, position));
  const i = Math.floor(p);
  const t = p - i;
  const at = (index: number) => bins[Math.min(last, Math.max(0, index))];
  const t2 = t * t;
  const t3 = t2 * t;
  return (
    (at(i - 1) * (1 - t) ** 3 +
      at(i) * (3 * t3 - 6 * t2 + 4) +
      at(i + 1) * (-3 * t3 + 3 * t2 + 3 * t + 1) +
      at(i + 2) * t3) /
    6
  );
}

/**
 * The time at which `ridge` was created: the inverse of `travelled`. Searched
 * on a fixed grid, so the answer doesn't depend on the current time and a
 * ridge keeps the same sound for as long as it is visible. Ridges from before
 * the clip start use the speed at the start.
 */
export function ridgeBirthTime(
  ridge: number,
  clipStart: number,
  timelineTime: number,
  startRate: number,
  travelled: (timelineTime: number) => number,
): number {
  if (ridge <= 0) return clipStart + ridge / startRate;
  let low = 0;
  let high = Math.ceil((timelineTime - clipStart) * HISTORY_GRID) + 1;
  while (high - low > 1) {
    const middle = (low + high) >> 1;
    if (travelled(clipStart + middle / HISTORY_GRID) < ridge) low = middle;
    else high = middle;
  }
  const from = travelled(clipStart + low / HISTORY_GRID);
  const to = travelled(clipStart + high / HISTORY_GRID);
  const fraction = to > from ? (ridge - from) / (to - from) : 0;
  return clipStart + (low + fraction) / HISTORY_GRID;
}

export interface TerrainLayout {
  /** Sideways offset of the summit, in half-widths. */
  offset: number;
  /** Per side: how bins are spread from the centre outwards. */
  warp: [number, number];
  /** Per side: overall level, so the two flanks are not mirror images. */
  gain: [number, number];
  /** Number of crags across half a ridge. */
  crags: number;
  noiseSeed: number;
}

export function createTerrainLayout(seed: number): TerrainLayout {
  const rng = createRng(seed);
  const side = (min: number, max: number) => min + (max - min) * rng();
  return {
    offset: side(-0.16, 0.16),
    warp: [side(0.72, 1.2), side(0.72, 1.2)],
    gain: [side(0.78, 1.12), side(0.78, 1.12)],
    crags: side(5, 9.5),
    noiseSeed: Math.floor(rng() * 0x7fffffff),
  };
}

function hash2(x: number, y: number, seed: number): number {
  let h = Math.imul(x, 0x27d4eb2d) ^ Math.imul(y, 0x165667b1) ^ seed;
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/** Smooth 0..1 value noise. */
function noise2(x: number, y: number, seed: number): number {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  // Quintic easing: no kinks in the slope where noise cells meet.
  const u = fx * fx * fx * (fx * (fx * 6 - 15) + 10);
  const v = fy * fy * fy * (fy * (fy * 6 - 15) + 10);
  const a = hash2(ix, iy, seed);
  const b = hash2(ix + 1, iy, seed);
  const c = hash2(ix, iy + 1, seed);
  const d = hash2(ix + 1, iy + 1, seed);
  return (a + (b - a) * u) * (1 - v) + (c + (d - c) * u) * v;
}

/**
 * Height of ridge `ridge` at `x` (-1..1 across). Bass sits in the middle and
 * treble on the flanks; seeded crags break up the spectrum's plateaus and
 * drift slowly from ridge to ridge, so neighbours read as one landscape.
 */
export function ridgeElevation(
  bins: Float32Array,
  x: number,
  ridge: number,
  contrast: number,
  layout: TerrainLayout,
): number {
  const side = x < layout.offset ? 0 : 1;
  const reach = side === 0 ? 1 + layout.offset : 1 - layout.offset;
  const u = Math.abs(x - layout.offset) / reach;
  if (u >= 1) return 0;

  const position = Math.pow(u, layout.warp[side]) * (bins.length - 1);
  const level =
    smoothBin(bins, position) * 0.5 +
    (smoothBin(bins, position - 1.6) + smoothBin(bins, position + 1.6)) * 0.25;
  // Treble bins are quieter; lift them so the flanks stay alive.
  const tilted = spectralTerrainRidge(level * (0.82 + 0.6 * u), contrast);
  const gain = 1 + (layout.gain[side] - 1) * smoothstep(0, 0.3, u);

  const nx = x * layout.crags;
  const broad = noise2(nx, ridge * 0.16, layout.noiseSeed);
  const medium = noise2(nx * 1.9 + 17, ridge * 0.27, layout.noiseSeed + 1);
  const fine = noise2(nx * 3.9 + 41, ridge * 0.55, layout.noiseSeed + 2);
  const crag = smoothstep(0.12, 0.88, broad * 0.6 + medium * 0.4);

  const envelope = (1 - smoothstep(0.3, 1, u)) ** 0.8;
  const mountains = tilted * gain * (0.16 + 0.98 * crag + 0.1 * (fine - 0.5));
  const foothills = 0.018 + 0.04 * medium + 0.02 * fine;
  return Math.max(0, envelope * (mountains + foothills));
}

const VERTEX_SHADER = /* glsl */ `
#define ROWS ${ROWS}
#define LAST_COLUMN ${COLUMNS - 1}

uniform highp sampler2D uProfiles;
uniform float uHeadSlot;
uniform float uTravel;
/** Per ridge: height, brightness. */
uniform vec2 uRows[ROWS];
uniform float uAspect;
uniform float uHalfHeight;
uniform float uWidth;
uniform float uDepth;
uniform float uHorizon;
uniform float uEye;
uniform float uSway;
uniform float uLine;

attribute float aRow;
attribute float aColumn;
attribute float aSide;
attribute float aFill;

varying float vOffset;
varying float vHalfWidth;
varying float vLevel;
varying float vLight;
varying float vAcross;
varying float vFill;

float elevation(int slot, float column) {
  return texelFetch(uProfiles, ivec2(int(clamp(column, 0.0, float(LAST_COLUMN))), slot), 0).r;
}

void main() {
  int row = int(aRow + 0.5);
  int slot = int(mod(uHeadSlot - aRow + float(ROWS), float(ROWS)) + 0.5) % ROWS;
  float age = aRow + uTravel;
  float along = age / float(ROWS);
  // Perspective with a level camera: a ridge only shrinks and climbs towards
  // the horizon, so every ridge stays a clean horizontal slice.
  float scale = 1.0 / (1.0 + uDepth * pow(along, 1.15));
  float rise = smoothstep(0.0, 2.6, age);
  float height = uRows[row].x * rise * scale;

  vec3 columns = aColumn + vec3(-1.0, 0.0, 1.0);
  vec3 x = (columns / float(LAST_COLUMN) * 2.0 - 1.0) * uWidth * scale + uSway * (1.0 - scale);
  vec3 levels = vec3(elevation(slot, columns.x), elevation(slot, columns.y), elevation(slot, columns.z));
  vec3 y = uHorizon - uEye * scale + levels * height;

  // Everything below works in pixels so the line width is even on slopes.
  vec2 before = vec2(x.x, y.x) * uHalfHeight;
  vec2 here = vec2(x.y, y.y) * uHalfHeight;
  vec2 after = vec2(x.z, y.z) * uHalfHeight;
  vec2 incoming = normalize(here - before);
  vec2 outgoing = normalize(after - here);
  vec2 tangent = normalize(incoming + outgoing);
  vec2 normal = vec2(-tangent.y, tangent.x);
  float miter = min(1.6, 1.0 / max(0.4, dot(tangent, outgoing)));

  float halfWidth = uLine * mix(0.45, 1.0, scale) * (0.85 + 0.5 * levels.y);
  float reach = halfWidth + 1.0;
  // Ridges behind stand higher, so a curtain can stop at its own ground line.
  vec2 position = aFill > 0.5
    ? vec2(here.x, mix((uHorizon - uEye * scale) * uHalfHeight - uLine, here.y, aSide))
    : here + normal * aSide * reach * miter;

  vOffset = aSide * reach;
  vHalfWidth = halfWidth;
  vLevel = levels.y;
  float distanceFade = pow(max(0.0, 1.0 - along), 1.5);
  vLight = uRows[row].y * distanceFade * smoothstep(0.3, 2.6, age);
  vAcross = aColumn / float(LAST_COLUMN) * 2.0 - 1.0;
  vFill = aFill;
  gl_Position = vec4(position.x / (uHalfHeight * uAspect), position.y / uHalfHeight, 0.0, 1.0);
}
`;

const FRAGMENT_SHADER = /* glsl */ `
varying float vOffset;
varying float vHalfWidth;
varying float vLevel;
varying float vLight;
varying float vAcross;
varying float vFill;

void main() {
  if (vFill > 0.5) {
    gl_FragColor = vec4(0.0, 0.0, 0.0, 1.0);
    return;
  }
  // Box-filtered coverage: thin lines get dimmer instead of breaking up.
  float d = abs(vOffset);
  float coverage = clamp(vHalfWidth + 0.5 - d, 0.0, 1.0) * min(1.0, vHalfWidth * 2.0);
  float edge = 1.0 - smoothstep(0.5, 0.97, abs(vAcross));
  float light = 0.16 + 0.5 * smoothstep(0.0, 0.28, vLevel) + 0.86 * smoothstep(0.24, 0.8, vLevel);
  gl_FragColor = vec4(vec3(light * vLight * edge * coverage), 0.0);
}
`;

/**
 * One indexed mesh, farthest ridge first. Each ridge is a black curtain that
 * hides whatever lies behind it, followed by its line as a ribbon.
 */
function createTerrainGeometry(): THREE.BufferGeometry {
  const perRow = COLUMNS * 4;
  const count = ROWS * perRow;
  const rows = new Float32Array(count);
  const columns = new Float32Array(count);
  const sides = new Float32Array(count);
  const fills = new Float32Array(count);
  const indices = new Uint32Array(ROWS * (COLUMNS - 1) * 12);
  let cursor = 0;

  for (let order = 0; order < ROWS; order++) {
    const row = ROWS - 1 - order;
    for (let strip = 0; strip < 2; strip++) {
      const base = order * perRow + strip * COLUMNS * 2;
      const isFill = strip === 0;
      for (let column = 0; column < COLUMNS; column++) {
        for (let side = 0; side < 2; side++) {
          const vertex = base + column * 2 + side;
          rows[vertex] = row;
          columns[vertex] = column;
          sides[vertex] = isFill ? side : side * 2 - 1;
          fills[vertex] = isFill ? 1 : 0;
        }
        if (column === COLUMNS - 1) continue;
        const a = base + column * 2;
        indices.set([a, a + 2, a + 1, a + 1, a + 2, a + 3], cursor);
        cursor += 6;
      }
    }
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array(count * 3), 3));
  geometry.setAttribute("aRow", new THREE.BufferAttribute(rows, 1));
  geometry.setAttribute("aColumn", new THREE.BufferAttribute(columns, 1));
  geometry.setAttribute("aSide", new THREE.BufferAttribute(sides, 1));
  geometry.setAttribute("aFill", new THREE.BufferAttribute(fills, 1));
  geometry.setIndex(new THREE.BufferAttribute(indices, 1));
  return geometry;
}

/** Mean of a feature over the last `window` seconds: motion without jitter. */
function averageFeature(
  features: FeatureSampler,
  source: Parameters<FeatureSampler>[0],
  time: number,
  window: number,
  samples: number,
): number {
  let sum = 0;
  for (let i = 0; i < samples; i++) sum += features(source, time - (i / samples) * window);
  return sum / samples;
}

/**
 * The spectrum's history as ridgelines rolling away from the viewer. Ridge k
 * is created when the travelled distance reaches k and keeps the sound of that
 * moment, so the landscape moves instead of boiling.
 */
export class SpectralTerrainInstance {
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private readonly geometry = createTerrainGeometry();
  private readonly material: THREE.ShaderMaterial;
  private readonly target: THREE.WebGLRenderTarget;
  private readonly phase = new PhaseIntegrator();
  private readonly layout: TerrainLayout;
  private readonly swayPhase: number;

  private readonly profiles = new Float32Array(COLUMNS * ROWS);
  private readonly profileTexture: THREE.DataTexture;
  private readonly rowValues = Array.from({ length: ROWS }, () => new THREE.Vector2());
  /** Which ridge each texture row holds. Only saves work; see `bakeRidges`. */
  private readonly bakedRidges = new Array<number | null>(ROWS).fill(null);
  private bakedClip: VisualClip | null = null;
  private bakedFeatures: FeatureSampler | null = null;

  private readonly slice = new Float32Array(SPECTRAL_BIN_COUNT);
  private readonly bins = new Float32Array(SPECTRAL_BIN_COUNT);

  constructor(seed: number, width: number, height: number) {
    this.layout = createTerrainLayout(seed);
    this.swayPhase = createRng(seed ^ 0x5bd1e995)() * Math.PI * 2;

    this.profileTexture = new THREE.DataTexture(
      this.profiles,
      COLUMNS,
      ROWS,
      THREE.RedFormat,
      THREE.FloatType,
    );
    this.profileTexture.unpackAlignment = 4;

    this.material = new THREE.ShaderMaterial({
      vertexShader: VERTEX_SHADER,
      fragmentShader: FRAGMENT_SHADER,
      uniforms: {
        uProfiles: { value: this.profileTexture },
        uHeadSlot: { value: 0 },
        uTravel: { value: 0 },
        uRows: { value: this.rowValues },
        uAspect: { value: width / height },
        uHalfHeight: { value: height / 2 },
        uWidth: { value: 1.5 },
        uDepth: { value: 2 },
        uHorizon: { value: 0.4 },
        uEye: { value: 1.2 },
        uSway: { value: 0 },
        uLine: { value: 1 },
      },
      // Curtains (alpha 1) replace what is behind them, lines (alpha 0) add.
      transparent: true,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
      depthTest: false,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    const mesh = new THREE.Mesh(this.geometry, this.material);
    mesh.frustumCulled = false;
    this.scene.add(mesh);

    this.target = new THREE.WebGLRenderTarget(width, height, {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      format: THREE.RGBAFormat,
      type: THREE.HalfFloatType,
      depthBuffer: false,
    });
  }

  setSize(width: number, height: number): void {
    this.material.uniforms.uAspect.value = width / height;
    this.material.uniforms.uHalfHeight.value = height / 2;
    this.target.setSize(width, height);
  }

  get texture(): THREE.Texture {
    return this.target.texture;
  }

  private travelled(clip: VisualClip, timelineTime: number, features: FeatureSampler): number {
    return this.phase.at(clip, timelineTime, features, ["history"], (time) =>
      ridgeRate(resolveParam(clip, "history", time, features)),
    );
  }

  /** Bakes the ridges on screen that aren't in the profile texture yet. */
  private bakeRidges(
    clip: VisualClip,
    timelineTime: number,
    head: number,
    features: FeatureSampler,
    spectrum: SpectralSampler,
  ): void {
    // The spectrum comes from the same analysis as the features, but callers
    // recreate its sampler every frame, so only `features` identifies the song.
    if (clip !== this.bakedClip || features !== this.bakedFeatures) {
      this.bakedRidges.fill(null);
      this.bakedClip = clip;
      this.bakedFeatures = features;
    }
    const startRate = ridgeRate(resolveParam(clip, "history", clip.start, features));
    const travelled = (time: number) => this.travelled(clip, time, features);
    let changed = false;
    for (let row = 0; row < ROWS; row++) {
      const ridge = head - row;
      const slot = ((ridge % ROWS) + ROWS) % ROWS;
      if (this.bakedRidges[slot] === ridge) continue;
      const born = ridgeBirthTime(ridge, clip.start, timelineTime, startRate, travelled);
      this.bakeRidge(clip, ridge, slot, born, features, spectrum);
      this.bakedRidges[slot] = ridge;
      changed = true;
    }
    if (changed) this.profileTexture.needsUpdate = true;
  }

  private bakeRidge(
    clip: VisualClip,
    ridge: number,
    slot: number,
    born: number,
    features: FeatureSampler,
    spectrum: SpectralSampler,
  ): void {
    const interval = 1 / ridgeRate(resolveParam(clip, "history", born, features));
    const { slice, bins } = this;
    const peaks = new Float32Array(SPECTRAL_BIN_COUNT);
    bins.fill(0);
    for (let i = 0; i < SLICES; i++) {
      spectrum(born + (i / SLICES - 0.4) * 1.8 * interval, slice);
      for (let bin = 0; bin < SPECTRAL_BIN_COUNT; bin++) {
        bins[bin] += slice[bin] / SLICES;
        peaks[bin] = Math.max(peaks[bin], slice[bin]);
      }
    }
    for (let bin = 0; bin < SPECTRAL_BIN_COUNT; bin++) bins[bin] = (bins[bin] + peaks[bin]) / 2;

    const contrast = resolveParam(clip, "contrast", born, features);
    for (let column = 0; column < COLUMNS; column++) {
      const x = (column / (COLUMNS - 1)) * 2 - 1;
      this.profiles[slot * COLUMNS + column] = ridgeElevation(bins, x, ridge, contrast, this.layout);
    }
  }

  render(
    renderer: THREE.WebGLRenderer,
    clip: VisualClip,
    timelineTime: number,
    _dt: number,
    features: FeatureSampler,
    spectrum: SpectralSampler,
  ): void {
    const clipTime = timelineTime - clip.start;
    const travelled = this.travelled(clip, timelineTime, features);
    const head = Math.floor(travelled);
    this.bakeRidges(clip, timelineTime, head, features, spectrum);

    const uniforms = this.material.uniforms;
    const aspect = uniforms.uAspect.value as number;
    // Narrow formats squeeze the range together; lower peaks keep it readable.
    const fit = Math.min(1, aspect / (16 / 9));
    const reactivity = resolveParam(clip, "reactivity", timelineTime, features);
    for (let row = 0; row < ROWS; row++) {
      // Level changes start at the viewer and run to the horizon as a wave.
      const time = timelineTime - (row / ROWS) * SWEEP_SECONDS;
      const gates = flowFamilyGates(features, time, reactivity);
      const energy = averageFeature(features, "rms", time, 0.5, 4);
      const pulse = averageFeature(features, "beat", time, 0.12, 4) * energy * reactivity;
      this.rowValues[row].set(
        resolveParam(clip, "height", time, features) * (0.55 + 0.45 * fit) * (1.05 + 0.25 * pulse),
        resolveParam(clip, "brightness", time, features) * (0.75 + 0.35 * gates.brightness + 0.7 * pulse),
      );
    }

    const height = (uniforms.uHalfHeight.value as number) * 2;
    const elevation = resolveParam(clip, "elevation", timelineTime, features);
    const bass = averageFeature(features, "bass", timelineTime, 0.6, 8);
    const energy = averageFeature(features, "rms", timelineTime, 2.4, 12);
    const eye = 0.5 + elevation * 2 + bass * 0.06 * reactivity;

    uniforms.uHeadSlot.value = ((head % ROWS) + ROWS) % ROWS;
    uniforms.uTravel.value = travelled - head;
    uniforms.uWidth.value =
      resolveParam(clip, "width", timelineTime, features) * (0.3 + 0.7 * fit) * (1 + 0.05 * energy);
    uniforms.uDepth.value = resolveParam(clip, "depth", timelineTime, features) * 1.9;
    uniforms.uEye.value = eye;
    uniforms.uHorizon.value = eye - 0.5 - 0.42 * Math.min(1, elevation * 1.8) + Math.sin(clipTime * 0.13 + this.swayPhase) * 0.02;
    uniforms.uSway.value = Math.sin(clipTime * 0.09 + this.swayPhase) * 0.16;
    uniforms.uLine.value = (resolveParam(clip, "line", timelineTime, features) * height) / 540 / 2;

    renderer.setRenderTarget(this.target);
    renderer.setClearColor(0x000000, 1);
    renderer.clear(true, false, false);
    renderer.render(this.scene, this.camera);
    renderer.setRenderTarget(null);
  }

  reset(renderer: THREE.WebGLRenderer): void {
    renderer.setRenderTarget(this.target);
    renderer.setClearColor(0x000000, 1);
    renderer.clear(true, false, false);
    renderer.setRenderTarget(null);
  }

  dispose(): void {
    this.geometry.dispose();
    this.material.dispose();
    this.profileTexture.dispose();
    this.target.dispose();
  }
}
