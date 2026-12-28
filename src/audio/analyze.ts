import type { AudioAnalysis } from "@/audio/analysisTypes";
import {
  bandEnergy,
  estimateDownbeat,
  estimateTempo,
  logSpectrogram,
  loudReference,
  normalizeLoudness,
  normalizeSpectrogram,
  pickOnsets,
  rmsEnergy,
  softenEnvelope,
  spectralFlux,
  stft,
  waveformPeaks,
} from "@/audio/dsp";
import { sectionEnergy } from "@/audio/section";

const FFT_SIZE = 2048;
const HOP_SIZE = 512;
const SPECTRAL_BINS = 64;
const WAVEFORM_BUCKETS = 2048;
/** RMS of a recording too quiet to be anything but silence (-60 dBFS). */
const SILENCE_RMS = 1e-3;
/** The same level as the peak bin of a sine: a full-scale one reads N / 4. */
const SILENCE_MAGNITUDE = (SILENCE_RMS * FFT_SIZE) / 4;
/** A band this much weaker than the strongest one is not used by the song. */
const ABSENT_BAND_RATIO = 0.02;

/**
 * Full offline analysis of a mono signal. Pure and deterministic: the same
 * samples always produce the same analysis.
 */
export function analyzeAudio(channelData: Float32Array, sampleRate: number): AudioAnalysis {
  const duration = channelData.length / sampleRate;
  const featureRate = sampleRate / HOP_SIZE;

  const frames = stft(channelData, FFT_SIZE, HOP_SIZE);
  const flux = spectralFlux(frames);
  const onsets = pickOnsets(flux, featureRate);

  const spectrum = logSpectrogram(frames, sampleRate, FFT_SIZE, SPECTRAL_BINS);
  const rms = rmsEnergy(channelData, frames.frameCount, HOP_SIZE, FFT_SIZE);
  const bass = bandEnergy(frames, sampleRate, FFT_SIZE, 20, 250);
  const mid = bandEnergy(frames, sampleRate, FFT_SIZE, 250, 2000);
  const high = bandEnergy(frames, sampleRate, FFT_SIZE, 2000, 8000);
  const loudestBand = Math.max(...[bass, mid, high].map(loudReference));
  const bandFloor = Math.max(loudestBand * ABSENT_BAND_RATIO, SILENCE_MAGNITUDE);

  // The grid starts on a downbeat, so bars (offset + 4 beats) line up with it.
  const tempo = estimateTempo(flux, featureRate);
  const downbeat = estimateDownbeat(spectrum, SPECTRAL_BINS, bass, featureRate, tempo);

  // Everything above needs the raw curves; what presets see is softened first.
  const section = sectionEnergy([rms, bass, high], [SILENCE_RMS, bandFloor, bandFloor], featureRate);
  for (const curve of [rms, bass, mid, high]) softenEnvelope(curve, 1, featureRate);
  softenEnvelope(spectrum, SPECTRAL_BINS, featureRate);

  return {
    sampleRate,
    duration,
    featureRate,
    spectrum: normalizeSpectrogram(spectrum, SPECTRAL_BINS, SILENCE_MAGNITUDE),
    spectralBins: SPECTRAL_BINS,
    rms: normalizeLoudness(rms, SILENCE_RMS),
    bass: normalizeLoudness(bass, bandFloor),
    mid: normalizeLoudness(mid, bandFloor),
    high: normalizeLoudness(high, bandFloor),
    section,
    onsets,
    bpm: tempo.bpm,
    beatOffset: tempo.offset + (downbeat * 60) / tempo.bpm,
    waveform: waveformPeaks(channelData, WAVEFORM_BUCKETS),
    waveformBuckets: WAVEFORM_BUCKETS,
  };
}
