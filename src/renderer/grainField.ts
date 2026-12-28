import type { FeatureSampler } from "@/model/evaluate";
import type { VisualClip } from "@/model/types";
import { FullscreenPreset, NOISE_GLSL, SEED_GLSL } from "@/renderer/fullscreenPreset";
import { particleFamilyGates } from "@/renderer/renderDynamics";

const FRAGMENT_SHADER = /* glsl */ `
uniform float uTime;
uniform vec2 uResolution;
uniform sampler2D uSpectrum;
uniform float uShape;
uniform float uSize;
uniform float uEdge;
uniform float uGrain;
uniform float uDensity;
uniform float uBright;
uniform float uBass;
varying vec2 vUv;

${NOISE_GLSL}
${SEED_GLSL}

// Film grain: one randomly placed, sized and lit speck per cell, redrawn for
// every value of 'frame'. Jittering the specks hides the cell lattice, and
// pixel-wide edges allow fractional cell sizes without a beat pattern.
float grainSpecks(vec2 px, float cellPx, float frame) {
  vec2 g = px / cellPx;
  vec2 cell = floor(g);
  vec2 f = g - cell;
  float lit = 0.0;
  for (int j = -1; j <= 1; j++) {
    for (int i = -1; i <= 1; i++) {
      vec2 o = vec2(float(i), float(j));
      vec3 h = hash33(vec3(cell + o + floor(uSeedOffset), frame));
      float d = length(o + h.xy - f);
      float radius = 0.3 + 0.38 * fract(h.z * 61.0);
      float coverage = clamp((radius - d) * cellPx + 0.5, 0.0, 1.0);
      lit = max(lit, h.z * coverage);
    }
  }
  return lit;
}

void main() {
  float aspect = uResolution.x / max(1.0, uResolution.y);
  // Every seed sizes, places and tilts the primitive differently. Narrow
  // frames shrink it and keep it centered, so it never leaves the picture.
  float size = uSize * mix(0.92, 1.08, fract(uSeedTraits.x * 13.0)) * min(1.0, aspect * 1.1);
  // Clearly tilted or exactly upright: a degree or two looks like a mistake.
  float lean = uSeedTraits.w * 2.0 - 1.0;
  float tilt = abs(lean) < 0.16 ? 0.0 : lean * 0.55;
  float room = clamp((aspect - 1.0) * 2.0, 0.0, 1.0);
  vec2 center = vec2(
    (uSeedTraits.y * 2.0 - 1.0) * 0.16 * room,
    (uSeedTraits.z - 0.5) * 0.08
  );
  vec2 p = (vUv - 0.5) * vec2(aspect, 1.0) - center;
  vec2 rp = rotate2d(p, tilt);

  vec2 q = abs(rp) - vec2(size);
  float dSquare = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0);
  float dRing = length(p) - size;
  float dist = mix(dSquare, dRing, step(0.5, uShape));
  float outline = 1.0 - smoothstep(0.0, uEdge, abs(dist));
  // A second, softer echo line just outside the primitive.
  float echo = (1.0 - smoothstep(0.0, uEdge * 6.0, abs(dist - uEdge * 8.0))) * 0.2;

  // Some seeds nest one or two thinner copies inside the primitive.
  float copies = floor(fract(uSeedTraits.x * 7.0) * 3.0);
  float gap = size * mix(0.2, 0.36, uSeedTraits.z);
  float inner = 0.0;
  for (int i = 1; i <= 2; i++) {
    float line = 1.0 - smoothstep(0.0, uEdge * 0.55, abs(dist + gap * float(i)));
    inner += line * step(float(i), copies) * (0.62 - float(i) * 0.17);
  }

  // Stepped to ~24 distinct frames/sec, so the static is a pure function of
  // time (deterministic preview/export). Sized relative to the frame height.
  float cellPx = max(1.0, uDensity * uResolution.y / 540.0);
  float gr = grainSpecks(vUv * uResolution, cellPx, floor(uTime * 24.0));

  // Grain is a fog hugging the primitive: dense near the shape, decaying to
  // black at the edges, with a drifting fbm cloud breaking up uniformity.
  // Gated by (1 - outline) so the fog never sits on the wire itself.
  float halo = exp(-max(0.0, abs(dist)) * 5.5);
  float cloudMask = fbm(seeded(p * 2.4) + vec2(uTime * 0.05, 0.0));
  cloudMask = smoothstep(0.22, 0.72, cloudMask);
  // The fog gathers on one side, picked by the seed.
  vec2 drift = rotate2d(vec2(1.0, 0.0), uSeedTraits.x * 6.28318530718);
  float gather = mix(0.45, 1.6, smoothstep(-0.55, 0.55, dot(p, drift)));
  float fog = halo * (0.25 + cloudMask * 0.95) * gather * (1.0 - outline);
  float grain = pow(gr, 1.8) * uGrain * 1.3 * fog * (0.8 + uBass * 0.7);

  // The outline overshoots 1.0 so bloom gives it a hot-wire glow.
  echo *= (0.35 + gr * (0.4 + cloudMask * 0.8)) * mix(0.6, 1.0, gather);
  float lum = (outline * 2.4 + inner) * uBright + echo * uBright + grain;
  gl_FragColor = vec4(vec3(lum), 1.0);
}
`;

export class GrainFieldInstance extends FullscreenPreset {
  constructor(seed: number, width: number, height: number) {
    super(
      FRAGMENT_SHADER,
      {
        uShape: { value: 0 },
        uSize: { value: 0.46 },
        uEdge: { value: 0.03 },
        uGrain: { value: 0.55 },
        uDensity: { value: 1.6 },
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
    this.material.uniforms.uShape.value = this.resolve(clip, "shape", timelineTime, features);
    this.material.uniforms.uSize.value = this.resolve(clip, "size", timelineTime, features);
    this.material.uniforms.uEdge.value = this.resolve(clip, "edge", timelineTime, features);
    this.material.uniforms.uGrain.value =
      this.resolve(clip, "grain", timelineTime, features) * (0.7 + gates.accent * 0.5);
    this.material.uniforms.uDensity.value = this.resolve(clip, "density", timelineTime, features);
    this.material.uniforms.uBright.value =
      this.resolve(clip, "brightness", timelineTime, features) * gates.brightness;
    this.material.uniforms.uBass.value = features("bass", timelineTime);
  }
}
