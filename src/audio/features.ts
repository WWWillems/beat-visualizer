import type { AudioAnalysis } from "@/audio/analysisTypes";
import type { FeatureSampler } from "@/model/evaluate";
import type { BeatGrid, ModulationSource } from "@/model/types";

export const SPECTRAL_BIN_COUNT = 64;
export type SpectralSampler = (time: number, target?: Float32Array) => Float32Array;

/** Pulses start rising this long before their event and peak exactly on it. */
const PULSE_ATTACK = 0.06;
/**
 * Release time constants, seconds; a pulse falls to half after 1.7 of them.
 * Transients stay snappier than the grid, and a bar rings through its first
 * beat or two.
 */
const ONSET_RELEASE = 0.05;
const BEAT_RELEASE = 0.075;
const BAR_RELEASE = 0.18;
const BEATS_PER_BAR = 4;

function sampleArray(values: Float32Array, featureRate: number, time: number): number {
  if (values.length === 0 || time < 0) return 0;
  const position = time * featureRate;
  const index = Math.floor(position);
  if (index >= values.length - 1) return values[values.length - 1] ?? 0;
  const frac = position - index;
  return values[index] * (1 - frac) + values[index + 1] * frac;
}

/** S-curve from 0 to 1 over the attack that ends on the event. */
function attack(timeUntil: number): number {
  if (timeUntil >= PULSE_ATTACK) return 0;
  const t = 1 - timeUntil / PULSE_ATTACK;
  return t * t * (3 - 2 * t);
}

/** Falls from 1 with a flat top, so the peak spans a frame at 30 FPS. */
function release(timeSince: number, timeConstant: number): number {
  const t = timeSince / timeConstant;
  return (1 + t) * Math.exp(-t);
}

/**
 * Level between two events: what is left of the last pulse plus the attack of
 * the next, combined as 1 - (1 - a)(1 - b). That never exceeds 1 and equals 1
 * at both events, so overlapping pulses always join without a jump.
 */
function pulse(timeSince: number, timeUntil: number, timeConstant: number): number {
  const falling = release(timeSince, timeConstant);
  return falling + (1 - falling) * attack(timeUntil);
}

/**
 * Pulse on every grid beat, or on every bar's first beat. Derived purely from
 * (time, grid), so it is deterministic.
 *
 * An offset within the first bar only says where the bar starts, so the beats
 * before it pulse too. A later offset marks where the beat comes in.
 */
function gridPulse(
  grid: BeatGrid | null,
  time: number,
  beatsPerPulse: number,
  releaseTime: number,
): number {
  if (!grid || grid.bpm <= 0) return 0;
  const beat = 60 / grid.bpm;
  const period = beat * beatsPerPulse;
  const position = (time - grid.offset) / period;
  const index = Math.floor(position);
  const pickupBeats = grid.offset < beat * BEATS_PER_BAR ? Math.floor(grid.offset / beat) : 0;
  const firstIndex = -Math.floor(pickupBeats / beatsPerPulse);
  if (index < firstIndex - 1) return 0;
  const timeUntil = (index + 1 - position) * period;
  if (index < firstIndex) return attack(timeUntil);
  return pulse((position - index) * period, timeUntil, releaseTime);
}

/** Number of onsets at or before `time` (binary search in sorted onsets). */
function countOnsetsUntil(onsets: number[], time: number): number {
  let low = 0;
  let high = onsets.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (onsets[mid] <= time) low = mid + 1;
    else high = mid;
  }
  return low;
}

function onsetPulse(analysis: AudioAnalysis | null, time: number): number {
  if (!analysis || time < 0) return 0;
  const { onsets } = analysis;
  const next = countOnsetsUntil(onsets, time);
  const timeSince = next > 0 ? time - onsets[next - 1] : Infinity;
  const timeUntil = next < onsets.length ? onsets[next] - time : Infinity;
  return timeSince === Infinity ? attack(timeUntil) : pulse(timeSince, timeUntil, ONSET_RELEASE);
}

const samplerCache = new WeakMap<object, { bpm?: number; offset?: number; sampler: FeatureSampler }>();
const NO_ANALYSIS = {};

/**
 * Builds the deterministic feature sampler used by both preview and export.
 * Equal inputs return the same instance, because renderers key caches of
 * integrated motion (see `PhaseIntegrator`) on sampler identity.
 */
export function createFeatureSampler(
  analysis: AudioAnalysis | null,
  beatGrid: BeatGrid | null,
): FeatureSampler {
  const cacheKey = analysis ?? NO_ANALYSIS;
  const cached = samplerCache.get(cacheKey);
  if (cached && cached.bpm === beatGrid?.bpm && cached.offset === beatGrid?.offset) {
    return cached.sampler;
  }
  const sampler = buildFeatureSampler(analysis, beatGrid);
  samplerCache.set(cacheKey, { bpm: beatGrid?.bpm, offset: beatGrid?.offset, sampler });
  return sampler;
}

function buildFeatureSampler(
  analysis: AudioAnalysis | null,
  beatGrid: BeatGrid | null,
): FeatureSampler {
  return (source: ModulationSource, time: number): number => {
    switch (source) {
      case "rms":
        return analysis ? sampleArray(analysis.rms, analysis.featureRate, time) : 0;
      case "bass":
        return analysis ? sampleArray(analysis.bass, analysis.featureRate, time) : 0;
      case "mid":
        return analysis ? sampleArray(analysis.mid, analysis.featureRate, time) : 0;
      case "high":
        return analysis ? sampleArray(analysis.high, analysis.featureRate, time) : 0;
      case "beat":
        return gridPulse(beatGrid, time, 1, BEAT_RELEASE);
      case "onset":
        return onsetPulse(analysis, time);
      case "bar":
        return gridPulse(beatGrid, time, BEATS_PER_BAR, BAR_RELEASE);
      case "section":
        return analysis ? sampleArray(analysis.section, analysis.featureRate, time) : 0;
      default: {
        const exhaustive: never = source;
        throw new Error(`Unhandled modulation source: ${String(exhaustive)}`);
      }
    }
  };
}

export function createSpectralSampler(analysis: AudioAnalysis | null): SpectralSampler {
  const fallback = new Float32Array(SPECTRAL_BIN_COUNT);

  return (time: number, target = new Float32Array(SPECTRAL_BIN_COUNT)) => {
    if (!analysis || analysis.spectrum.length === 0 || analysis.spectralBins <= 0 || time < 0) {
      target.set(fallback);
      return target;
    }

    const bins = analysis.spectralBins;
    const frameCount = Math.floor(analysis.spectrum.length / bins);
    if (frameCount === 0) {
      target.set(fallback);
      return target;
    }

    const position = time * analysis.featureRate;
    const index = Math.floor(position);
    const clampedIndex = Math.max(0, Math.min(frameCount - 1, index));
    const nextIndex = Math.min(frameCount - 1, clampedIndex + 1);
    const frac = Math.max(0, Math.min(1, position - clampedIndex));
    for (let bin = 0; bin < SPECTRAL_BIN_COUNT; bin++) {
      const sourceBin = Math.min(bins - 1, Math.floor((bin / SPECTRAL_BIN_COUNT) * bins));
      const a = analysis.spectrum[clampedIndex * bins + sourceBin] ?? 0;
      const b = analysis.spectrum[nextIndex * bins + sourceBin] ?? a;
      target[bin] = a * (1 - frac) + b * frac;
    }
    return target;
  };
}
