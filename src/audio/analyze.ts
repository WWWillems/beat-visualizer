import type { AudioAnalysis } from "@/audio/analysisTypes";
import {
  bandEnergy,
  estimateTempo,
  logSpectrogram,
  normalizeLoudness,
  pickOnsets,
  rmsEnergy,
  spectralFlux,
  stft,
  waveformPeaks,
} from "@/audio/dsp";

const FFT_SIZE = 2048;
const HOP_SIZE = 512;
const SPECTRAL_BINS = 64;
const WAVEFORM_BUCKETS = 2048;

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
  const tempo = estimateTempo(flux, featureRate);

  return {
    sampleRate,
    duration,
    featureRate,
    spectrum: logSpectrogram(frames, sampleRate, FFT_SIZE, SPECTRAL_BINS),
    spectralBins: SPECTRAL_BINS,
    rms: normalizeLoudness(rmsEnergy(channelData, frames.frameCount, HOP_SIZE, FFT_SIZE)),
    bass: normalizeLoudness(bandEnergy(frames, sampleRate, FFT_SIZE, 20, 250)),
    mid: normalizeLoudness(bandEnergy(frames, sampleRate, FFT_SIZE, 250, 2000)),
    high: normalizeLoudness(bandEnergy(frames, sampleRate, FFT_SIZE, 2000, 8000)),
    onsets,
    bpm: tempo.bpm,
    beatOffset: tempo.offset,
    waveform: waveformPeaks(channelData, WAVEFORM_BUCKETS),
    waveformBuckets: WAVEFORM_BUCKETS,
  };
}
