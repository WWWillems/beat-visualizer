import * as THREE from "three";
import { SPECTRAL_BIN_COUNT, type SpectralSampler } from "@/audio/features";
import type { FeatureSampler } from "@/model/evaluate";
import type { VisualClip } from "@/model/types";
import { NOISE_GLSL } from "@/renderer/fullscreenPreset";
import { PhaseIntegrator } from "@/renderer/phase";
import {
  DUST_FRAGMENT,
  TrailBuffer,
  fullscreenLayer,
  layerMaterial,
  resolveParam,
  seededDust,
  smoothLoudness,
  trailDecay,
} from "@/renderer/radialBurst";
import { radialFamilyGates } from "@/renderer/renderDynamics";

const HISTORY_ROWS = 24;
const HISTORY_STEP = 0.045;

/**
 * The recent spectrum as a texture: column = bin, row = age. Every row is
 * sampled from the analysis at `time - row * HISTORY_STEP`, so waves of past
 * spectra are a pure function of time (ADR 0008).
 */
export class SpectrumHistory {
  readonly texture: THREE.DataTexture;
  private readonly data = new Float32Array(SPECTRAL_BIN_COUNT * HISTORY_ROWS);
  private readonly rows = Array.from({ length: HISTORY_ROWS }, (_, row) =>
    this.data.subarray(row * SPECTRAL_BIN_COUNT, (row + 1) * SPECTRAL_BIN_COUNT),
  );

  constructor() {
    this.texture = new THREE.DataTexture(
      this.data,
      SPECTRAL_BIN_COUNT,
      HISTORY_ROWS,
      THREE.RedFormat,
      THREE.FloatType,
    );
  }

  update(spectrum: SpectralSampler, time: number): void {
    this.rows.forEach((row, index) => spectrum(time - index * HISTORY_STEP, row));
    this.texture.needsUpdate = true;
  }

  dispose(): void {
    this.texture.dispose();
  }
}

export const HISTORY_GLSL = /* glsl */ `
uniform highp sampler2D uHistory;
// Level of a (fractional) bin, "age" seconds ago.
float levelAt(float bin, float age) {
  bin = clamp(bin, 0.0, ${SPECTRAL_BIN_COUNT - 1}.0);
  float row = clamp(age / ${HISTORY_STEP}, 0.0, ${HISTORY_ROWS - 1}.0);
  int b0 = int(bin);
  int b1 = min(b0 + 1, ${SPECTRAL_BIN_COUNT - 1});
  int r0 = int(row);
  int r1 = min(r0 + 1, ${HISTORY_ROWS - 1});
  float fb = fract(bin);
  fb = fb * fb * (3.0 - 2.0 * fb);
  return mix(
    mix(texelFetch(uHistory, ivec2(b0, r0), 0).r, texelFetch(uHistory, ivec2(b1, r0), 0).r, fb),
    mix(texelFetch(uHistory, ivec2(b0, r1), 0).r, texelFetch(uHistory, ivec2(b1, r1), 0).r, fb),
    fract(row)
  );
}
`;

const COMMON_GLSL = /* glsl */ `
#define PI 3.14159265359
uniform float uTime;
uniform vec2 uFit;
uniform float uPixel;
uniform float uAngle;
uniform float uRadius;
uniform float uThickness;
uniform float uBurst;
uniform float uLight;
uniform float uLoud;
uniform float uBass;
uniform float uSeed;
${HISTORY_GLSL}
// Height of the analyser above its base ring.
float rise(float level) { return pow(level, 0.85) * (0.13 + uBurst * 0.33); }
float baseRing() { return uRadius * 0.86; }
`;

