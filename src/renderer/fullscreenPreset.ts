import * as THREE from "three";
import { SPECTRAL_BIN_COUNT, type SpectralSampler } from "@/audio/features";
import { evaluateParam, type FeatureSampler } from "@/model/evaluate";
import type { VisualClip } from "@/model/types";
import { PhaseIntegrator } from "@/renderer/phase";
import { paramDescriptor } from "@/renderer/presets";
import { createRng } from "@/renderer/rng";

/** Largest noise-domain offset a seed can produce, in noise cells per axis. */
export const SEED_OFFSET_RANGE = 256;

export interface SeedVariation {
  /** Moves the preset to another region of the noise domain. */
  offset: [number, number];
  /** Independent 0..1 values presets map onto structural variations. */
  traits: [number, number, number, number];
}

/**
 * Derives everything a fullscreen preset varies per clip seed. The offset
 * stays small so that noise coordinates keep sub-pixel float precision even
 * in the highest fbm octave.
 */
export function seedVariation(seed: number): SeedVariation {
  const rng = createRng(seed);
  return {
    offset: [rng() * SEED_OFFSET_RANGE, rng() * SEED_OFFSET_RANGE],
    traits: [rng(), rng(), rng(), rng()],
  };
}

/** Lags (seconds) and weights that ease single-frame spectrum spikes. */
const SPECTRUM_TAPS = [
  { lag: 0, weight: 0.34 },
  { lag: 0.035, weight: 0.28 },
  { lag: 0.07, weight: 0.22 },
  { lag: 0.105, weight: 0.16 },
] as const;

/**
 * Builds a 1D data texture holding the 64-bin spectral profile so fragment
 * shaders can read per-bin energy. NearestFilter keeps bin boundaries crisp;
 * RedFormat + FloatType is read as `.r` in GLSL.
 */
export function createSpectrumTexture(): THREE.DataTexture {
  const data = new Float32Array(SPECTRAL_BIN_COUNT);
  const texture = new THREE.DataTexture(
    data,
    SPECTRAL_BIN_COUNT,
    1,
    THREE.RedFormat,
    THREE.FloatType,
  );
  texture.minFilter = THREE.NearestFilter;
  texture.magFilter = THREE.NearestFilter;
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.needsUpdate = true;
  return texture;
}

const FULLSCREEN_VERTEX_SHADER = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

/**
 * GLSL helpers shared by the fragment-shader preset families: an integer
 * lattice hash (PCG), value noise, and fractal Brownian motion. Deterministic
 * functions of their inputs only, so preview and export stay identical (ADR
 * 0008). The hash works on integers because the usual fract() hashes repeat
 * visibly at pixel scale and lose precision as coordinates grow.
 */
export const NOISE_GLSL = /* glsl */ `
uvec3 pcg3d(uvec3 v) {
  v = v * 1664525u + 1013904223u;
  v.x += v.y * v.z;
  v.y += v.z * v.x;
  v.z += v.x * v.y;
  v ^= v >> 16u;
  v.x += v.y * v.z;
  v.y += v.z * v.x;
  v.z += v.x * v.y;
  return v;
}

// Three independent 0..1 values per integer lattice point.
vec3 hash33(vec3 p) {
  return vec3(pcg3d(uvec3(ivec3(floor(p)))) >> 8u) / 16777216.0;
}

float hash21(vec2 p) {
  return hash33(vec3(p, 0.0)).x;
}

float valueNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = hash21(i);
  float b = hash21(i + vec2(1.0, 0.0));
  float c = hash21(i + vec2(0.0, 1.0));
  float d = hash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

// Gradient noise remapped to roughly 0..1. Rounder than valueNoise, whose
// lattice shows as boxy patches when a single octave is used on its own.
float gradientNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = p - i;
  vec2 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  vec4 corners;
  for (int k = 0; k < 4; k++) {
    vec2 o = vec2(float(k & 1), float(k >> 1));
    float angle = hash21(i + o) * 6.28318530718;
    corners[k] = dot(vec2(cos(angle), sin(angle)), f - o);
  }
  float n = mix(mix(corners.x, corners.y, u.x), mix(corners.z, corners.w, u.x), u.y);
  return 0.5 + n * 0.72;
}

float fbm(vec2 p) {
  float sum = 0.0;
  float amp = 0.5;
  for (int i = 0; i < 5; i++) {
    sum += amp * valueNoise(p);
    p *= 2.02;
    amp *= 0.5;
  }
  return sum;
}
`;

/**
 * Seed uniforms (filled by `FullscreenPreset`) plus helpers built on them.
 * `seeded` turns and shifts a noise coordinate so each seed shows a different
 * region from a different direction.
 */
