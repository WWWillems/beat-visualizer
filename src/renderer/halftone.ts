import * as THREE from "three";
import type { FeatureSampler } from "@/model/evaluate";
import type { VisualClip } from "@/model/types";
import {
  FullscreenPreset,
  NOISE_GLSL,
  SEED_GLSL,
  SPECTRUM_GLSL,
} from "@/renderer/fullscreenPreset";
import { clamp01, particleFamilyGates } from "@/renderer/renderDynamics";

/** Largest dot radius in cells; below 0.5 so neighbors never clip each other. */
export const MAX_DOT_RADIUS = 0.47;
/** Smallest dot radius in cells; keeps the grid itself visible in silence. */
export const MIN_DOT_RADIUS = 0.05;

/**
 * Per-dot radius (in cell-fraction units) from a field amplitude. Approaches
 * the maximum softly so dots stay whole circles at any dot size. Pure so it
 * can be unit-tested; the shader mirrors this.
 */
export function halftoneDotRadius(amp: number, dotScale: number, bass: number): number {
  const wanted = dotScale * clamp01(amp) * (0.95 + clamp01(bass) * 0.15);
  const range = MAX_DOT_RADIUS - MIN_DOT_RADIUS;
  return MIN_DOT_RADIUS + range * (1 - Math.exp((-wanted * 1.6) / range));
}

/** Time between pulse history samples, seconds. */
export const PULSE_STEP = 1 / 30;
/** History length: long enough for a pulse to cross the frame. */
export const PULSE_SAMPLES = 72;
/** Reads per step, so a beat's peak is caught wherever it falls in the step. */
const PULSE_SUBSTEPS = 4;
/** Steps over which a pulse fades (its tail as it travels through the grid). */
const PULSE_TAIL_STEPS = 14;
const PULSE_TAIL_DECAY = 4.5;
/** Steps of the running mean that is removed, about one beat. */
const PULSE_MEAN_STEPS = 16;

function rawPulse(features: FeatureSampler, step: number): number {
  let peak = 0;
  for (let i = 0; i < PULSE_SUBSTEPS; i++) {
    const time = (step + i / PULSE_SUBSTEPS) * PULSE_STEP;
    if (time < 0) continue;
    const hit = Math.max(
      features("beat", time) * 0.72,
      features("bar", time),
      features("onset", time) * 0.4,
    );
    peak = Math.max(peak, hit * (0.3 + 0.7 * features("bass", time)));
  }
  return peak;
}

/**
 * Strength of the beat pulse per fixed timeline step. A dot at distance `d`
 * from the pulse source shows the pulse of `d / speed` seconds ago, which is
 * what makes beats travel through the grid without any per-frame state.
 *
 * Steps sit on an absolute time grid and each value reads a finite window, so
 * results are a pure function of (features, step); the caches only save work.
 */
export class PulseHistory {
  private features: FeatureSampler | null = null;
  private readonly raw = new Map<number, number>();
  private readonly shaped = new Map<number, number>();

  at(features: FeatureSampler, step: number): number {
    if (features !== this.features) {
      this.raw.clear();
      this.shaped.clear();
      this.features = features;
    }
    const cached = this.shaped.get(step);
    if (cached !== undefined) return cached;

    let mean = 0;
    for (let i = 0; i < PULSE_MEAN_STEPS; i++) mean += this.tail(features, step - i);
    mean /= PULSE_MEAN_STEPS;
    // Only changes travel: a sustained level is not a pulse.
    const value = clamp01((this.tail(features, step) - mean * 0.8) * 1.4);
    this.shaped.set(step, value);
    return value;
  }

  private tail(features: FeatureSampler, step: number): number {
    let value = 0;
    for (let i = 0; i < PULSE_TAIL_STEPS; i++) {
      value = Math.max(value, this.rawAt(features, step - i) * Math.exp(-i / PULSE_TAIL_DECAY));
    }
    return value;
  }

  private rawAt(features: FeatureSampler, step: number): number {
    let value = this.raw.get(step);
    if (value === undefined) {
      value = rawPulse(features, step);
      this.raw.set(step, value);
    }
    return value;
  }
}

