import * as THREE from "three";
import type { SpectralSampler } from "@/audio/features";
import type { FeatureSampler } from "@/model/evaluate";
import { evaluateParam } from "@/model/evaluate";
import type { ModulationSource, VisualClip } from "@/model/types";
import { PhaseIntegrator } from "@/renderer/phase";
import { paramDescriptor } from "@/renderer/presets";
import { clamp01, radialFamilyGates } from "@/renderer/renderDynamics";
import { createRng } from "@/renderer/rng";

// --- Shared by the radial and spectral-body presets -------------------------

export function resolveParam(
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

/** One audio hit, recovered from a decaying pulse feature. */
export interface Pulse {
  time: number;
  strength: number;
}

const PULSE_STEP = 1 / 60;
/** How far a peak must stand above the dip before it to count as a hit. */
const PULSE_RISE = 0.18;
/** Longer than any pulse's attack, so a search never starts halfway up one. */
const PULSE_LEAD = 0.1;
const PEAK_SEARCH_STEPS = 16;
const IDLE_PERIOD = 0.5;
const IDLE_AFTER = 1;

/** Time of the maximum in [low, high], which must hold a single peak. */
function peakTime(
  features: FeatureSampler,
  source: ModulationSource,
  low: number,
  high: number,
): number {
  for (let i = 0; i < PEAK_SEARCH_STEPS; i++) {
    const third = (high - low) / 3;
    if (features(source, low + third) < features(source, high - third)) low += third;
    else high -= third;
  }
  return (low + high) / 2;
}

/**
 * Finds the hits of a pulse feature ("beat", "onset") in (from, to]. Pulses
 * peak exactly on their event, so each hit is a local maximum, searched on a
 * fixed absolute time grid. Because its time is recovered from the audio, a
 * wave's age is `t - hit.time`: travelling waves need no state between frames
 * (ADR 0008). A hit less than `minGap` after another is dropped.
 */
export function findPulses(
  features: FeatureSampler,
  source: ModulationSource,
  from: number,
  to: number,
  minGap: number,
): Pulse[] {
  const pulses: Pulse[] = [];
  const first = Math.floor((from - minGap - PULSE_LEAD) / PULSE_STEP);
  const last = Math.ceil(to / PULSE_STEP) + 1;
  let previousPeak = -Infinity;
  let before = features(source, first * PULSE_STEP);
  let current = features(source, (first + 1) * PULSE_STEP);
  let dip = before;
  for (let k = first + 1; k < last; k++) {
    const after = features(source, (k + 1) * PULSE_STEP);
    dip = Math.min(dip, current);
    if (current >= before && current > after && current - dip > PULSE_RISE) {
      const time = peakTime(features, source, (k - 1) * PULSE_STEP, (k + 1) * PULSE_STEP);
      if (time - previousPeak >= minGap && time > from && time <= to) {
        pulses.push({ time, strength: clamp01(features(source, time)) });
      }
      previousPeak = time;
      dip = current;
    }
    before = current;
    current = after;
  }
  return pulses;
}

/**
 * Like `findPulses`, but keeps a slow idle pulse going where the song has no
 * hits (no beat grid, silence, the constant features of Look thumbnails). An
 * idle pulse depends only on the hits before it, so waves never pop.
 */
export function emissionPulses(
  features: FeatureSampler,
  source: ModulationSource,
  from: number,
  to: number,
  minGap: number,
): Pulse[] {
  const real = findPulses(features, source, from - IDLE_AFTER, to, minGap);
  const pulses = real.filter((pulse) => pulse.time > from);
  for (let k = Math.floor(from / IDLE_PERIOD) + 1; k * IDLE_PERIOD <= to; k++) {
    const time = k * IDLE_PERIOD;
    if (real.some((pulse) => pulse.time <= time && pulse.time > time - IDLE_AFTER)) continue;
    pulses.push({ time, strength: 0.45 + 0.55 * clamp01(features(source, time)) });
  }
  return pulses.sort((a, b) => a.time - b.time);
}

/** Loudness around `time` without beat-rate flicker, 0..1. */
export function smoothLoudness(features: FeatureSampler, time: number): number {
  let sum = 0;
  for (let i = 0; i < 6; i++) sum += features("rms", time - i * 0.06);
  return clamp01(sum / 6);
}

/** Per-frame trail keep factor, normalized so it does not depend on frame rate. */
export function trailDecay(trail: number, dt: number): number {
  return trail <= 0 ? 0 : Math.exp(Math.log(trail) * dt * 30);
}

/**
 * Writes `scale * [x, y]` units to clip space. One unit is half the short side
 * of the frame, so compositions keep their proportions in every aspect ratio.
 */
export function fitScale(width: number, height: number, target: THREE.Vector2): THREE.Vector2 {
  const short = Math.min(width, height);
  return target.set(short / width, short / height);
}

const FULLSCREEN_VERTEX = /* glsl */ `
uniform vec2 uFit;
varying vec2 vPos;
void main() {
  vPos = position.xy / uFit;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

const DECAY_FRAGMENT = /* glsl */ `
uniform sampler2D uPrev;
uniform float uDecay;
uniform vec2 uFit;
varying vec2 vPos;
void main() {
  gl_FragColor = vec4(texture2D(uPrev, vPos * uFit * 0.5 + 0.5).rgb * uDecay, 1.0);
}
`;

/** Round soft sprite shared by all dust layers; brightness comes in `vAlpha`. */
export const DUST_FRAGMENT = /* glsl */ `
varying float vAlpha;
void main() {
  float d = length(gl_PointCoord - 0.5) * 2.0;
  gl_FragColor = vec4(vec3(vAlpha * smoothstep(1.0, 0.1, d)), 1.0);
}
`;

type Uniforms = Record<string, THREE.IUniform>;

/**
 * Two ways to draw onto the trail buffer, both leaving its alpha at 1.
 * "max" suits solid shapes: overlaps and trails can never exceed the shape's
 * own brightness, so centers do not blow out. "add" suits sparse dust.
 */
export function layerMaterial(
  mode: "max" | "add",
  uniforms: Uniforms,
  vertexShader: string,
  fragmentShader: string,
): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    vertexShader,
    fragmentShader,
    uniforms,
    transparent: true,
    depthWrite: false,
    depthTest: false,
    side: THREE.DoubleSide,
    blending: THREE.CustomBlending,
    blendEquation: mode === "max" ? THREE.MaxEquation : THREE.AddEquation,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneFactor,
    blendEquationAlpha: THREE.AddEquation,
    blendSrcAlpha: THREE.ZeroFactor,
    blendDstAlpha: THREE.OneFactor,
  });
}

export function fullscreenLayer(uniforms: Uniforms, fragmentShader: string): THREE.Mesh {
  const material = layerMaterial("max", uniforms, FULLSCREEN_VERTEX, fragmentShader);
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), material);
  mesh.frustumCulled = false;
  return mesh;
}

export function seededDust(count: number, seed: number): THREE.BufferGeometry {
  const rng = createRng(seed);
  const seeds = new Float32Array(count * 4);
  for (let i = 0; i < seeds.length; i++) seeds[i] = rng();
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array(count * 3), 3));
  geometry.setAttribute("aSeed", new THREE.BufferAttribute(seeds, 4));
  return geometry;
}

/** Ping-pong feedback buffer: fades the previous frame, then draws a scene. */
export class TrailBuffer {
  /** Clip-space scale of one composition unit; share it with layer uniforms. */
  readonly fit = new THREE.Vector2(1, 1);
  private front: THREE.WebGLRenderTarget;
  private back: THREE.WebGLRenderTarget;
  private readonly camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private readonly decayScene = new THREE.Scene();
  private readonly decayQuad: THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>;

  constructor(width: number, height: number) {
    const options: THREE.RenderTargetOptions = {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      format: THREE.RGBAFormat,
      type: THREE.HalfFloatType,
      depthBuffer: false,
    };
    this.front = new THREE.WebGLRenderTarget(width, height, options);
    this.back = new THREE.WebGLRenderTarget(width, height, options);
    this.decayQuad = new THREE.Mesh(
      new THREE.PlaneGeometry(2, 2),
      new THREE.ShaderMaterial({
        vertexShader: FULLSCREEN_VERTEX,
        fragmentShader: DECAY_FRAGMENT,
        uniforms: { uPrev: { value: null }, uDecay: { value: 0 }, uFit: { value: this.fit } },
        depthWrite: false,
        depthTest: false,
      }),
    );
    this.decayScene.add(this.decayQuad);
    fitScale(width, height, this.fit);
  }

  get texture(): THREE.Texture {
    return this.front.texture;
  }

  /** Short side in pixels: the reference for anything sized in pixels. */
  get shortSide(): number {
    return Math.min(this.front.width, this.front.height);
  }

  setSize(width: number, height: number): void {
    this.front.setSize(width, height);
    this.back.setSize(width, height);
    fitScale(width, height, this.fit);
  }

  render(renderer: THREE.WebGLRenderer, scene: THREE.Scene, decay: number): void {
    this.decayQuad.material.uniforms.uPrev.value = this.front.texture;
    this.decayQuad.material.uniforms.uDecay.value = decay;
    renderer.setRenderTarget(this.back);
    renderer.render(this.decayScene, this.camera);

    const previousAutoClear = renderer.autoClear;
    renderer.autoClear = false;
    renderer.render(scene, this.camera);
    renderer.autoClear = previousAutoClear;
    renderer.setRenderTarget(null);

    const drawn = this.back;
    this.back = this.front;
    this.front = drawn;
  }

  reset(renderer: THREE.WebGLRenderer): void {
    for (const target of [this.front, this.back]) {
      renderer.setRenderTarget(target);
      renderer.setClearColor(0x000000, 1);
      renderer.clear(true, false, false);
    }
    renderer.setRenderTarget(null);
  }

  dispose(): void {
    this.decayQuad.geometry.dispose();
    this.decayQuad.material.dispose();
    this.front.dispose();
    this.back.dispose();
  }
}

// --- Radial Burst -----------------------------------------------------------

/** The `form` param: which radial instrument the preset plays. */
export type RadialForm = "rays" | "rings" | "tunnel" | "shards";
const FORMS: readonly RadialForm[] = ["rays", "rings", "tunnel", "shards"];

export function radialForm(value: number): RadialForm {
  return FORMS[Math.min(FORMS.length - 1, Math.max(0, Math.round(value)))];
}

const MAX_PULSES = 12;

interface PulseTiming {
  source: ModulationSource;
  /** Minimum spacing of hits; also the duration of one uniform slot. */
  slot: number;
}

function pulseTiming(form: RadialForm): PulseTiming {
  switch (form) {
    case "rays":
      return { source: "onset", slot: 0.13 };
    case "rings":
      return { source: "beat", slot: 0.25 };
    case "tunnel":
      return { source: "beat", slot: 0.2 };
    case "shards":
      return { source: "onset", slot: 0.2 };
    default: {
      const exhaustive: never = form;
      throw new Error(`Unhandled radial form: ${String(exhaustive)}`);
    }
  }
}

/**
 * Uniform slot of a hit. It depends only on the hit itself, so dust that
 * belongs to a wave stays with it when newer hits arrive.
 */
export function pulseSlot(time: number, slot: number): number {
  const index = Math.floor(time / slot) % MAX_PULSES;
  return index < 0 ? index + MAX_PULSES : index;
}

const COMMON_GLSL = /* glsl */ `
#define TAU 6.28318530718
#define PULSES ${MAX_PULSES}
#define FLIGHT 2.7            // tunnel units flown per unit of travel
uniform float uTime;
uniform vec2 uFit;
uniform float uPixel;       // one pixel, in composition units
uniform float uAngle;
uniform float uTravel;
uniform float uRays;
uniform float uRadius;
uniform float uSpread;
uniform float uWobble;
uniform float uBurst;
uniform float uLight;
uniform float uSeed;
uniform float uLoud;
uniform vec4 uPulse[PULSES]; // travelled distance, strength, life 1..0, age

float hash11(float p) {
  p = fract(p * 0.1031);
  p *= p + 33.33;
  return fract(p * (p + p));
}
float hash21(vec2 p) {
  vec3 q = fract(vec3(p.xyx) * 0.1031);
  q += dot(q, q.yzx + 33.33);
  return fract((q.x + q.y) * q.z);
}
`;

/** Where a shockwave's front sits; shared by the rings and their dust. */
const RING_GLSL = /* glsl */ `
float ringFront(float travelled, float angle, float own) {
  float ripple = sin(angle * 3.0 + own * 2.0) * 0.5 + sin(angle * 5.0 - own) * 0.4
    + 0.5 * sin(angle * floor(uRays * 0.5) + own * 3.0);
  return travelled * uRadius * 1.6 * (1.0 + ripple * uWobble * 0.018);
}
// A slight lean makes the waves spread over a plane instead of a target.
vec2 ringAxis() {
  float turnTo = hash11(uSeed + 3.0) * TAU + uTime * 0.05;
  return vec2(cos(turnTo), sin(turnTo));
}
float ringLean() { return 0.02 + 0.2 * hash11(uSeed); }
`;

const RAY_VERTEX = /* glsl */ `
${COMMON_GLSL}
attribute vec4 aRay; // turn, length, width, random
varying float vAcross;
varying float vLight;
void main() {
  float along = position.x;
  float angle = aRay.x * TAU + uAngle + sin(uTime * 0.6 + aRay.w * TAU) * uWobble * 0.08;
  float reach = uRadius * aRay.y * (1.0 + uLoud * 0.35);
  float radius = mix(0.05, reach, along);
  float energy = 0.0;
  for (int i = 0; i < PULSES; i++) {
    vec4 pulse = uPulse[i];
    float behind = pulse.x * (0.75 + aRay.w * 0.5) - radius;
    // Sharp at the front, fading behind: a bolt running out along the ray.
    float bolt = smoothstep(-0.02, 0.13, behind) * exp(-max(behind - 0.08, 0.0) * 4.5);
    energy = max(energy, bolt * pulse.y * pulse.z);
  }
  float halfWidth = aRay.z * (1.0 - along) * (0.32 + 1.15 * radius) * (0.8 + energy * (0.3 + uBurst * 0.7));
  float drawn = max(halfWidth, uPixel * 0.9);
  vec2 dir = vec2(cos(angle), sin(angle));
  vec2 pos = dir * radius + vec2(-dir.y, dir.x) * position.y * drawn;
  vAcross = position.y;
  vLight = (0.16 + 0.3 * uLoud) * pow(1.0 - along, 1.2) + energy * (0.55 + 0.75 * uBurst) * pow(1.0 - along, 0.45) * smoothstep(-0.05, 0.3, radius);
  vLight *= min(1.0, halfWidth / drawn * 1.6) * uLight;
  gl_Position = vec4(pos * uFit, 0.0, 1.0);
}
`;

const RAY_FRAGMENT = /* glsl */ `
varying float vAcross;
varying float vLight;
void main() {
  gl_FragColor = vec4(vec3(vLight * smoothstep(1.0, 0.25, abs(vAcross))), 1.0);
}
`;

const SHARD_VERTEX = /* glsl */ `
${COMMON_GLSL}
attribute vec2 aCenter;
attribute vec4 aShard; // four randoms
attribute float aEdge;
varying float vEdge;
varying float vShade;
varying float vFlash;

vec3 turn(vec3 p, vec3 axis, float angle) {
  float c = cos(angle);
  return p * c + cross(axis, p) * sin(angle) + axis * dot(axis, p) * (1.0 - c);
}

void main() {
  float open = 0.0;
  float flash = 0.0;
  for (int i = 0; i < PULSES; i++) {
    vec4 pulse = uPulse[i];
    // Every hit picks its own shards, so no two breaks look the same.
    float pick = hash21(vec2(aShard.w * 91.7, float(i) * 7.3 + 1.0));
    float weight = 0.25 + 1.1 * pick * pick;
    open += weight * pulse.y * smoothstep(0.0, 0.07, pulse.w) * exp(-pulse.w * 3.4) * pulse.z;
    flash = max(flash, pick * pulse.y * smoothstep(0.0, 0.03, pulse.w) * exp(-pulse.w * 7.0));
  }
  float drift = 0.5 + 0.5 * sin(uTime * (0.3 + aShard.x * 0.5) + aShard.y * TAU);
  float loose = uWobble * (0.02 + 0.08 * drift * aShard.z);
  float push = loose + open * (0.1 + uBurst * 0.55) * (0.3 + uSpread);

  vec3 axis = normalize(vec3(aShard.xy - 0.5, (aShard.z - 0.5) * 0.7) + 1e-3);
  float tumble = (loose * 3.0 + open * (0.5 + uBurst * 1.7)) * (aShard.w > 0.5 ? 1.0 : -1.0);
  vec3 local = turn(vec3(position.xy, 0.0), axis, tumble);
  vec3 normal = turn(vec3(0.0, 0.0, 1.0), axis, tumble);
  vec3 pos = vec3(aCenter * (1.0 + push * (0.35 + aShard.y)), (aShard.z - 0.4) * push * 1.3) + local;

  float c = cos(uAngle);
  float s = sin(uAngle);
  pos.xy = mat2(c, s, -s, c) * pos.xy;
  // Lean the whole ring slowly so it reads as an object in space.
  float leanX = 0.3 * sin(uTime * 0.23 + uSeed);
  float leanY = 0.34 * cos(uTime * 0.19 + uSeed * 1.7);
  pos = turn(pos, vec3(1.0, 0.0, 0.0), leanX);
  pos = turn(pos, vec3(0.0, 1.0, 0.0), leanY);
  pos *= uRadius;

  float w = 1.0 - pos.z * 0.45;
  vEdge = aEdge * uRadius;
  vShade = 0.1 + 0.2 * aShard.x + 0.5 * pow(abs(dot(normal, normalize(vec3(0.5, 0.6, 0.62)))), 3.0);
  vFlash = flash;
  gl_Position = vec4(pos.xy * uFit, 0.0, w);
}
`;

const SHARD_FRAGMENT = /* glsl */ `
${COMMON_GLSL}
varying float vEdge;
varying float vShade;
varying float vFlash;
void main() {
  float aa = max(fwidth(vEdge), 1e-4);
  float inside = smoothstep(0.004, 0.004 + aa, vEdge);
  float rim = 1.0 - smoothstep(0.009, 0.009 + max(aa, 0.008), vEdge);
  float light = vShade * (0.55 + 0.45 * uLoud) + rim * (0.45 + 0.35 * uLoud) + vFlash * 0.45;
  gl_FragColor = vec4(vec3(inside * light * uLight), 1.0);
}
`;

const FIELD_FRAGMENT = /* glsl */ `
${COMMON_GLSL}
${RING_GLSL}
uniform int uForm;
uniform float uBins[64];
varying vec2 vPos;

float noise1(float x) {
  float i = floor(x);
  float f = fract(x);
  return mix(hash11(i), hash11(i + 1.0), f * f * (3.0 - 2.0 * f));
}

float rayCore() {
  float r = length(vPos);
  return (0.75 * exp(-r * r * 260.0) + 0.3 * exp(-r * 9.0)) * (0.55 + 0.45 * uLoud);
}

float rings() {
  vec2 axis = ringAxis();
  vec2 p = vPos + axis * dot(vPos, axis) * ringLean();
  float r = length(p);
  float angle = atan(p.y, p.x) + uAngle;
  float light = 0.0;
  for (int i = 0; i < PULSES; i++) {
    vec4 pulse = uPulse[i];
    if (pulse.y <= 0.0) continue;
    float own = float(i) * 1.7 + uSeed;
    float front = ringFront(pulse.x, angle, own);
    float behind = front - r;
    float life = pow(pulse.z, 1.25) * smoothstep(0.0, 0.05, front);
    float line = 0.01 + 0.036 * pulse.y * pulse.z;
    float edge = smoothstep(-uPixel, uPixel, behind);
    float crest = edge * exp(-max(behind, 0.0) / line);
    // Streaks dragged behind the front, finer than the ring itself.
    float streak = noise1((angle / TAU + 1.0) * 150.0 + own * 50.0);
    streak = 0.25 + 0.75 * streak * streak;
    float wake = edge * exp(-max(behind, 0.0) / (0.02 + uSpread * 0.45)) * streak;
    light = max(light, (crest * 1.25 + wake * (0.16 + 0.35 * uBurst)) * pulse.y * life);
  }
  float source = exp(-r * r * 420.0) * 0.8 + exp(-r * 14.0) * 0.25;
  return light + source * (0.4 + 0.6 * uLoud);
}

// Light behind the shattered ring, leaking through its cracks.
float backlight() {
  float hit = 0.0;
  for (int i = 0; i < PULSES; i++) {
    hit = max(hit, uPulse[i].y * smoothstep(0.0, 0.03, uPulse[i].w) * exp(-uPulse[i].w * 5.0));
  }
  float off = (length(vPos) / uRadius - 0.84) / 0.2;
  return exp(-off * off) * (0.05 + 0.08 * uLoud + 0.2 * hit * (0.4 + uBurst));
}

vec2 bend(float depth) {
  return vec2(sin(depth * 0.21 + uSeed), cos(depth * 0.16 + uSeed * 2.0)) * (0.25 + uWobble * 1.1);
}

float tunnel() {
  float sides = max(3.0, floor(uRays));
  float flight = uTravel * FLIGHT;
  float cs = cos(uAngle);
  float sn = sin(uAngle);
  vec2 p = mat2(cs, sn, -sn, cs) * vPos;
  float wall = uRadius;
  vec2 start = bend(flight);
  vec2 heading = (bend(flight + 0.5) - start) * 2.0;
  float depth = wall / max(length(p), 0.02);
  vec2 q = p * depth;
  float across = 0.0;
  // Walk to the wall of the curving tunnel: a few fixed-point steps suffice.
  for (int i = 0; i < 6; i++) {
    q = p * depth - (bend(flight + depth) - start - heading * depth);
    float turnAt = atan(q.y, q.x) / TAU * sides;
    across = fract(turnAt) - 0.5;
    float reach = length(q) * cos(across * TAU / sides) / cos(0.5 * TAU / sides);
    depth = clamp(mix(depth, depth * wall / max(reach, 1e-3), 0.8), 0.1, 60.0);
  }
  float world = flight + depth;
  float spoke = atan(q.y, q.x) / TAU * sides;
  float facet = TAU * wall / sides;
  float pixel = uPixel * depth;             // one pixel on the wall, sideways
  float pixelDeep = pixel * depth / wall;   // and along the axis

  float gap = 1.15 + 0.75 * hash11(uSeed + 5.0);
  float slice = world / gap;
  float toRing = abs(fract(slice + 0.5) - 0.5) * gap;
  float toSpoke = (0.5 - abs(across)) * facet;
  float beam = 0.018 + uSpread * 0.14;
  float ring = (1.0 - smoothstep(beam - pixelDeep, beam + pixelDeep, toRing)) * min(1.0, 2.5 * beam / pixelDeep);
  float strut = (1.0 - smoothstep(beam * 0.45 - pixel, beam * 0.45 + pixel, toSpoke)) * min(1.0, beam / pixel);

  float glow = 0.0;
  for (int i = 0; i < PULSES; i++) {
    vec4 pulse = uPulse[i];
    float behind = pulse.x * 13.0 - depth;
    glow = max(glow, smoothstep(-0.5, 0.1, behind) * exp(-max(behind, 0.0) * 0.45) * pulse.y * sqrt(pulse.z));
  }

  // Wall panels light up with the spectrum bin they were dealt.
  vec2 panel = vec2(floor(slice), floor(spoke + (spoke < 0.0 ? sides : 0.0)));
  float deal = hash21(panel + uSeed);
  float level = uBins[int(hash21(panel + uSeed + 17.0) * 50.0)];
  float inset = smoothstep(beam, beam + 0.16, toRing) * smoothstep(beam * 0.45, beam * 0.45 + 0.07, toSpoke);
  float lit = step(0.42, deal) * inset * (0.07 + 0.08 * uLoud + 0.55 * level * level + 0.3 * glow * uBurst);
  // Slats inside each panel run with the flight and carry the speed.
  float slat = abs(fract(world / gap * 9.0) - 0.5) * 2.0;
  float fine = clamp(1.0 - pixelDeep * 9.0, 0.0, 1.0);
  lit *= mix(0.6, 0.3 + 0.7 * smoothstep(0.35, 0.65, slat), fine);

  float haze = exp(-depth * 0.13) * smoothstep(15.0, 8.0, depth);
  float near = smoothstep(0.55, 1.5, depth);
  float frame = max(ring, strut * 0.75) * (0.46 + 0.32 * uLoud + 0.8 * glow);
  // Daylight at the far end, where the curving axis vanishes.
  vec2 vanish = (bend(flight + 11.0) - start - heading * 11.0) / 11.0;
  float off = length(p - vanish);
  float end = (0.75 * exp(-off * off * 420.0) + 0.3 * exp(-off * 11.0)) * (0.6 + 0.4 * uLoud);
  return (frame + lit) * haze * (0.12 + 0.88 * near) + end;
}

void main() {
  float light = 0.0;
  if (uForm == 0) light = rayCore();
  else if (uForm == 1) light = rings();
  else if (uForm == 2) light = tunnel();
  else light = backlight();
  gl_FragColor = vec4(vec3(light * uLight), 1.0);
}
`;

const DUST_VERTEX = /* glsl */ `
${COMMON_GLSL}
${RING_GLSL}
uniform int uForm;
uniform float uSize;
uniform float uDust;
attribute vec4 aSeed;
varying float vAlpha;

void main() {
  int slot = int(aSeed.w * float(PULSES));
  vec4 pulse = uPulse[slot];
  float own = fract(aSeed.w * float(PULSES));
  vec2 pos = vec2(9.0);
  float light = 0.0;
  float scale = 1.0;
  if (uForm == 0) {
    // Sparks streaming out between the rays.
    float along = fract(aSeed.z + uTravel * (0.25 + own * 0.5));
    float angle = aSeed.x * TAU + uAngle;
    pos = vec2(cos(angle), sin(angle)) * (0.06 + along * uRadius * 1.9);
    light = smoothstep(0.0, 0.1, along) * (1.0 - along) * (0.12 + uLoud * 0.7) * step(0.6, aSeed.y);
    scale = 0.7 + along;
  } else if (uForm == 1) {
    float angle = aSeed.x * TAU;
    float lag = aSeed.z * aSeed.z * aSeed.z;
    float front = ringFront(pulse.x, angle + uAngle, float(slot) * 1.7 + uSeed);
    pos = vec2(cos(angle), sin(angle)) * front * (1.0 - lag * (0.12 + uSpread * 0.5));
    vec2 axis = ringAxis();
    float lean = ringLean();
    pos -= axis * dot(pos, axis) * lean / (1.0 + lean);
    light = pulse.y * pulse.z * pulse.z * (1.0 - lag) * 0.5;
  } else if (uForm == 2) {
    float depth = 0.35 + 12.0 * (1.0 - fract(aSeed.z + uTravel * FLIGHT / 12.0));
    float angle = aSeed.x * TAU + uAngle;
    pos = vec2(cos(angle), sin(angle)) * uRadius * (0.35 + 0.6 * aSeed.y) / depth;
    light = exp(-depth * 0.2) * smoothstep(12.0, 9.0, depth) * (0.15 + 0.5 * uLoud) * step(0.8, own);
    scale = clamp(1.6 / depth, 0.6, 3.0);
  } else {
    // Splinters thrown from the ring by each hit.
    float angle = aSeed.x * TAU + uAngle;
    float thrown = 1.0 - exp(-pulse.w * 2.2);
    float reach = 1.0 + (aSeed.y - 0.5) * 0.3 + (aSeed.z * 1.3 - 0.3) * thrown * (0.35 + uBurst);
    pos = vec2(cos(angle), sin(angle)) * uRadius * reach;
    light = pulse.y * exp(-pulse.w * 2.6) * pulse.z * (0.3 + own * 0.7);
    scale = 0.6 + own;
  }
  float size = uSize * scale;
  float drawn = max(size, 1.2);
  gl_PointSize = drawn;
  vAlpha = light * uDust * uLight * (size / drawn) * (size / drawn);
  gl_Position = vec4(pos * uFit, 0.0, 1.0);
}
`;

const RAY_SEGMENTS = 28;
const HAIRLINES_PER_RAY = 5;

/** Long needle rays plus finer, shorter ones scattered between them. */
export function buildRays(rays: number, spread: number, seed: number): THREE.BufferGeometry {
  const rng = createRng(seed);
  const positions: number[] = [];
  const attributes: number[] = [];
  const indices: number[] = [];
  const addRay = (turn: number, length: number, width: number) => {
    const random = rng();
    const base = positions.length / 3;
    for (let i = 0; i <= RAY_SEGMENTS; i++) {
      for (const side of [-1, 1]) {
        positions.push(i / RAY_SEGMENTS, side, 0);
        attributes.push(turn, length, width, random);
      }
      if (i === RAY_SEGMENTS) continue;
      const k = base + i * 2;
      indices.push(k, k + 1, k + 2, k + 1, k + 3, k + 2);
    }
  };
  for (let i = 0; i < rays; i++) {
    const turn = (i + (rng() - 0.5) * Math.min(1, 0.25 + spread * 4)) / rays;
    addRay(turn, 0.75 + 1.25 * rng() ** 1.5, 0.02 + 0.035 * rng());
    for (let j = 0; j < HAIRLINES_PER_RAY; j++) {
      addRay((i + rng()) / rays, 0.25 + 1.1 * rng() ** 2, 0.004 + 0.01 * rng());
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute("aRay", new THREE.Float32BufferAttribute(attributes, 4));
  geometry.setIndex(indices);
  return geometry;
}

const SHARD_INNER = 0.7;
const ARC_STEP = 0.07;

/**
 * Cracks a unit ring into separate convex-ish polygons that fit together
 * exactly. Vertices are stored relative to their shard's center, so the shader
 * can throw and tumble each piece rigidly.
 */
export function buildShards(rays: number, seed: number): THREE.BufferGeometry {
  const rng = createRng(seed);
  const positions: number[] = [];
  const centers: number[] = [];
  const randoms: number[] = [];
  const edges: number[] = [];

  type Point = [number, number];
  const at = (turn: number, radius: number): Point => [
    Math.cos(turn * Math.PI * 2) * radius,
    Math.sin(turn * Math.PI * 2) * radius,
  ];
  const arc = (from: number, to: number, radius: number): Point[] => {
    const steps = Math.max(1, Math.ceil((Math.abs(to - from) * Math.PI * 2) / ARC_STEP));
    return Array.from({ length: steps + 1 }, (_, i) => at(from + ((to - from) * i) / steps, radius));
  };
  const addShard = (outline: Point[]) => {
    const center: Point = [0, 0];
    for (const [x, y] of outline) {
      center[0] += x / outline.length;
      center[1] += y / outline.length;
    }
    const random = [rng(), rng(), rng(), rng()];
    for (let i = 0; i < outline.length; i++) {
      const a = outline[i];
      const b = outline[(i + 1) % outline.length];
      const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (length < 1e-6) continue;
      const cross = (b[0] - a[0]) * (center[1] - a[1]) - (b[1] - a[1]) * (center[0] - a[0]);
      const corners: [Point, number][] = [[a, 0], [b, 0], [center, Math.abs(cross) / length]];
      for (const [point, edge] of corners) {
        positions.push(point[0] - center[0], point[1] - center[1], 0);
        centers.push(...center);
        randoms.push(...random);
        edges.push(edge);
      }
    }
  };

  // Uneven cell widths: a few long arcs between clusters of small splinters.
  const cells = Math.max(6, rays * 2);
  const weights = Array.from({ length: cells }, () => 0.3 + 1.7 * rng() ** 2);
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  const cracks: { inner: number; outer: number }[] = [];
  let turn = 0;
  for (const weight of weights) {
    const lean = (rng() - 0.5) * 0.5 / cells;
    cracks.push({ inner: turn - lean, outer: turn + lean });
    turn += weight / total;
  }
  for (let i = 0; i < cells; i++) {
    const a = cracks[i];
    const next = cracks[(i + 1) % cells];
    const wrap = i === cells - 1 ? 1 : 0;
    const b = { inner: next.inner + wrap, outer: next.outer + wrap };
    const kind = rng();
    if (kind < 0.07) continue; // a missing piece: the ring stays visibly broken
    const outer = arc(a.outer, b.outer, 1);
    const inner = arc(b.inner, a.inner, SHARD_INNER);
    if (kind < 0.45) {
      addShard([...outer, inner[0]]);
      addShard([at(a.outer, 1), ...inner]);
    } else if (kind < 0.8) {
      const cutA = 0.35 + 0.4 * rng();
      const cutB = 0.35 + 0.4 * rng();
      const on = (crack: { inner: number; outer: number }, cut: number) =>
        at(crack.inner + (crack.outer - crack.inner) * cut, SHARD_INNER + (1 - SHARD_INNER) * cut);
      addShard([...outer, on(b, cutB), on(a, cutA)]);
      addShard([on(a, cutA), on(b, cutB), ...inner]);
    } else {
      addShard([...outer, ...inner]);
    }
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute("aCenter", new THREE.Float32BufferAttribute(centers, 2));
  geometry.setAttribute("aShard", new THREE.Float32BufferAttribute(randoms, 4));
  geometry.setAttribute("aEdge", new THREE.Float32BufferAttribute(edges, 1));
  return geometry;
}

export class RadialBurstInstance {
  private readonly spinPhase = new PhaseIntegrator();
  private readonly travelPhase = new PhaseIntegrator();
  private readonly scene = new THREE.Scene();
  private readonly trail: TrailBuffer;
  private readonly bins = new Float32Array(64);
  private readonly pulses = Array.from({ length: MAX_PULSES }, () => new THREE.Vector4());
  private readonly uniforms;
  private readonly field: THREE.Mesh;
  private readonly rayMaterial: THREE.ShaderMaterial;
  private readonly shardMaterial: THREE.ShaderMaterial;
  private readonly dustMaterial: THREE.ShaderMaterial;
  private body: THREE.Mesh | null = null;
  private bodyKey = "";
  private dust: THREE.Points | null = null;
  private dustCount = 0;

  constructor(
    private readonly seed: number,
    width: number,
    height: number,
  ) {
    this.trail = new TrailBuffer(width, height);
    this.uniforms = {
      uForm: { value: 0 },
      uTime: { value: 0 },
      uFit: { value: this.trail.fit },
      uPixel: { value: 0.004 },
      uAngle: { value: 0 },
      uTravel: { value: 0 },
      uRays: { value: 12 },
      uRadius: { value: 0.8 },
      uSpread: { value: 0.2 },
      uWobble: { value: 0.3 },
      uBurst: { value: 0.2 },
      uLight: { value: 1 },
      uLoud: { value: 0 },
      uSeed: { value: (seed % 997) * 0.37 },
      uPulse: { value: this.pulses },
      uBins: { value: this.bins },
      uSize: { value: 1 },
      uDust: { value: 1 },
    };
    this.field = fullscreenLayer(this.uniforms, FIELD_FRAGMENT);
    this.field.renderOrder = 0;
    this.scene.add(this.field);
    this.rayMaterial = layerMaterial("max", this.uniforms, RAY_VERTEX, RAY_FRAGMENT);
    this.shardMaterial = layerMaterial("max", this.uniforms, SHARD_VERTEX, SHARD_FRAGMENT);
    this.dustMaterial = layerMaterial("add", this.uniforms, DUST_VERTEX, DUST_FRAGMENT);
  }

  setSize(width: number, height: number): void {
    this.trail.setSize(width, height);
  }

  get texture(): THREE.Texture {
    return this.trail.texture;
  }

  private buildBody(form: RadialForm, rays: number, spread: number): THREE.Mesh | null {
    switch (form) {
      case "rays":
        return new THREE.Mesh(buildRays(rays, spread, this.seed), this.rayMaterial);
      case "shards":
        return new THREE.Mesh(buildShards(rays, this.seed), this.shardMaterial);
      case "rings":
      case "tunnel":
        return null;
      default: {
        const exhaustive: never = form;
        throw new Error(`Unhandled radial form: ${String(exhaustive)}`);
      }
    }
  }

  private syncGeometry(form: RadialForm, rays: number, spread: number, count: number): void {
    const key = `${form}:${rays}:${form === "rays" ? spread : 0}`;
    if (key !== this.bodyKey) {
      if (this.body) {
        this.scene.remove(this.body);
        this.body.geometry.dispose();
      }
      this.body = this.buildBody(form, rays, spread);
      if (this.body) {
        this.body.frustumCulled = false;
        this.body.renderOrder = 1;
        this.scene.add(this.body);
      }
      this.bodyKey = key;
    }
    if (count !== this.dustCount) {
      if (this.dust) {
        this.scene.remove(this.dust);
        this.dust.geometry.dispose();
      }
      this.dust = new THREE.Points(seededDust(count, this.seed), this.dustMaterial);
      this.dust.frustumCulled = false;
      this.dust.renderOrder = 2;
      this.scene.add(this.dust);
      this.dustCount = count;
    }
  }

  /** Integrated outward travel; extends linearly before the clip start. */
  private travelAt(clip: VisualClip, time: number, features: FeatureSampler): number {
    const rate = (t: number) =>
      resolveParam(clip, "flow", t, features) * (0.8 + 0.4 * features("rms", t));
    if (time < clip.start) return (time - clip.start) * rate(clip.start);
    return this.travelPhase.at(clip, time, features, ["flow"], rate);
  }

  private updatePulses(
    clip: VisualClip,
    form: RadialForm,
    time: number,
    travel: number,
    features: FeatureSampler,
  ): void {
    const { source, slot } = pulseTiming(form);
    const window = slot * (MAX_PULSES - 1);
    for (const pulse of this.pulses) pulse.set(0, 0, 0, 1e3);
    for (const hit of emissionPulses(features, source, time - window, time, slot)) {
      // Loudness at the hit rides out with the wave.
      const energy = Math.max(features("bass", hit.time + 0.04), features("rms", hit.time + 0.04));
      const age = time - hit.time;
      this.pulses[pulseSlot(hit.time, slot)].set(
        travel - this.travelAt(clip, hit.time, features),
        hit.strength * (0.42 + 0.58 * clamp01(energy)),
        1 - age / window,
        age,
      );
    }
  }

  render(
    renderer: THREE.WebGLRenderer,
    clip: VisualClip,
    timelineTime: number,
    dt: number,
    features: FeatureSampler,
    spectrum: SpectralSampler,
  ): void {
    const param = (key: string) => resolveParam(clip, key, timelineTime, features);
    const form = radialForm(param("form"));
    const rays = Math.round(param("rays"));
    const count = Math.round(param("count"));
    // Ray jitter is geometry, so it follows the base value, not modulation.
    const spread = clip.params.spread ?? param("spread");
    this.syncGeometry(form, rays, spread, count);

    const gates = radialFamilyGates(features, timelineTime, param("reactivity"));
    const travel = this.travelAt(clip, timelineTime, features);
    this.updatePulses(clip, form, timelineTime, travel, features);
    spectrum(timelineTime, this.bins);

    const u = this.uniforms;
    u.uForm.value = FORMS.indexOf(form);
    u.uTime.value = timelineTime - clip.start;
    u.uPixel.value = 2 / this.trail.shortSide;
    u.uTravel.value = travel;
    u.uAngle.value = this.spinPhase.at(
      clip,
      timelineTime,
      features,
      ["spin", "reactivity"],
      (t) => {
        const motion = radialFamilyGates(features, t, resolveParam(clip, "reactivity", t, features)).motion;
        return resolveParam(clip, "spin", t, features) * (0.4 + motion * 0.5);
      },
    );
    u.uRays.value = rays;
    u.uRadius.value = param("radius");
    u.uSpread.value = param("spread");
    u.uWobble.value = param("wobble");
    u.uBurst.value = param("burst");
    u.uLoud.value = smoothLoudness(features, timelineTime);
    u.uSize.value = (param("size") * 2.2 * this.trail.shortSide) / 540;
    const brightness = param("brightness");
    u.uLight.value = brightness * (0.75 + brightness * 0.5) * (0.8 + 0.2 * gates.brightness);

    const decay = trailDecay(param("trail"), dt);
    u.uDust.value = Math.max(0.12, 1 - decay) * Math.min(1.5, Math.sqrt(24000 / count)) * 1.6;
    this.trail.render(renderer, this.scene, decay);
  }

  reset(renderer: THREE.WebGLRenderer): void {
    this.trail.reset(renderer);
  }

  dispose(): void {
    this.field.geometry.dispose();
    (this.field.material as THREE.Material).dispose();
    this.body?.geometry.dispose();
    this.dust?.geometry.dispose();
    this.rayMaterial.dispose();
    this.shardMaterial.dispose();
    this.dustMaterial.dispose();
    this.trail.dispose();
  }
}
