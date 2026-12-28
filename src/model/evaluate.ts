import type { EasingMode, Keyframe, Modulation, ModulationSource, VisualClip } from "@/model/types";

/**
 * Samples one audio analysis feature at an absolute timeline time.
 * Implementations must be pure with respect to time so preview and export
 * stay deterministic.
 */
export type FeatureSampler = (source: ModulationSource, time: number) => number;

export const ZERO_FEATURES: FeatureSampler = () => 0;

function applyEasing(mode: EasingMode, t: number): number {
  switch (mode) {
    case "linear":
      return t;
    case "step":
      return 0;
    case "smooth":
      return t * t * (3 - 2 * t);
    default: {
      const exhaustive: never = mode;
      throw new Error(`Unhandled easing mode: ${String(exhaustive)}`);
    }
  }
}

/** Evaluates a sorted keyframe lane at clip-local time. */
export function evaluateKeyframes(keyframes: Keyframe[], time: number, fallback: number): number {
  if (keyframes.length === 0) return fallback;
  if (time <= keyframes[0].time) return keyframes[0].value;
  const last = keyframes[keyframes.length - 1];
  if (time >= last.time) return last.value;

  for (let i = 0; i < keyframes.length - 1; i++) {
    const a = keyframes[i];
    const b = keyframes[i + 1];
    if (time >= a.time && time < b.time) {
      const span = b.time - a.time;
      const t = span > 0 ? (time - a.time) / span : 0;
      const eased = applyEasing(b.easing, t);
      return a.value + (b.value - a.value) * eased;
    }
  }
  return last.value;
}

/** Averaging window in seconds at smoothing = 1; scales with smoothing. */
const MAX_SMOOTHING_WINDOW = 1;
/** Part of the window ahead of the current time, see `smoothFeature`. */
const LOOKAHEAD = 1 / 3;
/** Close enough together that a pulse's attack can't show as separate steps. */
const MAX_TAP_SPACING = 0.02;
const MIN_TAPS = 5;

/** Normalized Hann weights per tap count; tap counts are few and small. */
const tapWeights = new Map<number, Float64Array>();

function hannWeights(taps: number): Float64Array {
  const cached = tapWeights.get(taps);
  if (cached) return cached;
  // Hann samples at bin centres sum to exactly taps / 2.
  const weights = Float64Array.from(
    { length: taps },
    (_, i) => (1 - Math.cos((2 * Math.PI * (i + 0.5)) / taps)) / taps,
  );
  tapWeights.set(taps, weights);
  return weights;
}

/**
 * Weighted average of a feature around `time`: stateless, so any time can be
 * evaluated in any order. The bell-shaped (Hann) window fades every sample in
 * and out, so nothing enters or leaves the average abruptly.
 *
 * Analysis is offline, so a third of the window can lie in the future. That
 * keeps smoothed motion within a few frames of the music; a window entirely
 * in the past would lag by half its length.
 */
function smoothFeature(
  features: FeatureSampler,
  source: ModulationSource,
  time: number,
  smoothing: number,
): number {
  const window = Math.min(1, smoothing) * MAX_SMOOTHING_WINDOW;
  const weights = hannWeights(Math.max(MIN_TAPS, Math.ceil(window / MAX_TAP_SPACING)));
  const spacing = window / weights.length;
  const newest = time + window * LOOKAHEAD - spacing / 2;
  let sum = 0;
  for (let i = 0; i < weights.length; i++) sum += weights[i] * features(source, newest - i * spacing);
  return sum;
}

function evaluateModulation(
  modulation: Modulation,
  timelineTime: number,
  features: FeatureSampler,
): number {
  const { source, smoothing, amount } = modulation;
  if (smoothing <= 0) return features(source, timelineTime) * amount;
  return smoothFeature(features, source, timelineTime, smoothing) * amount;
}

export interface ParamRange {
  min: number;
  max: number;
}

/**
 * Resolves a visual parameter's final value at an absolute timeline time:
 * keyframed base value plus the sum of all audio-reactive modulations,
 * clamped to the parameter range.
 */
export function evaluateParam(
  clip: VisualClip,
  param: string,
  timelineTime: number,
  range: ParamRange,
  fallback: number,
  features: FeatureSampler,
): number {
  const clipTime = timelineTime - clip.start;
  const base = evaluateKeyframes(clip.keyframes[param] ?? [], clipTime, clip.params[param] ?? fallback);
  let value = base;
  for (const modulation of clip.modulations) {
    if (modulation.param !== param) continue;
    value += evaluateModulation(modulation, timelineTime, features) * (range.max - range.min);
  }
  return Math.min(range.max, Math.max(range.min, value));
}