const FRAGMENT_SHADER = /* glsl */ `
uniform float uTime;
uniform vec2 uResolution;
uniform sampler2D uSpectrum;
uniform sampler2D uPulses;
uniform float uPulseHead;
uniform float uGrid;
uniform float uDotScale;
uniform float uPhase;
uniform float uSpectrumMix;
uniform float uContrast;
uniform float uBright;
uniform float uBass;
uniform float uLevel;
uniform float uRings;
varying vec2 vUv;

${NOISE_GLSL}
${SEED_GLSL}
${SPECTRUM_GLSL}

// The pulse as it was when it left the source, "delay" seconds ago.
float pulseAt(float delay) {
  float position = uPulseHead + delay * ${(1 / PULSE_STEP).toFixed(1)};
  float i = floor(position);
  float last = ${(PULSE_SAMPLES - 1).toFixed(1)};
  float a = texelFetch(uPulses, ivec2(int(clamp(i, 0.0, last)), 0), 0).r;
  float b = texelFetch(uPulses, ivec2(int(clamp(i + 1.0, 0.0, last)), 0), 0).r;
  return mix(a, b, position - i) * step(position, last);
}

// Flow: contour bands of a slowly folding noise landscape. Each height
// answers to its own frequency, so the spectrum follows the contours.
float flowField(vec2 c, out float pulse) {
  vec2 p = seeded(c * mix(1.45, 1.95, uSeedTraits.y));
  // Every octave uses its own lattice angle, so no axis shows in the folds.
  vec2 wp = rotate2d(p, 0.55) * 0.75;
  vec2 warp = vec2(
    gradientNoise(wp + vec2(uPhase * 0.31, 0.0)),
    gradientNoise(wp + vec2(4.7, 8.1 - uPhase * 0.27))
  );
  vec2 q = p + (warp - 0.5) * 2.2;
  float height = gradientNoise(q) * 0.76 + gradientNoise(rotate2d(q, 1.1) * 1.93 + vec2(9.2, 3.7)) * 0.24;
  float bands = 0.5 + 0.5 * sin(6.28318530718 * (height * mix(2.3, 3.1, uSeedTraits.z) - uPhase * 0.22));
  float amp = bands * mix(0.55, 1.0, smoothstep(0.2, 0.75, height));
  float spec = smoothSpectrum(uSpectrum, (height - 0.15) * 1.2);
  amp *= mix(1.0, 0.45 + spec * 0.95, uSpectrumMix);

  vec2 source = rotate2d(vec2(0.95, 0.0), uSeedTraits.w * 6.28318530718);
  pulse = pulseAt(length(c - source + (warp - 0.5) * 0.3) / 1.35);
  return amp;
}

// Rings: concentric waves around one dot. The seed picks the center and
// whether the rings are round, square or diamond shaped.
float ringField(vec2 c, vec2 cell, float cellSize, vec2 extent, out float pulse) {
  vec2 center = (uSeedTraits.yz - 0.5) * extent * 0.4;
  center = c + floor((center - c) / cellSize + 0.5) * cellSize;
  vec2 d = abs(c - center);
  float roundR = length(d);
  float squareR = max(d.x, d.y);
  float diamondR = (d.x + d.y) * 0.8;
  float r = uSeedTraits.w < 0.4 ? roundR : (uSeedTraits.w < 0.7 ? squareR : diamondR);

  float wave = 0.5 + 0.5 * cos(6.28318530718 * (r * mix(2.0, 3.0, uSeedTraits.x) - uPhase * 0.7));
  float spec = smoothSpectrum(uSpectrum, r * 0.85);
  float jitter = 0.8 + 0.2 * hash21(cell + floor(uSeedOffset));
  pulse = pulseAt(r / 0.95);
  return wave * mix(1.0, 0.3 + spec, uSpectrumMix) * jitter * mix(1.0, 0.55, smoothstep(0.2, 1.1, r));
}

void main() {
  // Cells are square and sized from the shorter side, so dots are round and
  // equally large in every aspect ratio. "Grid" counts them across 16:9, and
  // is rounded so that whole dots fit the shorter side.
  float shortSide = max(1.0, min(uResolution.x, uResolution.y));
  vec2 extent = uResolution / shortSide;
  float cellSize = 1.0 / max(1.0, floor(uGrid * 0.5625 + 0.5));
  vec2 p = (vUv - 0.5) * extent;

  // The flow screen is set at a print angle; the ring matrix stays upright.
  float angle = uRings < 0.5 ? floor(uSeedTraits.w * 4.0) * 0.26179938 : 0.0;
  // Center the grid on a dot or on a gap, whichever fits whole dots.
  vec2 count = floor(extent / cellSize + 0.01);
  vec2 g = rotate2d(p, angle) / cellSize + mod(count, 2.0) * 0.5;
  vec2 cell = floor(g);
  vec2 f = g - cell - 0.5;
  vec2 gridPos = (cell + 0.5 - mod(count, 2.0) * 0.5) * cellSize;
  vec2 c = rotate2d(gridPos, -angle);
  // An upright grid leaves out dots the frame edge would cut.
  vec2 overhang = abs(gridPos) + cellSize * 0.49 - extent * 0.5;
  float whole = angle > 0.0 ? 1.0 : step(max(overhang.x, overhang.y), 0.0);

  float flowPulse = 0.0;
  float ringPulse = 0.0;
  float flow = uRings < 1.0 ? flowField(c, flowPulse) : 0.0;
  float rings = uRings > 0.0 ? ringField(c, cell, cellSize, extent, ringPulse) : 0.0;
  float amp = clamp(mix(flow, rings, uRings), 0.0, 1.0);
  float pulse = mix(flowPulse * 0.4, ringPulse * 0.85, uRings);

  amp = pow(amp, uContrast * 0.7) * uLevel;
  amp = clamp(amp + pulse * (1.0 - amp), 0.0, 1.0);

  float range = ${(MAX_DOT_RADIUS - MIN_DOT_RADIUS).toFixed(3)};
  float wanted = uDotScale * amp * (0.95 + uBass * 0.15);
  float radius = ${MIN_DOT_RADIUS.toFixed(3)} + range * (1.0 - exp(-wanted * 1.6 / range));

  // One-pixel edge at any resolution.
  float cellPx = cellSize * shortSide;
  float disc = clamp((radius - length(f)) * cellPx + 0.5, 0.0, 1.0);
  float lum = disc * whole * (0.26 + amp * 0.42 + amp * amp * 0.3) * uBright;
  gl_FragColor = vec4(vec3(lum), 1.0);
}
`;

