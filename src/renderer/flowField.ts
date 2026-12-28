import * as THREE from "three";
import type { FeatureSampler } from "@/model/evaluate";
import { evaluateParam } from "@/model/evaluate";
import type { VisualClip } from "@/model/types";
import { PhaseIntegrator } from "@/renderer/phase";
import { paramDescriptor } from "@/renderer/presets";
import { clamp01, configureDepthCamera, flowFamilyGates } from "@/renderer/renderDynamics";
import { createRng } from "@/renderer/rng";

/**
 * Flow Field draws long ribbons whose surface samples are ordered along smooth
 * streamlines. The centre lines are laid out on the CPU (`buildFlowPaths`), so
 * a composition can be fitted to any frame shape; the shaders add the cross
 * section, folds, bristles, and the audio pulses that travel along the form.
 */

/** Samples per centre line. */
export const FLOW_PATH_POINTS = 192;
/** Highest value of the `ribbons` parameter. */
export const FLOW_MAX_RIBBONS = 7;
/** Audio history that is visible along the form, newest at the head. */
export const FLOW_HISTORY_SIZE = 64;
export const FLOW_HISTORY_STEP = 1 / 40;

const CAMERA_FOV = 60;
/** `configureDepthCamera` distance at zero depth. */
const CAMERA_DISTANCE = 2.1;
const HALF_HEIGHT = CAMERA_DISTANCE * Math.tan((CAMERA_FOV * Math.PI) / 360);

const VERTEX_SHADER = /* glsl */ `
#define HISTORY_SIZE ${FLOW_HISTORY_SIZE}
#define PATH_POINTS ${FLOW_PATH_POINTS}

uniform sampler2D uPath;      // x: along, y: ribbon; xy position, zw unit normal
uniform vec2 uHistory[HISTORY_SIZE]; // x: bass, y: onset
uniform float uHistoryShift;
uniform vec2 uWindow;         // visible part of the path
uniform float uPhase;
uniform float uCurl;
uniform float uWidth;
uniform float uSwell;
uniform float uDepth;
uniform float uBristle;

attribute vec3 aStrand;       // x: along 0..1, y: across -1..1, z: ribbon index
attribute vec4 aSeed;         // per ribbon

varying vec2 vStrand;
varying float vFold;
varying vec2 vPaper;
varying vec2 vPulse;
varying vec4 vSeed;

const float TAU = 6.28318530718;

vec4 pathAt(float q, float ribbon) {
  float x = clamp(q, 0.0, 1.0) * float(PATH_POINTS - 1);
  int i = min(int(x), PATH_POINTS - 2);
  int row = int(ribbon + 0.5);
  return mix(texelFetch(uPath, ivec2(i, row), 0), texelFetch(uPath, ivec2(i + 1, row), 0), x - float(i));
}

vec2 historyAt(float u) {
  float x = clamp(u * float(HISTORY_SIZE - 3) + uHistoryShift, 0.0, float(HISTORY_SIZE - 2));
  int i = int(x);
  return mix(uHistory[i], uHistory[i + 1], x - float(i));
}

void main() {
  float u = aStrand.x;
  float v = aStrand.y;
  float q = mix(uWindow.x, uWindow.y, u);
  vec4 path = pathAt(q, aStrand.z);
  vec2 pulse = historyAt(u);

  // Smoke: a sheet that twists and folds. Where the cross section turns back
  // on itself its derivative crosses zero, and light piles up into an edge.
  float twist = 1.25 * sin(TAU * (0.62 * u + aSeed.x) - uPhase * 0.31);
  float foldA = (0.10 + 0.34 * uCurl) * (0.55 + 0.45 * sin(TAU * (0.8 * u + aSeed.y) - uPhase * 0.43));
  float foldB = (0.03 + 0.12 * uCurl) * sin(TAU * (1.3 * u + aSeed.z) + uPhase * 0.27);
  float argA = 3.4 * v + TAU * (0.9 * u + aSeed.w) - uPhase * 0.62;
  float argB = 7.3 * v - TAU * (1.4 * u + aSeed.x) + uPhase * 0.47;
  float smokeOffset = v * cos(twist) + foldA * sin(argA) + foldB * sin(argB);
  float smokeFold = cos(twist) + 3.4 * foldA * cos(argA) + 7.3 * foldB * cos(argB);
  float smokeWidth = (0.30 + 0.70 * pow(sin(3.14159265 * clamp(0.04 + 0.92 * u, 0.0, 1.0)), 0.8))
    * (0.8 + 0.3 * sin(TAU * (1.1 * u + aSeed.z) - uPhase * 0.38));

  // Brush: pressed down fast, pressure varies, then lifted to a tapering tip.
  // The flat of the brush keeps its angle, so width also follows the heading.
  float press = pow(smoothstep(-0.03, 0.24, u), 0.8) * (1.0 - 0.35 * smoothstep(0.55, 1.0, u));
  float facing = dot(path.zw, vec2(0.45, 0.893));
  float nib = 0.60 + 0.62 * sqrt(facing * facing + 0.04);
  float brushWidth = press * nib * (0.94 + 0.10 * sin(TAU * (0.9 * u + aSeed.y) - uPhase * 0.3));

  float width = uWidth * mix(smokeWidth, brushWidth, uBristle) * (1.0 + uSwell * pulse.x);
  // Bristles bunch up on the inside of a tight bend instead of crossing over.
  float brushOffset = v * width;
  if (uBristle > 0.0) {
    vec4 ahead = pathAt(q + 0.045, aStrand.z);
    vec4 behind = pathAt(q - 0.045, aStrand.z);
    vec2 tangent = vec2(path.w, -path.z);
    float bend = -dot(ahead.zw - behind.zw, tangent) / max(1e-4, distance(ahead.xy, behind.xy));
    float reach = max(0.0, brushOffset * bend);
    brushOffset /= pow(1.0 + pow(reach * 1.5, 4.0), 0.25);
  }
  float offset = mix(smokeOffset * width, brushOffset, uBristle);
  float lift = (v * sin(twist) + foldA * cos(argA)) * width * uDepth * (1.0 - uBristle);

  vec3 pos = vec3(path.xy + path.zw * offset, lift);
  gl_Position = projectionMatrix * modelViewMatrix * vec4(pos, 1.0);

  vStrand = vec2(u, v);
  vFold = smokeFold;
  vPaper = pos.xy;
  vPulse = pulse;
  vSeed = aSeed;
}
`;

