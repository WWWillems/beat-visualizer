import { describe, expect, it } from "vitest";
import type { AudioAnalysis } from "@/audio/analysisTypes";
import { createFeatureSampler, createSpectralSampler, SPECTRAL_BIN_COUNT } from "@/audio/features";

function analysis(overrides: Partial<AudioAnalysis> = {}): AudioAnalysis {
  return {
    sampleRate: 44100,
    duration: 2,
    featureRate: 10,
    spectrum: new Float32Array(3 * SPECTRAL_BIN_COUNT),
    spectralBins: SPECTRAL_BIN_COUNT,
    rms: new Float32Array([0, 0.5, 1]),
    bass: new Float32Array([0, 0, 0]),
    mid: new Float32Array([0, 0, 0]),
    high: new Float32Array([0, 0, 0]),
    section: new Float32Array([0.2, 0.4, 0.8]),
    onsets: [0.25, 1],
    bpm: 120,
    beatOffset: 0,
    waveform: new Float32Array(),
    waveformBuckets: 0,
    ...overrides,
  };
}

describe("createFeatureSampler", () => {
  it("samples continuous analysis features by interpolation", () => {
    const features = createFeatureSampler(analysis(), null);

    expect(features("rms", 0.15)).toBeCloseTo(0.75);
  });

  it("keeps beat pulses derived from the editable beat grid", () => {
    const features = createFeatureSampler(analysis({ onsets: [0.3] }), { bpm: 60, offset: 0.1 });

    expect(features("beat", 0.1)).toBeCloseTo(1);
    expect(features("beat", 0.3)).toBeLessThan(1);
    expect(features("onset", 0.3)).toBeCloseTo(1);
  });

  it("returns an onset pulse from detected transient times", () => {
    const features = createFeatureSampler(analysis(), null);

    expect(features("onset", 0.18)).toBe(0);
    expect(features("onset", 0.25)).toBeCloseTo(1);
    expect(features("onset", 0.6)).toBeLessThan(0.01);
  });

  it("samples the section curve, not the loudness", () => {
    expect(createFeatureSampler(analysis(), null)("section", 0.1)).toBeCloseTo(0.4);
  });

  it.each(["beat", "bar", "onset"] as const)("shapes %s with a short attack and longer release", (source) => {
    const features = createFeatureSampler(analysis({ onsets: [4] }), { bpm: 60, offset: 4 });
    expect(features(source, 4)).toBeCloseTo(1);
    const half = (direction: number) => {
      let distance = 0;
      while (features(source, 4 + direction * distance) > 0.5) distance += 0.001;
      return distance;
    };
    expect(half(-1)).toBeLessThan(0.04);
    expect(half(1)).toBeGreaterThan(half(-1) * 2);
  });

  it("never jumps, even where pulses overlap", () => {
    const features = createFeatureSampler(analysis({ onsets: [0.5, 0.6, 0.63, 0.75, 1.4] }), {
      bpm: 180,
      offset: 0.5,
    });
    const step = 0.0005;
    for (const source of ["beat", "bar", "onset"] as const) {
      for (let time = 0; time < 3; time += step) {
        const value = features(source, time);
        expect(value).toBeLessThanOrEqual(1);
        // Steepest slope of the attack: 1.5 per 0.06 s.
        expect(Math.abs(features(source, time + step) - value)).toBeLessThan(0.0135);
      }
    }
  });

  it("pulses on the pickup beats before a first-bar downbeat, but not on a bar there", () => {
    const features = createFeatureSampler(null, { bpm: 60, offset: 2.5 });
    expect(features("beat", 0.5)).toBeCloseTo(1);
    expect(features("beat", 1.5)).toBeCloseTo(1);
    expect(features("bar", 1.5)).toBe(0);
    expect(features("bar", 2.5)).toBeCloseTo(1);
    expect(features("bar", 6.5)).toBeCloseTo(1);
  });

  it("stays silent before a beat that comes in later", () => {
    const features = createFeatureSampler(null, { bpm: 60, offset: 8 });
    expect(features("beat", 7)).toBe(0);
    expect(features("beat", 8)).toBeCloseTo(1);
  });
});

describe("createSpectralSampler", () => {
  it("samples spectral frames by interpolation", () => {
    const spectrum = new Float32Array(3 * SPECTRAL_BIN_COUNT);
    spectrum[SPECTRAL_BIN_COUNT + 4] = 0.5;
    spectrum[SPECTRAL_BIN_COUNT * 2 + 4] = 1;
    const sample = createSpectralSampler(analysis({ spectrum }))(0.15);

    expect(sample[4]).toBeCloseTo(0.75);
  });
});
