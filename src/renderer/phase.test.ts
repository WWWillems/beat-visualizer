import { describe, expect, it } from "vitest";
import { createFeatureSampler } from "@/audio/features";
import { createVisualClip } from "@/model/defaults";
import { PhaseIntegrator } from "@/renderer/phase";

const grid = { bpm: 120, offset: 0 };

describe("PhaseIntegrator", () => {
  it("matches time * rate for a constant rate", () => {
    const phase = new PhaseIntegrator();
    const features = createFeatureSampler(null, grid);
    const clip = createVisualClip(3, 200);
    expect(phase.at(clip, 103, features, [], () => 0.5)).toBeCloseTo(50);
  });

  it("never moves faster than the peak rate, however late in the clip", () => {
    const phase = new PhaseIntegrator();
    const features = createFeatureSampler(null, grid);
    const clip = createVisualClip(0, 200);
    const rate = (t: number) => 0.5 + features("beat", t) * 0.5;
    for (let frame = 0; frame < 60; frame++) {
      const t = 180 + frame / 30;
      const delta =
        phase.at(clip, t + 1 / 30, features, [], rate) - phase.at(clip, t, features, [], rate);
      expect(delta).toBeGreaterThan(0);
      expect(delta).toBeLessThanOrEqual(1 / 30 + 1e-9);
    }
  });

  it("is independent of the order in which times are requested", () => {
    const features = createFeatureSampler(null, grid);
    const clip = createVisualClip(0, 60);
    const rate = (t: number) => features("beat", t);
    const seeked = new PhaseIntegrator();
    const late = seeked.at(clip, 42.42, features, [], rate);
    const early = seeked.at(clip, 1.01, features, [], rate);
    const played = new PhaseIntegrator();
    expect(played.at(clip, 1.01, features, [], rate)).toBe(early);
    expect(played.at(clip, 42.42, features, [], rate)).toBe(late);
  });

  it("rebuilds when a param the rate depends on changes", () => {
    const phase = new PhaseIntegrator();
    const features = createFeatureSampler(null, grid);
    const clip = createVisualClip(0, 60);
    phase.at(clip, 10, features, ["speed"], () => 1);
    const edited = { ...clip, params: { ...clip.params, speed: 2 } };
    expect(phase.at(edited, 10, features, ["speed"], () => 2)).toBeCloseTo(20);
  });
});
