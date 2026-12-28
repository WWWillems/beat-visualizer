/**
 * Pure DSP primitives for offline audio analysis. Everything here is
 * deterministic and dependency-free so it can run in a worker and be unit
 * tested in Node against fixture signals.
 */

/** In-place iterative radix-2 FFT. `re`/`im` length must be a power of two. */
export function fft(re: Float32Array, im: Float32Array): void {
  const n = re.length;
  if ((n & (n - 1)) !== 0) throw new Error("FFT size must be a power of two");

  // Bit-reversal permutation.
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = re[i];
      re[i] = re[j];
      re[j] = tr;
      const ti = im[i];
      im[i] = im[j];
      im[j] = ti;
    }
  }

  for (let len = 2; len <= n; len <<= 1) {
    const angle = (-2 * Math.PI) / len;
    const wRe = Math.cos(angle);
    const wIm = Math.sin(angle);
    for (let i = 0; i < n; i += len) {
      let curRe = 1;
      let curIm = 0;
      for (let j = 0; j < len / 2; j++) {
        const aRe = re[i + j];
        const aIm = im[i + j];
        const bRe = re[i + j + len / 2] * curRe - im[i + j + len / 2] * curIm;
        const bIm = re[i + j + len / 2] * curIm + im[i + j + len / 2] * curRe;
        re[i + j] = aRe + bRe;
        im[i + j] = aIm + bIm;
        re[i + j + len / 2] = aRe - bRe;
        im[i + j + len / 2] = aIm - bIm;
        const nextRe = curRe * wRe - curIm * wIm;
        curIm = curRe * wIm + curIm * wRe;
        curRe = nextRe;
      }
    }
  }
}

export function hannWindow(size: number): Float32Array {
  const win = new Float32Array(size);
  for (let i = 0; i < size; i++) {
    win[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (size - 1)));
  }
  return win;
}

export interface StftFrames {
  /** Magnitude spectra, frames x (fftSize / 2) flattened. */
  magnitudes: Float32Array;
  frameCount: number;
  binCount: number;
}

/**
 * Frame `i` is centred on sample `i * hopSize` (silence is assumed beyond both
 * ends), so a feature read at time `t` describes the sound at `t` instead of
 * running half a window ahead of it.
 */
export function stft(samples: Float32Array, fftSize: number, hopSize: number): StftFrames {
  const binCount = fftSize / 2;
  const frameCount = samples.length === 0 ? 0 : Math.floor(samples.length / hopSize) + 1;
  const magnitudes = new Float32Array(frameCount * binCount);
  const window = hannWindow(fftSize);
  const re = new Float32Array(fftSize);
  const im = new Float32Array(fftSize);

  for (let frame = 0; frame < frameCount; frame++) {
    const offset = frame * hopSize - fftSize / 2;
    re.fill(0);
    im.fill(0);
    const from = Math.max(0, -offset);
    const to = Math.min(fftSize, samples.length - offset);
    for (let i = from; i < to; i++) re[i] = samples[offset + i] * window[i];
    fft(re, im);
    const out = frame * binCount;
    for (let bin = 0; bin < binCount; bin++) {
      // Math.hypot guards against overflow we can't have, at many times the cost.
      magnitudes[out + bin] = Math.sqrt(re[bin] * re[bin] + im[bin] * im[bin]);
    }
  }

  return { magnitudes, frameCount, binCount };
}

/** Per-frame RMS energy over the raw signal, on the same frames as `stft`. */
export function rmsEnergy(samples: Float32Array, frameCount: number, hopSize: number, fftSize: number): Float32Array {
  const rms = new Float32Array(frameCount);
  for (let frame = 0; frame < frameCount; frame++) {
    const offset = frame * hopSize - fftSize / 2;
    const to = Math.min(samples.length, offset + fftSize);
    let sum = 0;
    for (let i = Math.max(0, offset); i < to; i++) sum += samples[i] * samples[i];
    rms[frame] = Math.sqrt(sum / fftSize);
  }
  return rms;
}

/** Sums spectral magnitude over a frequency range for every frame. */
export function bandEnergy(
  frames: StftFrames,
  sampleRate: number,
  fftSize: number,
  lowHz: number,
  highHz: number,
): Float32Array {
  const hzPerBin = sampleRate / fftSize;
  const lowBin = Math.max(0, Math.floor(lowHz / hzPerBin));
  const highBin = Math.min(frames.binCount - 1, Math.ceil(highHz / hzPerBin));
  const out = new Float32Array(frames.frameCount);
  for (let frame = 0; frame < frames.frameCount; frame++) {
    const base = frame * frames.binCount;
    let sum = 0;
    for (let bin = lowBin; bin <= highBin; bin++) {
      sum += frames.magnitudes[base + bin];
    }
    out[frame] = sum;
  }
  return out;
}