const FRAGMENT_SHADER = /* glsl */ `
uniform float uIntensity;
uniform float uPhase;
uniform float uBristle;
uniform float uGlint;

varying vec2 vStrand;
varying float vFold;
varying vec2 vPaper;
varying vec2 vPulse;
varying vec4 vSeed;

// The lattice repeats, so hashing keeps full precision late in a long song.
float hash(vec2 p) {
  p = fract(mod(p, 251.0) * vec2(0.12334, 0.34545));
  p += dot(p, p + 34.345);
  return fract(p.x * p.y);
}

float noise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x),
    mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x),
    f.y);
}

// Streaks along the form; fades to its mean before it can alias.
float strands(float across, float along, float seed) {
  float detail = 1.0 - smoothstep(0.35, 1.0, fwidth(across));
  return mix(0.5, noise(vec2(across + seed * 97.0, along + seed * 31.0)), detail);
}

float smoke() {
  float u = vStrand.x;
  float v = vStrand.y;
  float soften = fwidth(vFold);
  float sheet = 1.0 / sqrt(vFold * vFold + 0.004 + soften * soften);
  float hem = 1.0 - smoothstep(0.55, 1.0, abs(v));
  float ends = smoothstep(0.0, 0.30, u) * (1.0 - smoothstep(0.66, 1.0, u));
  // Dissolve: the tails break into separate wisps instead of just dimming.
  float wisp = noise(vec2(u * 5.0 - uPhase * 0.9 + vSeed.x * 40.0, v * 2.2 + vSeed.y * 40.0));
  ends = smoothstep(0.0, 1.0, ends * (0.55 + 0.9 * wisp));
  float silk = strands(v * 26.0, u * 3.0 - uPhase * 0.8, vSeed.z) * 0.65
    + strands(v * 70.0, u * 5.0 - uPhase * 1.1, vSeed.w) * 0.35;
  float body = 0.085 * sheet * hem * ends * (0.35 + 1.3 * silk) * (0.45 + 1.1 * wisp);
  return body * (1.0 + uGlint * vPulse.y + 0.7 * vPulse.x);
}

// Height of the wet paint: grooves left by the bristles, running with the flow.
float grooves(float v, float u, float flow) {
  return strands(v * 4.0, u * 2.0 - flow, vSeed.x) * 0.30
    + strands(v * 13.0, u * 3.0 - flow * 1.2, vSeed.y) * 0.42
    + strands(v * 34.0, u * 4.5 - flow * 1.4, vSeed.z) * 0.28;
}

vec2 brush() {
  float u = vStrand.x;
  float v = vStrand.y;
  float flow = uPhase * 0.8;
  float height = grooves(v, u, flow);

  // The paint runs out toward the tail and in patches along the way. There it
  // only catches the raised bristle marks and the tooth of the paper.
  float patches = noise(vec2(u * 4.0 - flow * 0.7 + vSeed.w * 60.0, v * 1.3 + vSeed.x * 60.0));
  float tail = smoothstep(0.30, 1.0, u);
  float dry = 0.16 + 0.38 * tail + 0.52 * (patches - 0.40) + 0.07 * v * v;
  float tooth = noise(vPaper * 48.0) * 0.6 + noise(vPaper * 115.0) * 0.4;
  float load = height + (tooth - 0.5) * (0.10 + 0.30 * tail);
  float paint = smoothstep(dry - 0.05, dry + 0.05, load);

  // Every bristle touches down and leaves the surface at its own point.
  float leave = 0.62 + 0.42 * strands(v * 9.0, 3.0, vSeed.w) * strands(v * 26.0, 5.0, vSeed.y) * 2.0;
  paint *= 1.0 - smoothstep(leave - 0.03, leave + 0.05, u);
  paint *= smoothstep(0.0, 0.03, u - 0.07 * strands(v * 7.0, 9.0, vSeed.z));
  // Ragged rims.
  float rim = 0.72 + 0.27 * noise(vec2(u * 16.0 - flow * 3.0, sign(v) * 5.0 + vSeed.x * 50.0));
  paint *= 1.0 - smoothstep(rim - 0.04, rim + 0.02, abs(v));

  // Light rakes across the grooves, like thick paint under a lamp.
  float relief = height - grooves(v + 0.045, u, flow);
  float shade = 0.20 + 0.34 * smoothstep(0.35, 0.75, height) + 2.2 * relief;
  shade = clamp(shade, 0.035, 1.0) * (1.0 + 0.4 * uGlint * vPulse.y + 0.15 * vPulse.x);
  return vec2(shade * paint, paint);
}

void main() {
  float light = uBristle < 1.0 ? smoke() : 0.0;
  vec2 stroke = uBristle > 0.0 ? brush() : vec2(0.0);
  float value = mix(light, stroke.x, uBristle) * uIntensity;
  // Smoke adds light; paint covers what lies below it.
  gl_FragColor = vec4(vec3(value), stroke.y * uBristle);
}
`;