function createPulseTexture(): THREE.DataTexture {
  return new THREE.DataTexture(
    new Float32Array(PULSE_SAMPLES),
    PULSE_SAMPLES,
    1,
    THREE.RedFormat,
    THREE.FloatType,
  );
}

export class HalftoneInstance extends FullscreenPreset {
  private readonly pulseHistory = new PulseHistory();
  private readonly pulseTexture: THREE.DataTexture;

  constructor(seed: number, width: number, height: number) {
    const pulseTexture = createPulseTexture();
    super(
      FRAGMENT_SHADER,
      {
        uPulses: { value: pulseTexture },
        uPulseHead: { value: 0 },
        uGrid: { value: 48 },
        uDotScale: { value: 0.45 },
        uPhase: { value: 0 },
        uSpectrumMix: { value: 0.5 },
        uContrast: { value: 1.6 },
        uBright: { value: 0.9 },
        uBass: { value: 0 },
        uLevel: { value: 1 },
        uRings: { value: 0 },
      },
      seed,
      width,
      height,
    );
    this.pulseTexture = pulseTexture;
  }

  protected updateUniforms(
    clip: VisualClip,
    _clipTime: number,
    timelineTime: number,
    features: FeatureSampler,
  ): void {
    const reactivity = this.resolve(clip, "reactivity", timelineTime, features);
    const gates = particleFamilyGates(features, timelineTime, reactivity);
    this.material.uniforms.uGrid.value = Math.round(this.resolve(clip, "grid", timelineTime, features));
    this.material.uniforms.uDotScale.value = this.resolve(clip, "dotScale", timelineTime, features);
    this.material.uniforms.uPhase.value = this.phase.at(
      clip,
      timelineTime,
      features,
      ["field", "reactivity"],
      (t) => {
        const motion = particleFamilyGates(features, t, this.resolve(clip, "reactivity", t, features)).motion;
        return this.resolve(clip, "field", t, features) * (0.6 + motion * 0.7);
      },
    );
    this.material.uniforms.uSpectrumMix.value = this.resolve(clip, "spectrum", timelineTime, features);
    this.material.uniforms.uContrast.value = this.resolve(clip, "contrast", timelineTime, features);
    // Quiet passages shrink the dots more than they dim them, so the pattern
    // stays readable.
    this.material.uniforms.uBright.value =
      this.resolve(clip, "brightness", timelineTime, features) * (0.5 + 0.5 * gates.brightness);
    this.material.uniforms.uLevel.value = 0.68 + 0.32 * gates.brightness;
    this.material.uniforms.uBass.value = features("bass", timelineTime);
    this.material.uniforms.uRings.value = this.resolve(clip, "rings", timelineTime, features);
    this.updatePulses(timelineTime, features, reactivity);
  }

  /** Sample 0 is the first step at or after now; higher indices lie further back. */
  private updatePulses(timelineTime: number, features: FeatureSampler, reactivity: number): void {
    const position = timelineTime / PULSE_STEP;
    const head = Math.ceil(position);
    const data = this.pulseTexture.image.data as Float32Array;
    for (let i = 0; i < PULSE_SAMPLES; i++) {
      data[i] = this.pulseHistory.at(features, head - i) * reactivity;
    }
    this.pulseTexture.needsUpdate = true;
    this.material.uniforms.uPulseHead.value = head - position;
  }

  override dispose(): void {
    this.pulseTexture.dispose();
    super.dispose();
  }
}
