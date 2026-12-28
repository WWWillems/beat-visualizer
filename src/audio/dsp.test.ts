import { describe, expect, it } from "vitest";
import { analyzeAudio } from "@/audio/analyze";
import {
  estimateDownbeat,
  estimateTempo,
  fft,
  logSpectrogram,
  normalizeLoudness,
  normalizeSpectrogram,
  pickOnsets,
  softenEnvelope,
  spectralFlux,
  stft,
  waveformPeaks,
} from "@/audio/dsp";

const SAMPLE_RATE = 44100;

function sine(frequency: number, seconds: number, amplitude = 1): Float32Array {
  const out = new Float32Array(Math.floor(seconds * SAMPLE_RATE));
  for (let i = 0; i < out.length; i++) {
    out[i] = amplitude * Math.sin((2 * Math.PI * frequency * i) / SAMPLE_RATE);
  }
  return out;
}

/** Click track: short decaying noise bursts at the given BPM. */
function clickTrack(bpm: number, seconds: number, offset = 0): Float32Array {
  const out = new Float32Array(Math.floor(seconds * SAMPLE_RATE));
  const period = (60 / bpm) * SAMPLE_RATE;
  const burstLength = Math.floor(0.02 * SAMPLE_RATE);
  for (let beat = offset * SAMPLE_RATE; beat < out.length; beat += period) {
    const start = Math.floor(beat);
    for (let i = 0; i < burstLength && start + i < out.length; i++) {
      // Deterministic pseudo-noise so the test is reproducible.
      const noise = Math.sin(i * 12.9898) * 43758.5453;
      out[start + i] = (noise - Math.floor(noise) - 0.5) * Math.exp(-i / (burstLength / 4));
    }
  }
  return out;
}

describe("fft", () => {
  it("finds the dominant bin of a pure sine", () => {
    const n = 2048;
    const frequency = 440;
    const re = new Float32Array(n);
    const im = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      re[i] = Math.sin((2 * Math.PI * frequency * i) / SAMPLE_RATE);
    }
    fft(re, im);

    let peakBin = 0;
    let peakMag = 0;
    for (let bin = 1; bin < n / 2; bin++) {
      const mag = Math.hypot(re[bin], im[bin]);
      if (mag > peakMag) {
        peakMag = mag;
        peakBin = bin;
      }
    }
    const expectedBin = Math.round((frequency / SAMPLE_RATE) * n);
    expect(Math.abs(peakBin - expectedBin)).toBeLessThanOrEqual(1);
  });

  it("rejects non-power-of-two sizes", () => {
    expect(() => fft(new Float32Array(1000), new Float32Array(1000))).toThrow();
  });
});

describe("onset detection", () => {
  it("detects clicks of a 120 BPM click track at half-second intervals", () => {
    const samples = clickTrack(120, 4);
    const frames = stft(samples, 2048, 512);
    const flux = spectralFlux(frames);
    const onsets = pickOnsets(flux, SAMPLE_RATE / 512);

    expect(onsets.length).toBeGreaterThanOrEqual(6);
    // Every detected onset should sit close to a multiple of 0.5s.
    for (const onset of onsets) {
      const nearest = Math.round(onset / 0.5) * 0.5;
      expect(Math.abs(onset - nearest)).toBeLessThan(0.015);
    }
  });
});

describe("tempo estimation", () => {
  it("estimates 120 BPM within tolerance", () => {
    const samples = clickTrack(120, 8);
    const frames = stft(samples, 2048, 512);
    const flux = spectralFlux(frames);
    const tempo = estimateTempo(flux, SAMPLE_RATE / 512);
    // Accept the octave (60/240 would be wrong, 120 +/- 3 right).
    expect(Math.abs(tempo.bpm - 120)).toBeLessThan(3);
  });

  it.each([
    [97.3, 0.31],
    [124, 0.2],
    [128, 0.4],
  ])("stays on the beat to the end of a %d BPM track", (bpm, offset) => {
    const seconds = 90;
    const flux = spectralFlux(stft(clickTrack(bpm, seconds, offset), 2048, 512));
    const tempo = estimateTempo(flux, SAMPLE_RATE / 512);
    const beats = Math.floor((seconds - 1) * (bpm / 60));
    const estimated = tempo.offset + (beats * 60) / tempo.bpm;
    expect(Math.abs(estimated - (offset + (beats * 60) / bpm))).toBeLessThan(0.03);
  });
});

