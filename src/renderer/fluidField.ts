import type { FeatureSampler } from "@/model/evaluate";
import type { VisualClip } from "@/model/types";
import { FullscreenPreset, NOISE_GLSL, SEED_GLSL, SPECTRUM_GLSL } from "@/renderer/fullscreenPreset";
import { flowFamilyGates } from "@/renderer/renderDynamics";

const FRAGMENT_SHADER = /* glsl */ `
uniform float uTime;
uniform vec2 uResolution;
uniform sampler2D uSpectrum;
uniform float uPhase;
uniform float uScale;
uniform float uWarp;
uniform float uContrast;
uniform float uBands;
uniform float uBright;
uniform float uBass;
varying vec2 vUv;

${NOISE_GLSL}
${SEED_GLSL}
${SPECTRUM_GLSL}

void main() {
  float aspect = uResolution.x / max(1.0, uResolution.y);
  vec2 uvc = (vUv - 0.5) * vec2(aspect, 1.0);
  // The seed picks another part of the noise and a slightly different zoom.
  vec2 p = seeded(uvc * uScale * mix(0.86, 1.16, uSeedTraits.y));
  float t = uPhase;

  // Iterated domain warp turns smooth fbm into flowing ink / smoke.
  vec2 q = vec2(fbm(p + vec2(0.0, t * 0.6)), fbm(p + vec2(5.2, 1.3) + vec2(t * 0.5, 0.0)));
  vec2 r = vec2(
    fbm(p + uWarp * q + vec2(1.7, 9.2)),
    fbm(p + uWarp * q + vec2(8.3, 2.8) - vec2(0.0, t * 0.4))
  );
  float v = fbm(p + uWarp * r + t * 0.1);

  // Ridged filaments: fold the field so mid-grey turns into bright veins
  // over dark gaps instead of uniform mush.
  float ridge = 1.0 - abs(v * 2.0 - 1.0);
  ridge = ridge * ridge;
  float field = mix(v, ridge, 0.72);

  // Optional horizontal stratification for the liquid-band look.
  float bandY = uvc.y + uvc.x * mix(-0.13, 0.13, uSeedTraits.z);
  float bandCount = mix(5.4, 7.6, uSeedTraits.w);
  float bands = 0.5 + 0.5 * sin((bandY * bandCount + v * 3.0 + t * 0.2) * 6.28318530718);
  field = mix(field, field * 0.42 + bands * ridge * 0.75, uBands);

  // Each ink density answers to its own frequency, so the spectrum lights
  // up along the flow lines rather than in screen-space columns.
  float spec = smoothSpectrum(uSpectrum, (v - 0.25) * 2.0);
  field += spec * 0.1 * (0.5 + uBass);

  // Subject-on-black: the warp field also displaces the mask so the blob
  // silhouette is organic, not a centered circle. With bands up, the mask
  // relaxes into a horizontal strip so the liquid reads as a wave band.
  vec2 blobP = rotate2d(uvc, uSeedTraits.z * 3.14159265);
  blobP *= vec2(mix(0.84, 1.0, uSeedTraits.w), mix(1.16, 1.0, uSeedTraits.w));
  vec2 maskP = mix(blobP, vec2(uvc.x, bandY), uBands) * vec2(mix(1.0, 0.4, uBands), mix(1.0, 1.65, uBands));
  float mask = 1.0 - smoothstep(0.18, 0.62, length(maskP + (q - 0.5) * 0.35));

  float lum = pow(clamp(field, 0.0, 1.0), uContrast) * mask;
  // Push the brightest cores past 1.0 so the bloom pass catches them.
  lum += pow(clamp(field, 0.0, 1.0), uContrast * 2.4) * mask * 0.9;
  lum *= uBright * (0.75 + uBass * 0.55);
  // Compress the hottest areas so loud passages keep detail instead of
  // merging into flat white.
  lum /= 1.0 + 0.4 * lum;
  gl_FragColor = vec4(vec3(lum), 1.0);
}
`;

export class FluidFieldInstance extends FullscreenPreset {
  constructor(seed: number, width: number, height: number) {
    super(
      FRAGMENT_SHADER,
      {
        uPhase: { value: 0 },
        uScale: { value: 2.2 },
        uWarp: { value: 1.4 },
        uContrast: { value: 1.8 },
        uBands: { value: 0 },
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
    const gates = flowFamilyGates(features, timelineTime, reactivity);
    const bass = features("bass", timelineTime);
    this.material.uniforms.uPhase.value = this.phase.at(
      clip,
      timelineTime,
      features,
      ["flow", "reactivity"],
      (t) => {
        const motion = flowFamilyGates(features, t, this.resolve(clip, "reactivity", t, features)).motion;
        return this.resolve(clip, "flow", t, features) * (0.7 + motion * 0.6);
      },
    );
    this.material.uniforms.uScale.value = this.resolve(clip, "scale", timelineTime, features);
    this.material.uniforms.uWarp.value = this.resolve(clip, "warp", timelineTime, features);
    this.material.uniforms.uContrast.value = this.resolve(clip, "contrast", timelineTime, features);
    this.material.uniforms.uBands.value = this.resolve(clip, "bands", timelineTime, features);
    this.material.uniforms.uBright.value =
      this.resolve(clip, "brightness", timelineTime, features) * gates.brightness;
    this.material.uniforms.uBass.value = bass;
  }
}
