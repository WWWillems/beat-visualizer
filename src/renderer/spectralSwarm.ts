import * as THREE from "three";
import type { SpectralSampler } from "@/audio/features";
import type { FeatureSampler } from "@/model/evaluate";
import type { VisualClip } from "@/model/types";
import { PhaseIntegrator } from "@/renderer/phase";
import {
  DUST_FRAGMENT,
  TrailBuffer,
  layerMaterial,
  resolveParam,
  seededDust,
  trailDecay,
} from "@/renderer/radialBurst";
import { particleFamilyGates } from "@/renderer/renderDynamics";
import { HISTORY_GLSL, SpectrumHistory } from "@/renderer/spectralHalo";

const STREAMS = 72;

/**
 * A flock flying around a long axis. Position along the axis is frequency
 * (lows at the heart, highs at both wing tips) and the flock's girth there is
 * that frequency's level, so the silhouette is the mirrored spectrum. Most
 * particles follow shared helical streams, which reads as flying together.
 */
const SWARM_VERTEX = /* glsl */ `
#define TAU 6.28318530718
uniform float uTime;
uniform vec2 uFit;
uniform float uHalfLength;
uniform vec2 uAxis;
uniform float uSpread;
uniform float uPhase;
uniform float uSize;
uniform float uLight;
uniform float uDust;
uniform float uSeed;
attribute vec4 aSeed;
varying float vAlpha;
${HISTORY_GLSL}

float hash11(float p) {
  p = fract(p * 0.1031);
  p *= p + 33.33;
  return fract(p * (p + p));
}

void main() {
  float stream = floor(aSeed.x * ${STREAMS}.0);
  float member = fract(aSeed.x * ${STREAMS}.0);
  float h1 = hash11(stream + uSeed);
  float h2 = hash11(stream * 1.7 + uSeed + 11.0);
  float h3 = hash11(stream * 2.3 + uSeed + 29.0);
  float loner = step(0.7, member);

  // Fly along the axis, both ways, looping at the wing tips.
  float heading = h1 < 0.5 ? -1.0 : 1.0;
  float along = fract(aSeed.y + uPhase * heading * (0.025 + 0.05 * h2)) * 2.0 - 1.0;
  float bin = pow(abs(along), 1.15) * 56.0;
  float shell = mix(0.2 + 0.8 * sqrt(h3), sqrt(aSeed.w), loner);
  // Outer birds react later: a hit ripples out from the heart of the flock.
  float lag = 0.02 + shell * 0.12;
  float level = 0.5 * levelAt(bin, lag) + 0.25 * levelAt(bin - 1.5, lag) + 0.25 * levelAt(bin + 1.5, lag);

  float taper = 1.0 - pow(abs(along), 4.0);
  float girth = uSpread * (0.13 + 0.56 * pow(level, 0.9)) * (0.12 + 0.88 * taper);
  float angle = h2 * TAU + along * (2.5 + 5.0 * h3) * heading + uPhase * (0.35 + 0.5 * h1);
  angle += loner * aSeed.z * TAU + (1.0 - loner) * (aSeed.z - 0.5) * 0.2;
  float distanceOut = shell + (aSeed.w - 0.5) * 0.07 * (1.0 - loner);
  distanceOut += 0.09 * sin(along * 9.0 + uTime * 0.9 + h1 * TAU);

  // The spine itself sways, more toward the tips.
  float sway = (0.1 * sin(along * 2.6 + uTime * 0.45 + uSeed) + 0.05 * sin(along * 5.5 - uTime * 0.7 + uSeed * 2.0)) * uSpread;
  float side = cos(angle) * distanceOut * girth + sway;
  float depth = sin(angle) * distanceOut;
  float near = 1.0 + depth * 0.22;
  vec2 local = vec2(along * uHalfLength * (0.94 + 0.06 * near), side * near);
  vec2 pos = uAxis * local.x + vec2(-uAxis.y, uAxis.x) * local.y;

  float size = uSize * (0.7 + 0.6 * aSeed.w) * near * (0.85 + 0.5 * level);
  float drawn = max(size, 1.2);
  gl_PointSize = drawn;
  float lit = (0.35 + 0.65 * smoothstep(-1.0, 1.0, depth)) * (0.5 + 1.5 * level) * smoothstep(0.0, 0.75, taper) * mix(1.25, 0.55, loner);
  vAlpha = lit * uLight * uDust * (size / drawn) * (size / drawn);
  gl_Position = vec4(pos * uFit, 0.0, 1.0);
}
`;

