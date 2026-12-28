import type { FeatureSampler } from "@/model/evaluate";
import type { VisualClip } from "@/model/types";
import { FullscreenPreset, NOISE_GLSL, SEED_GLSL, SPECTRUM_GLSL } from "@/renderer/fullscreenPreset";
import { particleFamilyGates } from "@/renderer/renderDynamics";

const FRAGMENT_SHADER = /* glsl */ `
uniform float uTime;
uniform vec2 uResolution;
uniform sampler2D uSpectrum;
uniform float uScale;
uniform float uCells;
uniform float uPhase;
uniform float uContrast;
uniform float uFalloff;
uniform float uBright;
uniform float uBass;
varying vec2 vUv;

${NOISE_GLSL}
${SEED_GLSL}
${SPECTRUM_GLSL}

float worley(vec2 p) {
  vec2 n = floor(p);
  vec2 f = fract(p);
  float md = 1.0;
  for (int j = -1; j <= 1; j++) {
    for (int i = -1; i <= 1; i++) {
      vec2 g = vec2(float(i), float(j));
      vec2 o = vec2(hash21(n + g), hash21(n + g + vec2(31.0, 17.0)));
      vec2 r = g + o - f;
      md = min(md, dot(r, r));
    }
  }
  return sqrt(md);
}

void main() {
  float aspect = uResolution.x / max(1.0, uResolution.y);
  vec2 p = (vUv - 0.5) * vec2(aspect, 1.0);
  vec2 sp = seeded(p * uScale * mix(0.88, 1.14, uSeedTraits.y)) + uPhase * vec2(0.1, 0.07);

  // Sharpened cells: pow deepens the gaps between worley knots so the
  // cluster reads as distinct cores instead of soft bokeh blobs.
  float w = pow(1.0 - worley(sp), 1.7);

  // Plasma: a warped field folded twice into sharp filaments of two sizes
  // over a dim body, so the cloud has arcs and voids instead of haze.
  vec2 warp = vec2(fbm(sp * 0.55 + uPhase * 0.05), fbm(sp * 0.55 + vec2(5.2, 1.3) - uPhase * 0.06));
  vec2 wp = sp * 0.7 + (warp - 0.5) * 3.4;
  float body = fbm(wp);
  float arc = 1.0 - abs(body * 2.0 - 0.96);
  float fine = 1.0 - abs(fbm(wp * 2.3 + vec2(3.1, 8.4)) * 2.0 - 0.96);
  float cloud = body * 0.34 + pow(arc, 7.0) * 0.62 + pow(fine, 9.0) * (0.12 + body * 0.5);
  // Wispy detail: ridged fine fbm modulates the cells so they read as
  // filamented gas rather than uniform blobs.
  float wisp = 1.0 - abs(fbm(sp * 1.7 - uPhase * 0.04) * 2.0 - 1.0);
  float field = mix(cloud, w * (0.3 + wisp * 1.05), uCells);

  // Bass sits in the core and highs at the rim, bent along the cloud.
  float spec = smoothSpectrum(uSpectrum, length(p) + (warp.x - 0.5) * 0.7);
  field += spec * mix(0.12, 0.3 * field, 1.0 - uCells);

  // Cluster silhouette: an fbm-broken radial mask keeps the nebula an
  // asymmetric subject on black instead of a wall-to-wall texture.
  // The seed also stretches it into a differently oriented ellipse.
  float stretch = mix(0.82, 1.0, uSeedTraits.w);
  float radius = length(rotate2d(p, uSeedTraits.z * 3.14159265) * vec2(stretch, 1.0 / stretch));
  float edge = fbm(seeded(p * 2.3) + vec2(7.7, 3.1));
  float mask = 1.0 - smoothstep(0.12, 0.78, radius + (edge - 0.5) * 0.5);
  mask = mix(1.0 - smoothstep(0.2, 0.95, radius), mask, uFalloff);

  // Mask before the contrast curve so the rim decays into wisps instead of
  // clamped-bright blobs that ignore the falloff.
  float shaped = clamp(field * mask, 0.0, 1.0);
  float base = pow(shaped, uContrast);
  // Hot cores overshoot 1.0 so bloom picks them up.
  float core = pow(shaped, uContrast * 3.0) * 1.1;
  float lum = (base + core) * uBright * (0.8 + uBass * 0.45);
  gl_FragColor = vec4(vec3(lum), 1.0);
}
`;

export class NebulaInstance extends FullscreenPreset {
  constructor(seed: number, width: number, height: number) {
    super(
      FRAGMENT_SHADER,
      {
        uScale: { value: 3.5 },
        uCells: { value: 0.6 },
        uPhase: { value: 0 },
        uContrast: { value: 2.0 },
        uFalloff: { value: 0.5 },
        uBright: { value: 0.85 },
        uBass: { value: 0 },
      },
      seed,
      width,
      height,
    );
  }

  protected updateUniforms(
    clip: VisualClip,
    _clipTime: number,
    timelineTime: number,
    features: FeatureSampler,
  ): void {
    const reactivity = this.resolve(clip, "reactivity", timelineTime, features);
    const gates = particleFamilyGates(features, timelineTime, reactivity);
    this.material.uniforms.uScale.value = this.resolve(clip, "scale", timelineTime, features);
    this.material.uniforms.uCells.value = this.resolve(clip, "cells", timelineTime, features);
    this.material.uniforms.uPhase.value = this.phase.at(
      clip,
      timelineTime,
      features,
      ["drift", "reactivity"],
      (t) => {
        const motion = particleFamilyGates(features, t, this.resolve(clip, "reactivity", t, features)).motion;
        return this.resolve(clip, "drift", t, features) * (0.6 + motion * 0.7);
      },
    );
    this.material.uniforms.uContrast.value = this.resolve(clip, "contrast", timelineTime, features);
    this.material.uniforms.uFalloff.value = this.resolve(clip, "falloff", timelineTime, features);
    this.material.uniforms.uBright.value =
      this.resolve(clip, "brightness", timelineTime, features) * gates.brightness;
    this.material.uniforms.uBass.value = features("bass", timelineTime);
  }
}