function resolveParam(
  clip: VisualClip,
  key: string,
  timelineTime: number,
  features: FeatureSampler,
): number {
  const desc = paramDescriptor(clip.presetId, key);
  if (!desc) return 0;
  return evaluateParam(
    clip,
    key,
    timelineTime,
    { min: desc.min, max: desc.max },
    desc.defaultValue,
    features,
  );
}

const SHAPE_WINDOW = 1.2;
const SHAPE_SAMPLES = 12;

/**
 * Parameters that shape the whole composition are averaged over the last
 * second: a beat may travel through the form, but must not redraw it.
 */
function resolveShapeParam(
  clip: VisualClip,
  key: string,
  timelineTime: number,
  features: FeatureSampler,
): number {
  let sum = 0;
  let weights = 0;
  for (let i = 0; i < SHAPE_SAMPLES; i++) {
    const weight = Math.sin((Math.PI * (i + 0.5)) / SHAPE_SAMPLES);
    sum += weight * resolveParam(clip, key, timelineTime - (i / SHAPE_SAMPLES) * SHAPE_WINDOW, features);
    weights += weight;
  }
  return sum / weights;
}

const HISTORY_KERNEL = [0.1, 0.24, 0.32, 0.24, 0.1];

/**
 * Fills `target` with (bass, onset) pairs going back in time. Samples sit on a
 * fixed time grid and the returned shift moves between them, so a pulse keeps
 * its shape while it travels along the form.
 */
