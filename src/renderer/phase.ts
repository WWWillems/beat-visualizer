import type { FeatureSampler } from "@/model/evaluate";
import type { VisualClip } from "@/model/types";

/** Integration step, seconds. Fixed so results never depend on frame rate. */
const STEP = 1 / 30;

/**
 * Integrates an audio-modulated rate (speed, spin, flow...) over clip time.
 *
 * Shaders must never compute `uTime * uSpeed` when speed is modulated: any
 * change in speed is multiplied by all elapsed time, so motion teleports, and
 * worse the later in the clip it happens. The integral advances smoothly.
 *
 * The result is a pure function of (clip, features, time) as ADR 0008
 * requires: integration always runs from the clip start on a fixed grid, and
 * the cached prefix sums only save work. Seeks in any order give equal values.
 */
export class PhaseIntegrator {
  private cumulative: number[] = [0];
  private clip: VisualClip | null = null;
  private features: FeatureSampler | null = null;
  private key = "";

  /**
   * @param params every clip param `rate` reads; the cache is rebuilt when
   * their values, keyframes, or modulations change.
   * @param rate the instantaneous rate at an absolute timeline time.
   */
  at(
    clip: VisualClip,
    timelineTime: number,
    features: FeatureSampler,
    params: readonly string[],
    rate: (timelineTime: number) => number,
  ): number {
    this.invalidateIfChanged(clip, features, params);
    const position = Math.max(0, timelineTime - clip.start) / STEP;
    const index = Math.floor(position);
    while (this.cumulative.length <= index + 1) {
      const step = this.cumulative.length - 1;
      this.cumulative.push(this.cumulative[step] + rate(clip.start + (step + 0.5) * STEP) * STEP);
    }
    const from = this.cumulative[index];
    return from + (this.cumulative[index + 1] - from) * (position - index);
  }

  private invalidateIfChanged(
    clip: VisualClip,
    features: FeatureSampler,
    params: readonly string[],
  ): void {
    // Project documents are immutable, so an identical clip has equal inputs.
    if (clip === this.clip && features === this.features) return;
    const key = JSON.stringify([
      clip.start,
      params.map((param) => [clip.params[param], clip.keyframes[param]]),
      clip.modulations.filter((modulation) => params.includes(modulation.param)),
    ]);
    if (key !== this.key || features !== this.features) this.cumulative = [0];
    this.clip = clip;
    this.features = features;
    this.key = key;
  }
}