const HALO_FRAGMENT = /* glsl */ `
${COMMON_GLSL}
varying vec2 vPos;
${NOISE_GLSL}

void main() {
  float r = length(vPos);
  float angle = atan(vPos.y, vPos.x) + uAngle;
  // Lows meet at the bottom, highs at the top; both halves mirror.
  float turnAt = abs(fract((angle + PI * 0.5) / (2.0 * PI) + 0.5) - 0.5) * 2.0;
  float bin = turnAt * 64.0;
  float base = baseRing();
  float light = 0.0;

  // 128 bars, one per bin and side, standing on the ring.
  float index = min(floor(bin), 63.0);
  float level = texelFetch(uHistory, ivec2(int(index), 0), 0).r;
  float across = abs(fract(bin) - 0.5) * PI * r / 64.0;
  float halfBar = 0.3 * PI * r / 64.0;
  float bar = smoothstep(halfBar + uPixel * 0.6, halfBar - uPixel * 0.6, across);
  float tip = base + 0.012 + rise(level);
  float up = (r - base) / max(tip - base, 1e-3);
  float body = smoothstep(base - uPixel, base + uPixel, r) * smoothstep(tip + uPixel, tip - uPixel, r);
  light = max(light, bar * body * (0.34 + 0.75 * up * up * (0.4 + 0.6 * level)));
  // Shorter reflection toward the core.
  float inner = base - 0.02 - rise(level) * uThickness * 1.1;
  float down = smoothstep(inner - uPixel, inner + uPixel, r) * smoothstep(base - 0.016 + uPixel, base - 0.016 - uPixel, r);
  light = max(light, bar * down * (0.1 + 0.32 * level));
  light = max(light, smoothstep(0.006 + uPixel, 0.0, abs(r - base + 0.007)) * (0.45 + 0.4 * uLoud));

  // The bars' outline from moments ago, drifting outward as thin contours.
  float reachable = step(base, r);
  float contour = base + 0.02 + rise(max(levelAt(bin - 0.5, 0.0), 0.5 * (levelAt(bin - 1.5, 0.0) + levelAt(bin + 0.5, 0.0))));
  for (int i = 1; i <= 4; i++) {
    float age = float(i) * 0.2;
    // Later contours are smoother, so they nest instead of tangling.
    float blur = 1.4 + float(i) * 0.6;
    float past = 0.4 * levelAt(bin - 0.5, age) + 0.3 * levelAt(bin - 0.5 - blur, age) + 0.3 * levelAt(bin - 0.5 + blur, age);
    // Each contour stays outside the one before it, so they never cross.
    contour = max(contour, base + 0.02 + rise(past)) + 0.018 + 0.045 * uBurst;
    float slope = max(1.0, fwidth(contour) / uPixel);
    float line = smoothstep(max(uPixel * 1.4, 0.0065) * slope, 0.0, abs(r - contour));
    light = max(light, reachable * line * (0.66 - float(i) * 0.12) * (0.35 + 0.65 * smoothstep(0.02, 0.4, past)));
  }

  // Core: a lit, slowly churning sphere rather than a flat white disc.
  float size = base * (0.4 + 0.13 * uBass);
  float s = r / size;
  if (s < 1.0) {
    float bulge = sqrt(1.0 - s * s);
    vec2 skin = vPos / size / (0.6 + bulge * 0.7);
    float churn = fbm(skin * 2.4 + vec2(uTime * 0.16, uSeed) + 1.6 * fbm(skin * 2.0 - uTime * 0.11 + uSeed));
    float veins = pow(1.0 - abs(churn * 2.0 - 1.0), 7.0);
    float sphere = 0.05 + 0.14 * bulge + 0.95 * veins * (0.55 + 0.45 * uBass) + 0.3 * pow(s, 5.0);
    light = max(light, sphere * smoothstep(1.0, 1.0 - 2.0 * uPixel / size, s) * (0.7 + 0.3 * uLoud));
  }
  light = max(light, 0.4 * exp(-max(s - 1.0, 0.0) * 4.5) * smoothstep(0.94, 0.98, s) * (0.35 + 0.65 * uBass));

  gl_FragColor = vec4(vec3(light * uLight), 1.0);
}
`;

const DUST_VERTEX = /* glsl */ `
${COMMON_GLSL}
uniform float uSize;
uniform float uDust;
uniform float uTravel;
attribute vec4 aSeed;
varying float vAlpha;

void main() {
  // Sparks leave the tip of a bar and carry its past level outward.
  float life = fract(aSeed.z + uTravel * (0.35 + 0.4 * aSeed.w));
  float bin = aSeed.x * 64.0;
  float level = levelAt(floor(bin), life * 0.9);
  float side = aSeed.y < 0.5 ? -1.0 : 1.0;
  float angle = -PI * 0.5 + side * aSeed.x * PI - uAngle;
  float own = fract(aSeed.y * 2.0);
  float radius = baseRing() + rise(level) * (0.9 + 0.2 * own) + life * (0.12 + own * 0.5) * (0.3 + level);
  float light = level * level * (1.0 - life) * smoothstep(0.0, 0.08, life);
  float size = uSize * (0.6 + 0.8 * own);
  float drawn = max(size, 1.2);
  gl_PointSize = drawn;
  vAlpha = light * uDust * uLight * (size / drawn) * (size / drawn);
  gl_Position = vec4(vec2(cos(angle), sin(angle)) * radius * uFit, 0.0, 1.0);
}
`;