describe("estimateDownbeat", () => {
  const rate = 20;
  const tempo = { bpm: 120, offset: 0.5 };

  /** 64 beats, loud on 2 and 4; the chord (bin) changes on each downbeat. */
  function spectrum(downbeat: number, chordChanges = true): Float32Array {
    const bins = 8;
    const out = new Float32Array((10 + 64 * 10) * bins);
    for (let beat = 0; beat < 64; beat++) {
      const bar = Math.floor((beat - downbeat + 4) / 4);
      const backbeat = (beat - downbeat + 4) % 2 === 1;
      for (let frame = 10 + beat * 10; frame < 20 + beat * 10; frame++) {
        out[frame * bins + (chordChanges ? bar % 4 : 0)] = 1;
        out[frame * bins + 7] = backbeat ? 5 : 0;
      }
    }
    return out;
  }

  it.each([0, 1, 2, 3])("finds chord changes on beat %d despite a louder backbeat", (downbeat) => {
    const bass = new Float32Array(650);
    expect(estimateDownbeat(spectrum(downbeat), 8, bass, rate, tempo)).toBe(downbeat);
  });

  it("keeps the first beat when nothing marks the bar", () => {
    expect(estimateDownbeat(spectrum(0, false), 8, new Float32Array(650), rate, tempo)).toBe(0);
  });
});

describe("analyzeAudio", () => {
  it("is deterministic for identical input", () => {
    const samples = clickTrack(100, 3);
    const a = analyzeAudio(samples.slice(), SAMPLE_RATE);
    const b = analyzeAudio(samples.slice(), SAMPLE_RATE);
    expect(a.bpm).toBe(b.bpm);
    expect(a.onsets).toEqual(b.onsets);
    expect(Array.from(a.rms)).toEqual(Array.from(b.rms));
    expect(Array.from(a.spectrum)).toEqual(Array.from(b.spectrum));
  });

  it("normalizes band energies to 0..1 and reports duration", () => {
    const samples = sine(440, 2, 0.8);
    const analysis = analyzeAudio(samples, SAMPLE_RATE);
    expect(analysis.duration).toBeCloseTo(2, 2);
    const max = Math.max(...analysis.mid);
    expect(max).toBeLessThanOrEqual(1);
    expect(max).toBeGreaterThan(0.8);
  });
});

describe("logSpectrogram", () => {
  it("creates normalized log-spaced spectral frames", () => {
    const frames = stft(sine(440, 1), 2048, 512);
    const spectrum = normalizeSpectrogram(logSpectrogram(frames, SAMPLE_RATE, 2048, 64), 64);

    expect(spectrum.length).toBe(frames.frameCount * 64);
    expect(Math.max(...spectrum)).toBeLessThanOrEqual(1);
    expect(Math.max(...spectrum)).toBeGreaterThan(0.8);
  });
});