/**
 * Downsamples linear FFT bins into log-spaced frequency bands. The flattened
 * output is frames x outputBins mean magnitudes, not yet normalized.
 */
export function logSpectrogram(
  frames: StftFrames,
  sampleRate: number,
  fftSize: number,
  outputBins: number,
  lowHz = 40,
  highHz = 12000,
): Float32Array {
  const out = new Float32Array(frames.frameCount * outputBins);
  const hzPerBin = sampleRate / fftSize;
  const minHz = Math.max(lowHz, hzPerBin);
  const maxHz = Math.min(highHz, sampleRate / 2);
  const logMin = Math.log(minHz);
  const logMax = Math.log(maxHz);

  const edgeBin = (band: number) =>
    Math.exp(logMin + ((logMax - logMin) * band) / outputBins) / hzPerBin;
  const fromBins = new Int32Array(outputBins);
  const toBins = new Int32Array(outputBins);
  for (let band = 0; band < outputBins; band++) {
    fromBins[band] = Math.max(1, Math.floor(edgeBin(band)));
    toBins[band] = Math.min(frames.binCount - 1, Math.max(fromBins[band], Math.ceil(edgeBin(band + 1))));
  }

  for (let frame = 0; frame < frames.frameCount; frame++) {
    const frameBase = frame * frames.binCount;
    const outBase = frame * outputBins;
    for (let band = 0; band < outputBins; band++) {
      let sum = 0;
      for (let bin = fromBins[band]; bin <= toBins[band]; bin++) sum += frames.magnitudes[frameBase + bin];
      out[outBase + band] = sum / (toBins[band] - fromBins[band] + 1);
    }
  }

  return out;
}

/** Half-wave-rectified spectral flux per frame. */
export function spectralFlux(frames: StftFrames): Float32Array {
  const flux = new Float32Array(frames.frameCount);
  for (let frame = 1; frame < frames.frameCount; frame++) {
    const cur = frame * frames.binCount;
    const prev = cur - frames.binCount;
    let sum = 0;
    for (let bin = 0; bin < frames.binCount; bin++) {
      const diff = frames.magnitudes[cur + bin] - frames.magnitudes[prev + bin];
      if (diff > 0) sum += diff;
    }
    flux[frame] = sum;
  }
  return flux;
}

/** Percentile of the audible frames that counts as "loud". */
const LOUD_PERCENTILE = 0.95;
/** `1 - exp(-CURVE)` = 0.86 is the output level of a loud passage. */
const LOUDNESS_CURVE = 2;
/** Frames this far below the loudest one (-60 dB) count as silence. */
const SILENCE_RATIO = 1e-3;

/** Value below which `fraction` of the audible (non-silent) samples fall. */
export function percentile(values: Float32Array, fraction: number): number {
  const audible = sortedAudible(values);
  return audible.length === 0 ? 0 : quantile(audible, fraction);
}

function sortedAudible(values: Float32Array): Float32Array {
  let peak = 0;
  for (let i = 0; i < values.length; i++) if (values[i] > peak) peak = values[i];
  const threshold = Math.max(1e-6, peak * SILENCE_RATIO);
  return values.filter((value) => value > threshold).sort();
}

function quantile(sorted: Float32Array, fraction: number): number {
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))];
}

/**
 * Level of a curve's loud passages. When a few hits sit in near-silence the
 * 95th percentile lands on the noise between them, so the reference never
 * drops below a tenth of the 99th; in a normal mix those two almost coincide.
 */
export function loudReference(values: Float32Array): number {
  const audible = sortedAudible(values);
  if (audible.length === 0) return 0;
  return Math.max(quantile(audible, LOUD_PERCENTILE), quantile(audible, 0.99) * 0.1);
}

function compress(value: number, reference: number): number {
  return 1 - Math.exp((-LOUDNESS_CURVE * value) / reference);
}

/** Time constants of `softenEnvelope`, seconds. */
const ENVELOPE_ATTACK = 0.025;
const ENVELOPE_RELEASE = 0.1;