export function sampleFlowHistory(
  features: FeatureSampler,
  timelineTime: number,
  target: Float32Array,
): number {
  const position = timelineTime / FLOW_HISTORY_STEP;
  const newest = Math.floor(position) + 1;
  for (let i = 0; i < FLOW_HISTORY_SIZE; i++) {
    let bass = 0;
    let onset = 0;
    for (let k = 0; k < HISTORY_KERNEL.length; k++) {
      const time = (newest - i + k - 2) * FLOW_HISTORY_STEP;
      bass += HISTORY_KERNEL[k] * features("bass", time);
      onset += HISTORY_KERNEL[k] * features("onset", time);
    }
    target[i * 2] = bass;
    target[i * 2 + 1] = onset;
  }
  return newest - position;
}

export interface FlowPathInput {
  seed: number;
  ribbons: number;
  /** 0 = smoke ribbon, 1 = brush stroke. */
  bristle: number;
  curl: number;
  spread: number;
  /** Half width of the widest ribbon, world units. */
  halfWidth: number;
  phase: number;
  aspect: number;
}

function smoothstep(from: number, to: number, x: number): number {
  const t = clamp01((x - from) / (to - from));
  return t * t * (3 - 2 * t);
}

/** Heading of a brush gesture at `q`; the seed picks and bends the gesture. */
function brushHeading(kind: number, q: number, bend: number, curl: number): number {
  const amount = (0.72 + 0.66 * curl) * bend;
  switch (kind) {
    case 0: // sweeping S
      return 1.25 * amount * Math.cos(Math.PI * 2 * q);
    case 1: // crescent that tightens
      return 4.3 * amount * (q ** 1.35 - 0.5);
    case 2: // one cursive loop
      return Math.PI * 2 * smoothstep(0.2, 0.78, q) + 0.7 * amount * (q - 0.5);
    default: // switchback slash
      return 2.4 * amount * (smoothstep(0.14, 0.46, q) - smoothstep(0.5, 0.84, q));
  }
}

/**
 * Lays out every centre line for one frame: an RGBA row of FLOW_PATH_POINTS
 * samples per ribbon holding position (xy) and unit normal (zw).
 *
 * Pure function of its input. The gesture is a heading integrated along its
 * length, which keeps curvature smooth, then it is turned toward the frame's
 * long axis and scaled to fill the frame whatever the aspect ratio is.
 */