describe("normalizeLoudness", () => {
  it("keeps the song lively when one frame is far louder than the rest", () => {
    const values = Float32Array.from({ length: 200 }, (_, i) => 0.5 + 0.5 * Math.sin(i));
    values[100] = 50;
    const out = normalizeLoudness(values);
    expect(Math.max(...out)).toBeLessThanOrEqual(1);
    expect(out[8]).toBeGreaterThan(0.8);
  });

  it("leaves silence silent", () => {
    expect(Array.from(normalizeLoudness(new Float32Array(4)))).toEqual([0, 0, 0, 0]);
  });

  it("ignores a long, faintly noisy intro", () => {
    const song = Float32Array.from({ length: 100 }, (_, i) => 0.5 + 0.5 * Math.sin(i));
    const withIntro = new Float32Array(1000).fill(1e-4);
    withIntro.set(song, 900);
    expect(Array.from(normalizeLoudness(withIntro).slice(900))).toEqual(
      Array.from(normalizeLoudness(song)),
    );
  });

  it("does not amplify the noise between a few sparse hits", () => {
    const values = new Float32Array(1000).fill(0.005);
    for (let i = 0; i < 1000; i += 50) values[i] = 1;
    const out = normalizeLoudness(values);
    expect(out[1]).toBeLessThan(0.15);
    expect(out[50]).toBeGreaterThan(0.85);
  });

  it("puts a constant level at the loud reference", () => {
    for (const value of normalizeLoudness(new Float32Array(50).fill(0.3))) {
      expect(value).toBeCloseTo(1 - Math.exp(-2));
    }
  });

  it("keeps a curve that never reaches the floor quiet", () => {
    expect(Math.max(...normalizeLoudness(new Float32Array(50).fill(0.01), 1))).toBeLessThan(0.03);
  });
});

describe("softenEnvelope", () => {
  it("keeps peaks in place and fills only the dips", () => {
    const raw = Float32Array.from({ length: 60 }, (_, i) => (i === 20 ? 1 : i === 40 ? 0.5 : 0));
    const out = softenEnvelope(raw.slice(), 1, 30);
    expect(out[20]).toBe(1);
    expect(out[40]).toBe(0.5);
    expect(out.every((value, i) => value >= raw[i] && value <= 1)).toBe(true);
    // Rises within about two frames, falls over many more.
    expect(out[17]).toBeLessThan(0.05);
    expect(out[23]).toBeGreaterThan(0.3);
  });

  it("keeps interleaved channels apart", () => {
    const out = softenEnvelope(new Float32Array([0, 0, 1, 0, 0, 0]), 2, 30);
    expect([out[1], out[3], out[5]]).toEqual([0, 0, 0]);
    expect(out[4]).toBeGreaterThan(0.5);
  });
});

describe("analyzeAudio edge cases", () => {
  it("does not turn a band the song never uses into full-scale signal", () => {
    const analysis = analyzeAudio(sine(440, 3, 0.8), SAMPLE_RATE);
    const middle = Math.floor(analysis.high.length / 2);
    expect(analysis.mid[middle]).toBeGreaterThan(0.8);
    expect(analysis.bass[middle]).toBeLessThan(0.15);
    expect(analysis.high[middle]).toBeLessThan(0.15);
  });

  it("stays near zero for a recording of nothing but dither", () => {
    // One 16-bit step, about -90 dBFS.
    const hiss = clickTrack(6000, 2).map((value) => value * 2 ** -15);
    const { rms, bass, mid, high, section, spectrum } = analyzeAudio(hiss, SAMPLE_RATE);
    for (const curve of [rms, bass, mid, high, section, spectrum]) {
      expect(curve.reduce((max, value) => Math.max(max, value), 0)).toBeLessThan(0.2);
    }
  });

  it.each([0, 100, SAMPLE_RATE])("survives %d samples of silence", (length) => {
    const analysis = analyzeAudio(new Float32Array(length), SAMPLE_RATE);
    for (const curve of [analysis.rms, analysis.high, analysis.section, analysis.spectrum]) {
      expect(curve.every((value) => value === 0)).toBe(true);
    }
    expect(Number.isFinite(analysis.bpm)).toBe(true);
    expect(Number.isFinite(analysis.beatOffset)).toBe(true);
  });
});

describe("waveformPeaks", () => {
  it("captures min/max pairs", () => {
    const samples = sine(10, 1);
    const peaks = waveformPeaks(samples, 16);
    expect(peaks.length).toBe(32);
    expect(Math.min(...peaks)).toBeLessThan(-0.9);
    expect(Math.max(...peaks)).toBeGreaterThan(0.9);
  });
});
