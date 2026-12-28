/**
 * The "section" feature: how energetic the current song part is, as a slow
 * 0..1 curve. Computed offline with the whole song in view, so it can hold
 * still through a part and still move quickly where a new one begins.
 */

/** Internal resolution, steps per second. */
const STEP_RATE = 10;
/** Averages out single beats before parts are compared, seconds. */
const BEAT_SMOOTHING = 1.5;
/**
 * Median window, seconds. Fills and breaks shorter than half of it vanish,
 * while a median, unlike an average, keeps the edge at a drop sharp.
 */
const PART_WINDOW = 6;
/** Rounds off what the median leaves; sets how fast a drop rises, seconds. */
const EDGE_SMOOTHING = 1.2;
/**
 * Loudness span of the curve, dB below the loudest parts. The minimum keeps
 * an even song from having its small differences blown up; the maximum keeps a
 * near-silent intro from squeezing verse and drop together.
 */
const MIN_SPAN_DB = 6;
const MAX_SPAN_DB = 14;

/**
 * @param curves raw (linear, not normalized) energy curves of equal length;
 * their levels are averaged in dB, so a part that is fuller counts as more
 * energetic even when limiting keeps its overall volume about the same.
 * @param floors per curve, the level at or below which it is ignored.
 */
export function sectionEnergy(
  curves: readonly Float32Array[],
  floors: readonly number[],
  featureRate: number,
): Float32Array {
  const length = curves[0]?.length ?? 0;
  const out = new Float32Array(length);
  if (length === 0) return out;

  const steps = Math.floor(((length - 1) / featureRate) * STEP_RATE) + 2;
  const level = new Float32Array(steps);
  let used = 0;
  curves.forEach((curve, index) => {
    const power = hannSmooth(stepPower(curve, featureRate, steps), BEAT_SMOOTHING * STEP_RATE);
    const loud = quantile(power, 0.95);
    if (loud <= floors[index] ** 2) return;
    used++;
    for (let i = 0; i < steps; i++) {
      level[i] += Math.max(-60, 10 * Math.log10(Math.max(power[i], 1e-12) / loud));
    }
  });
  if (used === 0) return out;
  for (let i = 0; i < steps; i++) level[i] /= used;

  const parts = medianSmooth(level, PART_WINDOW * STEP_RATE);
  const loud = quantile(parts, 0.9);
  const span = Math.min(MAX_SPAN_DB, Math.max(MIN_SPAN_DB, loud - quantile(parts, 0.1)));
  const energy = hannSmooth(
    parts.map((value) => {
      const t = Math.min(1, Math.max(0, 1 + (value - loud) / span));
      return t * t * (3 - 2 * t);
    }),
    EDGE_SMOOTHING * STEP_RATE,
  );

  for (let frame = 0; frame < length; frame++) {
    const position = (frame / featureRate) * STEP_RATE;
    const index = Math.floor(position);
    out[frame] = energy[index] + (energy[index + 1] - energy[index]) * (position - index);
  }
  return out;
}

/** Mean power of the frames nearest to each step. */
function stepPower(curve: Float32Array, featureRate: number, steps: number): Float32Array {
  const sums = new Float32Array(steps);
  const counts = new Float32Array(steps);
  for (let frame = 0; frame < curve.length; frame++) {
    const step = Math.min(steps - 1, Math.round((frame / featureRate) * STEP_RATE));
    sums[step] += curve[frame] ** 2;
    counts[step]++;
  }
  let last = 0;
  return sums.map((sum, step) => (last = counts[step] > 0 ? sum / counts[step] : last));
}

/** Centred Hann average, `width` steps wide, renormalized at the song's ends. */
function hannSmooth(values: Float32Array, width: number): Float32Array {
  const reach = Math.floor(width / 2);
  const weights = Array.from(
    { length: reach + 1 },
    (_, i) => 0.5 + 0.5 * Math.cos((Math.PI * i) / (reach + 1)),
  );
  return values.map((_, center) => {
    let sum = 0;
    let total = 0;
    for (let i = Math.max(0, center - reach); i <= Math.min(values.length - 1, center + reach); i++) {
      const weight = weights[Math.abs(i - center)];
      sum += values[i] * weight;
      total += weight;
    }
    return sum / total;
  });
}

function medianSmooth(values: Float32Array, width: number): Float32Array {
  const reach = Math.floor(width / 2);
  return values.map((_, center) =>
    quantile(values.subarray(Math.max(0, center - reach), center + reach + 1), 0.5),
  );
}

function quantile(values: Float32Array, fraction: number): number {
  const sorted = values.slice().sort();
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))];
}