/**
 * Lets every peak ring out and gives it a short lead-in, so hits read as
 * movement instead of single-frame flicker. Peaks keep their exact time and
 * level; only the dips between them are filled. Works in place on `channels`
 * interleaved curves.
 */
export function softenEnvelope(values: Float32Array, channels: number, featureRate: number): Float32Array {
  const fall = Math.exp(-1 / (ENVELOPE_RELEASE * featureRate));
  const rise = Math.exp(-1 / (ENVELOPE_ATTACK * featureRate));
  for (let i = channels; i < values.length; i++) {
    values[i] = Math.max(values[i], values[i - channels] * fall);
  }
  for (let i = values.length - channels - 1; i >= 0; i--) {
    values[i] = Math.max(values[i], values[i + channels] * rise);
  }
  return values;
}

/**
 * Maps a feature curve to 0..1 relative to its loud passages rather than its
 * single loudest frame, so one big hit can't flatten the rest of the song.
 * The curve lifts quiet passages and approaches 1 softly.
 *
 * @param floor lowest level that may count as loud. Without it, a band the
 * song doesn't use would have its leakage and hiss amplified to full scale.
 */
export function normalizeLoudness(values: Float32Array, floor = 0): Float32Array {
  const reference = Math.max(loudReference(values), floor);
  if (reference <= 0) return values;
  return values.map((value) => compress(value, reference));
}

/**
 * `normalizeLoudness` for a frames x bins spectrogram. Each bin's reference is
 * partway between its own loudness and the loudest bin's, so treble moves
 * visibly next to bass while the overall spectral shape survives.
 */
export function normalizeSpectrogram(values: Float32Array, bins: number, floor = 0): Float32Array {
  const frames = Math.floor(values.length / bins);
  const references = new Float32Array(bins);
  const column = new Float32Array(frames);
  for (let bin = 0; bin < bins; bin++) {
    for (let frame = 0; frame < frames; frame++) column[frame] = values[frame * bins + bin];
    references[bin] = loudReference(column);
  }
  const loudest = references.reduce((max, value) => Math.max(max, value), floor);
  if (loudest <= 0) return values;
  // The floor keeps near-silent bins from being amplified into noise.
  const scales = references.map((own) => Math.sqrt(Math.max(own, loudest * 0.01) * loudest));
  return values.map((value, index) => compress(value, scales[index % bins]));
}

/**
 * Picks onset frames from a flux envelope using a moving mean + deviation
 * threshold and local-maximum test.
 */
export function pickOnsets(flux: Float32Array, featureRate: number): number[] {
  const onsets: number[] = [];
  const meanWindow = Math.round(featureRate * 0.5);
  const minGap = Math.round(featureRate * 0.1);
  let lastOnset = -minGap;

  for (let i = 1; i < flux.length - 1; i++) {
    if (flux[i] <= flux[i - 1] || flux[i] < flux[i + 1]) continue;

    const from = Math.max(0, i - meanWindow);
    const to = Math.min(flux.length, i + meanWindow);
    let sum = 0;
    for (let j = from; j < to; j++) sum += flux[j];
    const mean = sum / (to - from);
    let dev = 0;
    for (let j = from; j < to; j++) dev += Math.abs(flux[j] - mean);
    dev /= to - from;

    if (flux[i] > mean + 1.5 * dev && i - lastOnset >= minGap) {
      onsets.push(i / featureRate);
      lastOnset = i;
    }
  }
  return onsets;
}

export interface TempoEstimate {
  bpm: number;
  /** Time of the first beat in seconds. */
  offset: number;
}

/** Centre and width (in octaves) of the range that ambiguous tempos favour. */
const PREFERRED_BPM = 125;
const TEMPO_SPREAD = 0.7;
/** A tempo this close to a whole BPM is taken to be that BPM. */
const WHOLE_BPM_TOLERANCE = 0.03;

/**
 * Estimates tempo in three steps: autocorrelation over the 60-180 BPM lag
 * range finds the beat period to the nearest frame, a spectral search over the
 * whole song refines it to a fraction of a frame (a whole-frame period drifts
 * off the beat within a minute), and a comb finds the beat phase.
 */
export function estimateTempo(flux: Float32Array, featureRate: number): TempoEstimate {
  const envelope = smoothAndCenter(flux);
  const lag = coarseBeatPeriod(envelope, featureRate);
  const refined = (60 * featureRate) / refineBeatPeriod(envelope, lag);
  const whole = Math.round(refined);
  const bpm = Math.abs(refined - whole) < WHOLE_BPM_TOLERANCE ? whole : Math.round(refined * 100) / 100;
  return { bpm, offset: beatPhase(envelope, (60 * featureRate) / bpm) / featureRate };
}