export const SEED_GLSL = /* glsl */ `
uniform vec2 uSeedOffset;
uniform vec4 uSeedTraits;

vec2 rotate2d(vec2 p, float angle) {
  float c = cos(angle);
  float s = sin(angle);
  return vec2(c * p.x - s * p.y, s * p.x + c * p.y);
}

vec2 seeded(vec2 p) {
  return rotate2d(p, uSeedTraits.x * 6.28318530718) + uSeedOffset;
}
`;

/** Reads the spectrum as a smooth curve, so bins never show as hard steps. */
export const SPECTRUM_GLSL = /* glsl */ `
float smoothSpectrum(sampler2D spectrum, float x) {
  float position = clamp(x, 0.0, 1.0) * ${(SPECTRAL_BIN_COUNT - 1).toFixed(1)};
  float sum = 0.0;
  float weights = 0.0;
  for (int i = -3; i <= 3; i++) {
    float bin = floor(position) + float(i);
    float d = (bin - position) / 3.0;
    float w = max(0.0, 1.0 - d * d);
    w *= w;
    sum += w * texelFetch(spectrum, ivec2(int(clamp(bin, 0.0, ${(SPECTRAL_BIN_COUNT - 1).toFixed(1)})), 0), 0).r;
    weights += w;
  }
  return sum / weights;
}
`;

/**
 * Base class for fragment-shader preset families. Owns a fullscreen quad, a
 * half-float render target, and the common uniforms (`uTime`, `uResolution`,
 * `uSpectrum`, and the seed uniforms of `SEED_GLSL`). Subclasses supply a fragment shader plus their own uniforms and
 * implement `updateUniforms` to map clip params and audio features each frame.
 *
 * The render is a pure function of (clip params, time, features) — no trail
 * accumulation here — so these presets are deterministic without warmup.
 */
export abstract class FullscreenPreset {
  protected readonly phase = new PhaseIntegrator();
  protected readonly scene = new THREE.Scene();
  protected readonly camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  protected readonly material: THREE.ShaderMaterial;
  protected readonly target: THREE.WebGLRenderTarget;
  protected readonly spectrumTexture = createSpectrumTexture();
  protected readonly spectrumFrame = new Float32Array(SPECTRAL_BIN_COUNT);

  private readonly spectrumTap = new Float32Array(SPECTRAL_BIN_COUNT);

  constructor(
    fragmentShader: string,
    uniforms: Record<string, THREE.IUniform>,
    seed: number,
    width: number,
    height: number,
  ) {
    const variation = seedVariation(seed);
    this.material = new THREE.ShaderMaterial({
      vertexShader: FULLSCREEN_VERTEX_SHADER,
      fragmentShader,
      uniforms: {
        uTime: { value: 0 },
        uResolution: { value: new THREE.Vector2(width, height) },
        uSpectrum: { value: this.spectrumTexture },
        uSeedOffset: { value: new THREE.Vector2(...variation.offset) },
        uSeedTraits: { value: new THREE.Vector4(...variation.traits) },
        ...uniforms,
      },
      depthWrite: false,
      depthTest: false,
    });
    this.scene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.material));

    this.target = new THREE.WebGLRenderTarget(width, height, {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      format: THREE.RGBAFormat,
      type: THREE.HalfFloatType,
      depthBuffer: false,
    });
  }

  get texture(): THREE.Texture {
    return this.target.texture;
  }

  setSize(width: number, height: number): void {
    this.target.setSize(width, height);
    (this.material.uniforms.uResolution.value as THREE.Vector2).set(width, height);
  }

  /** Resolves a clip param at `timelineTime`, honoring keyframes + modulation. */
  protected resolve(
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

  /** Subclasses map clip params + audio features onto their shader uniforms. */
  protected abstract updateUniforms(
    clip: VisualClip,
    clipTime: number,
    timelineTime: number,
    features: FeatureSampler,
  ): void;

  render(
    renderer: THREE.WebGLRenderer,
    clip: VisualClip,
    timelineTime: number,
    _dt: number,
    features: FeatureSampler,
    spectrum: SpectralSampler,
  ): void {
    this.spectrumFrame.fill(0);
    for (const { lag, weight } of SPECTRUM_TAPS) {
      spectrum(Math.max(0, timelineTime - lag), this.spectrumTap);
      for (let i = 0; i < SPECTRAL_BIN_COUNT; i++) {
        this.spectrumFrame[i] += this.spectrumTap[i] * weight;
      }
    }
    (this.spectrumTexture.image.data as Float32Array).set(this.spectrumFrame);
    this.spectrumTexture.needsUpdate = true;

    const clipTime = timelineTime - clip.start;
    this.material.uniforms.uTime.value = clipTime;
    this.updateUniforms(clip, clipTime, timelineTime, features);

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
    this.material.dispose();
    this.spectrumTexture.dispose();
    this.target.dispose();
  }
}