export function buildFlowPaths(input: FlowPathInput): Float32Array {
  const { ribbons, bristle, curl, phase, aspect } = input;
  const n = FLOW_PATH_POINTS;
  const rng = createRng(input.seed);
  const kind = Math.floor(rng() * 4);
  const bend = 0.8 + rng() * 0.4;
  const mirror = rng() < 0.5 ? -1 : 1;
  const reverse = rng() < 0.5;
  const tilt = (rng() - 0.5) * 0.3;
  const waveA = { amount: 0.75 + rng() * 0.5, cycles: 0.75 + rng() * 0.65, offset: rng() * Math.PI * 2 };
  const waveB = { amount: 0.3 + rng() * 0.45, cycles: 1.6 + rng() * 0.8, offset: rng() * Math.PI * 2 };

  // 1. Integrate the heading into the master gesture.
  const xs = new Float64Array(n);
  const ys = new Float64Array(n);
  for (let i = 1; i < n; i++) {
    const q = (i - 0.5) / (n - 1);
    const drift = (0.55 + 0.75 * curl) * (
      waveA.amount * Math.sin(Math.PI * 2 * waveA.cycles * q + waveA.offset) +
      waveB.amount * Math.sin(Math.PI * 2 * waveB.cycles * q + waveB.offset)
    );
    const heading = drift * (1 - bristle) + brushHeading(kind, q, bend, curl) * bristle;
    xs[i] = xs[i - 1] + Math.cos(heading) / (n - 1);
    ys[i] = ys[i - 1] + Math.sin(heading) / (n - 1);
  }

  // 2. Turn its principal axis to a diagonal that follows the frame shape.
  let mx = 0;
  let my = 0;
  for (let i = 0; i < n; i++) {
    mx += xs[i] / n;
    my += ys[i] / n;
  }
  let cxx = 0;
  let cyy = 0;
  let cxy = 0;
  for (let i = 0; i < n; i++) {
    cxx += (xs[i] - mx) ** 2;
    cyy += (ys[i] - my) ** 2;
    cxy += (xs[i] - mx) * (ys[i] - my);
  }
  const principal = 0.5 * Math.atan2(2 * cxy, cxx - cyy);
  const halfX = HALF_HEIGHT * aspect;
  const halfY = HALF_HEIGHT;
  const quarter = Math.PI / 4;
  const diagonal = quarter + Math.min(quarter, Math.max(-quarter, (Math.atan2(halfY, halfX) - quarter) * 1.7));
  const turn = diagonal + tilt - principal;
  const cos = Math.cos(turn);
  const sin = Math.sin(turn);
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let bodyX = 0;
  let bodyY = 0;
  let body = 0;
  for (let i = 0; i < n; i++) {
    const x = (xs[i] * cos - ys[i] * sin) * mirror * (reverse ? -1 : 1);
    const y = (xs[i] * sin + ys[i] * cos) * (reverse ? -1 : 1);
    xs[i] = x;
    ys[i] = y;
    // Smoke dissolves toward its ends, so only its body has to be framed.
    const q = i / (n - 1);
    if (Math.abs(q - 0.5) > 0.38 + 0.12 * bristle) continue;
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    minY = Math.min(minY, y);
    maxY = Math.max(maxY, y);
    const weight = Math.sin(Math.PI * q) ** 2;
    bodyX += x * weight;
    bodyY += y * weight;
    body += weight;
  }

  const reference = Math.sqrt(halfX * halfY);

  // 3. Fit to the frame, stretching a little toward the axis with room left.
  const fill = 0.28 + 0.66 * input.spread;
  const margin = input.halfWidth * (0.5 + 0.8 * bristle); // leaves room for the bass swell
  const lanes = Math.ceil((ribbons - 1) / 2) * (0.2 * reference * (1 - bristle) + 1.45 * input.halfWidth * bristle);
  const roomX = Math.max(0.2, halfX * fill - margin - lanes) * 2;
  const roomY = Math.max(0.2, halfY * fill - margin - lanes) * 2;
  const fitX = roomX / Math.max(1e-3, maxX - minX);
  const fitY = roomY / Math.max(1e-3, maxY - minY);
  const fit = Math.min(fitX, fitY);
  // Round gestures turn into ovals when stretched, and any stroke gets tight
  // corners, so strokes only stretch as far as an elongated frame needs it.
  const elongation = kind === 1 || kind === 2 ? 0 : Math.min(1, Math.abs(Math.log2(aspect)) * 1.2);
  const stretch = 1.8 - 0.5 * bristle * (1 - elongation);
  const scaleX = Math.min(fitX, fit * stretch);
  const scaleY = Math.min(fitY, fit * stretch);
  // Dissolving smoke is balanced by its light, a solid stroke by its outline.
  const byLight = 0.4 * (1 - bristle);
  const centreX = (1 - byLight) * ((minX + maxX) / 2) + byLight * (bodyX / body);
  const centreY = (1 - byLight) * ((minY + maxY) / 2) + byLight * (bodyY / body);
  const baseX = new Float64Array(n);
  const baseY = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    baseX[i] = (xs[i] - centreX) * scaleX;
    baseY[i] = (ys[i] - centreY) * scaleY;
  }

  // 4. Offset each ribbon from the master and let slow waves run along it.
  const out = new Float32Array(n * ribbons * 4);
  for (let r = 0; r < ribbons; r++) {
    const ribbonRng = createRng(input.seed + 7919 * (r + 1));
    const a = ribbonRng() * Math.PI * 2;
    const b = ribbonRng() * Math.PI * 2;
    const c = ribbonRng() * Math.PI * 2;
    const lane = r === 0 ? 0 : (r % 2 === 0 ? 1 : -1) * Math.ceil(r / 2);
    const sway = 0.045 * (1 - 0.72 * bristle) * (0.6 + 0.8 * curl) * reference;
    const px = new Float64Array(n);
    const py = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const q = i / (n - 1);
      const before = Math.max(0, i - 1);
      const after = Math.min(n - 1, i + 1);
      const tx = baseX[after] - baseX[before];
      const ty = baseY[after] - baseY[before];
      const length = Math.hypot(tx, ty) || 1;
      // Smoke lanes braid through the master; brush lanes stay parallel.
      const braid = 0.17 * lane * (0.35 + Math.cos(Math.PI * 2 * (0.62 * q) + a - phase * 0.11))
        + 0.07 * (r === 0 ? 0 : Math.sin(Math.PI * 2 * 1.3 * q + b));
      const parallel = (lane * input.halfWidth * 1.45) / reference;
      const wave = sway * (
        Math.sin(Math.PI * 2 * 1.1 * q + c - phase * 0.55) +
        0.45 * Math.sin(Math.PI * 2 * 2.3 * q + b - phase * 0.85)
      );
      const shift = (braid * (1 - bristle) + parallel * bristle) * reference + wave;
      px[i] = baseX[i] - (ty / length) * shift;
      py[i] = baseY[i] + (tx / length) * shift;
    }
    for (let i = 0; i < n; i++) {
      const before = Math.max(0, i - 1);
      const after = Math.min(n - 1, i + 1);
      const tx = px[after] - px[before];
      const ty = py[after] - py[before];
      const length = Math.hypot(tx, ty) || 1;
      const at = (r * n + i) * 4;
      out[at] = px[i];
      out[at + 1] = py[i];
      out[at + 2] = -ty / length;
      out[at + 3] = tx / length;
    }
  }
  return out;
}