/**
 * Prepares flux for periodicity analysis: widens peaks to survive fractional
 * periods, evens out hits (or a loud snare on 2 and 4 halves the tempo, and a
 * loud drop outvotes the rest of the song), and removes the mean.
 */
function smoothAndCenter(flux: Float32Array): Float32Array {
  const out = new Float32Array(flux.length);
  let sum = 0;
  for (let i = 0; i < flux.length; i++) {
    const near = (flux[i - 1] ?? 0) + (flux[i + 1] ?? 0);
    const far = (flux[i - 2] ?? 0) + (flux[i + 2] ?? 0);
    out[i] = Math.sqrt((3 * flux[i] + 2 * near + far) / 9);
    sum += out[i];
  }
  const mean = sum / Math.max(1, flux.length);
  for (let i = 0; i < out.length; i++) out[i] -= mean;
  return out;
}

function coarseBeatPeriod(envelope: Float32Array, featureRate: number): number {
  const minLag = Math.floor((60 / 180) * featureRate);
  const maxLag = Math.ceil((60 / 60) * featureRate);
  let bestLag = minLag;
  let bestScore = -Infinity;
  for (let lag = minLag; lag <= maxLag; lag++) {
    let score = 0;
    for (let i = 0; i + lag < envelope.length; i++) score += envelope[i] * envelope[i + lag];
    // Every multiple of the beat also repeats, so lean toward common tempos.
    score *= Math.exp(-0.5 * (Math.log2((60 * featureRate) / lag / PREFERRED_BPM) / TEMPO_SPREAD) ** 2);
    if (score > bestScore) {
      bestScore = score;
      bestLag = lag;
    }
  }
  return bestLag;
}

/** Strength of the envelope's periodicity at `period` and at half of it. */
function periodicity(envelope: Float32Array, period: number): number {
  let total = 0;
  for (let harmonic = 1; harmonic <= 2; harmonic++) {
    const angle = (2 * Math.PI * harmonic) / period;
    const stepRe = Math.cos(angle);
    const stepIm = Math.sin(angle);
    let phaseRe = 1;
    let phaseIm = 0;
    let re = 0;
    let im = 0;
    for (let i = 0; i < envelope.length; i++) {
      re += envelope[i] * phaseRe;
      im += envelope[i] * phaseIm;
      const next = phaseRe * stepRe - phaseIm * stepIm;
      phaseIm = phaseRe * stepIm + phaseIm * stepRe;
      phaseRe = next;
    }
    total += Math.sqrt(re * re + im * im);
  }
  return total;
}

function refineBeatPeriod(envelope: Float32Array, lag: number): number {
  const length = envelope.length;
  if (length < lag * 4) return lag;
  // Peaks are about 1/length wide in frequency; the half period halves that.
  const step = 1 / (8 * length);
  const low = 1 / (lag + 1);
  const count = Math.ceil((1 / (lag - 1) - low) / step);
  let best = 1 / lag;
  let bestScore = -Infinity;
  for (let i = 0; i <= count; i++) {
    const score = periodicity(envelope, 1 / (low + i * step));
    if (score > bestScore) {
      bestScore = score;
      best = low + i * step;
    }
  }
  // The peak's true top lies between grid points: fit a parabola through it.
  const before = periodicity(envelope, 1 / (best - step));
  const after = periodicity(envelope, 1 / (best + step));
  const curvature = before - 2 * bestScore + after;
  const shift = curvature < 0 ? (0.5 * (before - after)) / curvature : 0;
  return 1 / (best + Math.max(-0.5, Math.min(0.5, shift)) * step);
}

/** Position of the first beat, in frames, whose comb collects most energy. */
function beatPhase(envelope: Float32Array, period: number): number {
  const steps = Math.ceil(period * 4);
  let bestPhase = 0;
  let bestScore = -Infinity;
  for (let s = 0; s < steps; s++) {
    const phase = (s / steps) * period;
    let score = 0;
    for (let k = 0; phase + k * period < envelope.length - 1; k++) {
      const position = phase + k * period;
      const index = Math.floor(position);
      score += envelope[index] + (envelope[index + 1] - envelope[index]) * (position - index);
    }
    if (score > bestScore) {
      bestScore = score;
      bestPhase = phase;
    }
  }
  return bestPhase;
}