export class SpectralHaloInstance {
  private readonly phase = new PhaseIntegrator();
  private readonly scene = new THREE.Scene();
  private readonly trail: TrailBuffer;
  private readonly history = new SpectrumHistory();
  private readonly uniforms;
  private readonly halo: THREE.Mesh;
  private readonly dustMaterial: THREE.ShaderMaterial;
  private dust: THREE.Points | null = null;
  private dustCount = 0;

  constructor(
    private readonly seed: number,
    width: number,
    height: number,
  ) {
    this.trail = new TrailBuffer(width, height);
    this.uniforms = {
      uTime: { value: 0 },
      uFit: { value: this.trail.fit },
      uPixel: { value: 0.004 },
      uAngle: { value: 0 },
      uTravel: { value: 0 },
      uRadius: { value: 0.6 },
      uThickness: { value: 0.3 },
      uBurst: { value: 0.4 },
      uLight: { value: 1 },
      uLoud: { value: 0 },
      uBass: { value: 0 },
      uSeed: { value: (seed % 997) * 0.37 },
      uHistory: { value: this.history.texture },
      uSize: { value: 1 },
      uDust: { value: 1 },
    };
    this.halo = fullscreenLayer(this.uniforms, HALO_FRAGMENT);
    this.scene.add(this.halo);
    this.dustMaterial = layerMaterial("add", this.uniforms, DUST_VERTEX, DUST_FRAGMENT);
  }

  setSize(width: number, height: number): void {
    this.trail.setSize(width, height);
  }

  get texture(): THREE.Texture {
    return this.trail.texture;
  }

  private rebuildDust(count: number): void {
    if (this.dust) {
      this.scene.remove(this.dust);
      this.dust.geometry.dispose();
    }
    this.dust = new THREE.Points(seededDust(count, this.seed), this.dustMaterial);
    this.dust.frustumCulled = false;
    this.dust.renderOrder = 1;
    this.scene.add(this.dust);
    this.dustCount = count;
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
    const count = Math.round(param("count"));
    if (count !== this.dustCount) this.rebuildDust(count);
    this.history.update(spectrum, timelineTime);

    const gates = radialFamilyGates(features, timelineTime, param("reactivity"));
    const clipTime = timelineTime - clip.start;
    const u = this.uniforms;
    u.uTime.value = clipTime;
    u.uPixel.value = 2 / this.trail.shortSide;
    u.uTravel.value = clipTime;
    // Seeds pick whether lows sit at the bottom or the top, slightly tilted.
    u.uAngle.value =
      (this.seed % 2) * Math.PI + ((this.seed % 101) / 100 - 0.5) * 0.5 +
      this.phase.at(clip, timelineTime, features, ["spin", "reactivity"], (t) => {
        const motion = radialFamilyGates(features, t, resolveParam(clip, "reactivity", t, features)).motion;
        return resolveParam(clip, "spin", t, features) * (0.3 + motion * 0.3);
      });
    u.uRadius.value = param("radius");
    u.uThickness.value = param("thickness");
    u.uBurst.value = param("burst");
    u.uLoud.value = smoothLoudness(features, timelineTime);
    let bass = 0;
    for (let i = 0; i < 3; i++) bass += features("bass", timelineTime - i * 0.035) / 3;
    u.uBass.value = bass;
    u.uSize.value = (param("size") * 2.2 * this.trail.shortSide) / 540;
    const brightness = param("brightness");
    u.uLight.value = brightness * (0.75 + brightness * 0.5) * (0.85 + 0.15 * gates.brightness);

    const decay = trailDecay(param("trail"), dt);
    u.uDust.value = Math.max(0.12, 1 - decay) * Math.min(1.5, Math.sqrt(24000 / count)) * 1.8;
    this.trail.render(renderer, this.scene, decay);
  }

  reset(renderer: THREE.WebGLRenderer): void {
    this.trail.reset(renderer);
  }

  dispose(): void {
    this.halo.geometry.dispose();
    (this.halo.material as THREE.Material).dispose();
    this.dust?.geometry.dispose();
    this.dustMaterial.dispose();
    this.history.dispose();
    this.trail.dispose();
  }
}