export class FlowFieldInstance {
  private readonly phase = new PhaseIntegrator();
  private readonly scene = new THREE.Scene();
  private readonly camera: THREE.PerspectiveCamera;
  private readonly material: THREE.ShaderMaterial;
  private readonly history = new Float32Array(FLOW_HISTORY_SIZE * 2);
  private readonly pathData = new Float32Array(FLOW_PATH_POINTS * FLOW_MAX_RIBBONS * 4);
  private readonly pathTexture: THREE.DataTexture;
  private mesh: THREE.Mesh | null = null;
  private currentCount = 0;
  private currentRibbons = 0;
  private readonly seed: number;

  private targetA: THREE.WebGLRenderTarget;
  private targetB: THREE.WebGLRenderTarget;
  private readonly decayMaterial: THREE.ShaderMaterial;
  private readonly decayQuad: THREE.Mesh;
  /** False until a frame exists to average with, so stills start at full light. */
  private hasTrail = false;

  constructor(seed: number, width: number, height: number) {
    this.seed = seed;
    this.camera = new THREE.PerspectiveCamera(CAMERA_FOV, width / height, 0.01, 50);

    this.pathTexture = new THREE.DataTexture(
      this.pathData,
      FLOW_PATH_POINTS,
      FLOW_MAX_RIBBONS,
      THREE.RGBAFormat,
      THREE.FloatType,
    );
    this.pathTexture.minFilter = THREE.NearestFilter;
    this.pathTexture.magFilter = THREE.NearestFilter;

    this.material = new THREE.ShaderMaterial({
      vertexShader: VERTEX_SHADER,
      fragmentShader: FRAGMENT_SHADER,
      uniforms: {
        uPath: { value: this.pathTexture },
        uHistory: { value: this.history },
        uHistoryShift: { value: 0 },
        uWindow: { value: new THREE.Vector2(0, 1) },
        uPhase: { value: 0 },
        uCurl: { value: 0.5 },
        uWidth: { value: 0.2 },
        uSwell: { value: 0 },
        uDepth: { value: 0.45 },
        uBristle: { value: 0 },
        uIntensity: { value: 1 },
        uGlint: { value: 0 },
      },
      side: THREE.DoubleSide,
      transparent: true,
      depthWrite: false,
      depthTest: false,
      // Premultiplied: alpha 0 adds light, alpha 1 covers. Target alpha stays 1.
      blending: THREE.CustomBlending,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
      blendSrcAlpha: THREE.ZeroFactor,
      blendDstAlpha: THREE.OneFactor,
    });

    const targetOptions: THREE.RenderTargetOptions = {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      format: THREE.RGBAFormat,
      type: THREE.HalfFloatType,
      depthBuffer: false,
      samples: 2,
    };
    this.targetA = new THREE.WebGLRenderTarget(width, height, targetOptions);
    this.targetB = new THREE.WebGLRenderTarget(width, height, targetOptions);

    // Trails average frames like a long exposure. Unlike a sum, brightness does
    // not depend on trail length, frame rate, or how long the clip has played.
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
          gl_FragColor = vec4(prev.rgb, uDecay);
        }
      `,
      uniforms: {
        uPrev: { value: null },
        uDecay: { value: 0 },
      },
      transparent: true,
      depthWrite: false,
      depthTest: false,
      blending: THREE.NormalBlending,
    });
    this.decayQuad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.decayMaterial);
    this.decayQuad.frustumCulled = false;
    this.decayQuad.renderOrder = 1;
    this.scene.add(this.decayQuad);
  }

  setSize(width: number, height: number): void {
    this.targetA.setSize(width, height);
    this.targetB.setSize(width, height);
    this.hasTrail = false;
  }

  get texture(): THREE.Texture {
    return this.targetB.texture;
  }

  /** `count` surface samples, ordered along the streamlines of each ribbon. */
  private rebuildGeometry(count: number, ribbons: number): void {
    if (this.mesh) {
      this.scene.remove(this.mesh);
      this.mesh.geometry.dispose();
    }
    const perRibbon = count / ribbons;
    const across = Math.max(48, Math.min(160, Math.round(Math.sqrt(perRibbon * 0.75))));
    const along = Math.max(96, Math.min(900, Math.round(perRibbon / across)));
    const vertices = across * along * ribbons;
    const strands = new Float32Array(vertices * 3);
    const seeds = new Float32Array(vertices * 4);
    const indices = new Uint32Array((across - 1) * (along - 1) * ribbons * 6);
    const rng = createRng(this.seed ^ 0x5f10);
    let vertex = 0;
    let index = 0;
    for (let r = 0; r < ribbons; r++) {
      const seed = [rng(), rng(), rng(), rng()];
      // Rows ascend along the ribbon, so a brush paints over its own start.
      for (let i = 0; i < along; i++) {
        for (let j = 0; j < across; j++) {
          strands[vertex * 3] = i / (along - 1);
          strands[vertex * 3 + 1] = (j / (across - 1)) * 2 - 1;
          strands[vertex * 3 + 2] = r;
          seeds.set(seed, vertex * 4);
          if (i < along - 1 && j < across - 1) {
            indices.set(
              [vertex, vertex + 1, vertex + across, vertex + 1, vertex + across + 1, vertex + across],
              index,
            );
            index += 6;
          }
          vertex++;
        }
      }
    }
    const geometry = new THREE.BufferGeometry();
    // three.js sizes the draw from `position`; the shader reads `aStrand`.
    geometry.setAttribute("position", new THREE.BufferAttribute(strands, 3));
    geometry.setAttribute("aStrand", new THREE.BufferAttribute(strands, 3));
    geometry.setAttribute("aSeed", new THREE.BufferAttribute(seeds, 4));
    geometry.setIndex(new THREE.BufferAttribute(indices, 1));
    this.mesh = new THREE.Mesh(geometry, this.material);
    this.mesh.frustumCulled = false;
    this.scene.add(this.mesh);
    this.currentCount = count;
    this.currentRibbons = ribbons;
  }

  render(
    renderer: THREE.WebGLRenderer,
    clip: VisualClip,
    timelineTime: number,
    dt: number,
    features: FeatureSampler,
  ): void {
    const count = Math.round(resolveParam(clip, "count", timelineTime, features));
    const ribbons = Math.round(resolveParam(clip, "ribbons", timelineTime, features));
    if (count !== this.currentCount || ribbons !== this.currentRibbons) {
      this.rebuildGeometry(count, ribbons);
    }

    const clipTime = timelineTime - clip.start;
    const aspect = this.targetA.width / this.targetA.height;
    const reactivity = resolveParam(clip, "reactivity", timelineTime, features);
    const gates = flowFamilyGates(features, timelineTime, reactivity);
    configureDepthCamera(this.camera, aspect, clipTime, 0, 0.05);

    const phase = this.phase.at(clip, timelineTime, features, ["speed", "reactivity"], (t) => {
      const motion = flowFamilyGates(features, t, resolveParam(clip, "reactivity", t, features)).motion;
      return resolveParam(clip, "speed", t, features) * (0.75 + motion * 0.55);
    });
    const bristle = resolveParam(clip, "bristle", timelineTime, features);
    const curl = resolveShapeParam(clip, "curl", timelineTime, features);
    const steadyLength = resolveShapeParam(clip, "length", timelineTime, features);
    const length =
      steadyLength + 0.45 * (resolveParam(clip, "length", timelineTime, features) - steadyLength);
    const size = resolveShapeParam(clip, "size", timelineTime, features);
    // The same share of the frame area in every aspect ratio.
    const halfWidth = 0.115 * HALF_HEIGHT * Math.sqrt(aspect) * size ** 0.8 * (1 - 0.45 * bristle);

    this.pathData.set(
      buildFlowPaths({
        seed: this.seed,
        ribbons,
        bristle,
        curl,
        spread: resolveShapeParam(clip, "spread", timelineTime, features),
        halfWidth,
        phase,
        aspect,
      }),
    );
    this.pathTexture.needsUpdate = true;

    // The form stays centred at its steady length; beats only push the tail.
    const start = 0.25 * (1 - steadyLength);
    const uniforms = this.material.uniforms;
    (uniforms.uWindow.value as THREE.Vector2).set(start, Math.min(1, start + 0.5 + 0.5 * length));
    uniforms.uHistoryShift.value = sampleFlowHistory(features, timelineTime, this.history);
    uniforms.uPhase.value = phase;
    uniforms.uCurl.value = curl;
    uniforms.uWidth.value = halfWidth;
    uniforms.uSwell.value = reactivity * 0.7;
    uniforms.uGlint.value = reactivity * 2.8;
    uniforms.uDepth.value = gates.depth;
    uniforms.uBristle.value = bristle;
    uniforms.uIntensity.value =
      resolveParam(clip, "brightness", timelineTime, features) * (0.9 + 0.4 * gates.brightness);

    const trail = resolveParam(clip, "trail", timelineTime, features);
    this.decayMaterial.uniforms.uPrev.value = this.targetB.texture;
    this.decayMaterial.uniforms.uDecay.value =
      trail <= 0 || !this.hasTrail ? 0 : Math.exp(Math.log(trail) * dt * 30);
    this.hasTrail = true;

    renderer.setRenderTarget(this.targetA);
    renderer.setClearColor(0x000000, 1);
    renderer.render(this.scene, this.camera);
    renderer.setRenderTarget(null);

    const tmp = this.targetA;
    this.targetA = this.targetB;
    this.targetB = tmp;
  }

  reset(renderer: THREE.WebGLRenderer): void {
    this.hasTrail = false;
    for (const target of [this.targetA, this.targetB]) {
      renderer.setRenderTarget(target);
      renderer.setClearColor(0x000000, 1);
      renderer.clear(true, false, false);
    }
    renderer.setRenderTarget(null);
  }

  dispose(): void {
    this.mesh?.geometry.dispose();
    this.decayQuad.geometry.dispose();
    this.pathTexture.dispose();
    this.material.dispose();
    this.decayMaterial.dispose();
    this.targetA.dispose();
    this.targetB.dispose();
  }
}