export class SpectralSwarmInstance {
  private readonly phase = new PhaseIntegrator();
  private readonly scene = new THREE.Scene();
  private readonly trail: TrailBuffer;
  private readonly history = new SpectrumHistory();
  private readonly uniforms;
  private readonly material: THREE.ShaderMaterial;
  private points: THREE.Points | null = null;
  private currentCount = 0;

  constructor(
    private readonly seed: number,
    width: number,
    height: number,
  ) {
    this.trail = new TrailBuffer(width, height);
    this.uniforms = {
      uTime: { value: 0 },
      uFit: { value: this.trail.fit },
      uHalfLength: { value: 1 },
      uAxis: { value: new THREE.Vector2(1, 0) },
      uSpread: { value: 1 },
      uPhase: { value: 0 },
      uSize: { value: 1 },
      uLight: { value: 1 },
      uDust: { value: 1 },
      uSeed: { value: (seed % 997) * 0.37 },
      uHistory: { value: this.history.texture },
    };
    this.material = layerMaterial("add", this.uniforms, SWARM_VERTEX, DUST_FRAGMENT);
    this.layOut();
  }

  setSize(width: number, height: number): void {
    this.trail.setSize(width, height);
    this.layOut();
  }

  /** Stretches the flock along the frame's long side, tilted by the seed. */
  private layOut(): void {
    const { x, y } = this.trail.fit;
    const tilt = ((this.seed % 89) / 88 - 0.5) * 0.5;
    this.uniforms.uAxis.value.set(Math.cos(tilt), Math.sin(tilt));
    if (y < x) this.uniforms.uAxis.value.set(-Math.sin(tilt), Math.cos(tilt));
    this.uniforms.uHalfLength.value = 0.86 / Math.min(x, y);
  }

  get texture(): THREE.Texture {
    return this.trail.texture;
  }

  private rebuildGeometry(count: number): void {
    if (this.points) {
      this.scene.remove(this.points);
      this.points.geometry.dispose();
    }
    this.points = new THREE.Points(seededDust(count, this.seed), this.material);
    this.points.frustumCulled = false;
    this.scene.add(this.points);
    this.currentCount = count;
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
    if (count !== this.currentCount) this.rebuildGeometry(count);
    this.history.update(spectrum, timelineTime);

    const gates = particleFamilyGates(features, timelineTime, param("reactivity"));
    const u = this.uniforms;
    u.uTime.value = timelineTime - clip.start;
    u.uSpread.value = param("spread");
    u.uPhase.value = this.phase.at(
      clip,
      timelineTime,
      features,
      ["speed", "reactivity"],
      (t) => {
        const motion = particleFamilyGates(features, t, resolveParam(clip, "reactivity", t, features)).motion;
        return resolveParam(clip, "speed", t, features) * (0.5 + 0.9 * motion);
      },
    );
    u.uSize.value = (param("size") * 2.4 * this.trail.shortSide) / 540;
    const brightness = param("brightness");
    u.uLight.value = brightness * (0.75 + brightness * 0.5) * (0.75 + 0.25 * gates.brightness);

    const decay = trailDecay(param("trail"), dt);
    u.uDust.value = Math.max(0.12, 1 - decay) * Math.min(1.5, Math.sqrt(40000 / count)) * 0.68;
    this.trail.render(renderer, this.scene, decay);
  }

  reset(renderer: THREE.WebGLRenderer): void {
    this.trail.reset(renderer);
  }

  dispose(): void {
    this.points?.geometry.dispose();
    this.material.dispose();
    this.history.dispose();
    this.trail.dispose();
  }
}