const BEATS_PER_BAR = 4;
/** How much better than the first beat another one must score to win. */
const DOWNBEAT_MARGIN = 1.08;

/**
 * Which of the first four beats (0..3) starts the bar, assuming 4/4.
 *
 * Loudness alone would pick the snare on 2 and 4. Instead this compares the
 * spectrum of the four beats after each beat with the four before it: a
 * repeating drum pattern cancels out, while chord changes and new sections,
 * which fall on downbeats, stand out. Bass accents add a smaller vote.
 * Returns 0 when nothing stands out.
 *
 * @param spectrum frames x bins magnitudes, not normalized.
 */
export function estimateDownbeat(
  spectrum: Float32Array,
  bins: number,
  bass: Float32Array,
  featureRate: number,
  tempo: TempoEstimate,
): number {
  const frameCount = Math.floor(spectrum.length / bins);
  const period = (60 / tempo.bpm) * featureRate;
  const first = tempo.offset * featureRate;
  const beatCount = Math.floor((frameCount - first) / period);
  if (beatCount < BEATS_PER_BAR * 4) return 0;

  // Mean spectrum of each beat; square roots keep loud bins from dominating.
  const beats = new Float32Array(beatCount * bins);
  const accents = new Float32Array(beatCount);
  for (let beat = 0; beat < beatCount; beat++) {
    const from = Math.round(first + beat * period);
    const to = Math.min(frameCount, Math.round(first + (beat + 1) * period));
    for (let frame = from; frame < to; frame++) {
      for (let bin = 0; bin < bins; bin++) {
        beats[beat * bins + bin] += Math.sqrt(spectrum[frame * bins + bin]) / (to - from);
      }
    }
    const reach = Math.round(period / 4);
    let peak = 0;
    for (let frame = from; frame <= Math.min(bass.length - 1, from + reach); frame++) {
      peak = Math.max(peak, bass[frame]);
    }
    let dip = peak;
    for (let frame = Math.max(0, from - reach); frame < from; frame++) dip = Math.min(dip, bass[frame]);
    accents[beat] = peak - dip;
  }

  const novelty = new Float64Array(BEATS_PER_BAR);
  const accent = new Float64Array(BEATS_PER_BAR);
  const counts = new Float64Array(BEATS_PER_BAR);
  for (let beat = BEATS_PER_BAR; beat + BEATS_PER_BAR <= beatCount; beat++) {
    let difference = 0;
    let total = 0;
    for (let bin = 0; bin < bins; bin++) {
      let before = 0;
      let after = 0;
      for (let k = 0; k < BEATS_PER_BAR; k++) {
        before += beats[(beat - 1 - k) * bins + bin];
        after += beats[(beat + k) * bins + bin];
      }
      difference += Math.abs(after - before);
      total += after + before;
    }
    const phase = beat % BEATS_PER_BAR;
    // Squared, because a change also half-registers on the beats around it.
    if (total > 0) novelty[phase] += (difference / total) ** 2;
    accent[phase] += accents[beat];
    counts[phase]++;
  }

  const relative = (sums: Float64Array): Float64Array => {
    const means = sums.map((sum, phase) => sum / counts[phase]);
    const average = means.reduce((a, b) => a + b, 0) / BEATS_PER_BAR;
    return average > 0 ? means.map((value) => value / average) : means.fill(1);
  };
  const noveltyShare = relative(novelty);
  const accentShare = relative(accent);
  const scores = noveltyShare.map((value, phase) => value + 0.25 * accentShare[phase]);
  const best = scores.indexOf(Math.max(...scores));
  return scores[best] > scores[0] * DOWNBEAT_MARGIN ? best : 0;
}

/** Min/max peak pairs for waveform drawing. */
export function waveformPeaks(samples: Float32Array, buckets: number): Float32Array {
  const out = new Float32Array(buckets * 2);
  const bucketSize = samples.length / buckets;
  for (let b = 0; b < buckets; b++) {
    const from = Math.floor(b * bucketSize);
    const to = Math.min(samples.length, Math.floor((b + 1) * bucketSize));
    let min = 0;
    let max = 0;
    for (let i = from; i < to; i++) {
      if (samples[i] < min) min = samples[i];
      if (samples[i] > max) max = samples[i];
    }
    out[b * 2] = min;
    out[b * 2 + 1] = max;
  }
  return out;
}
