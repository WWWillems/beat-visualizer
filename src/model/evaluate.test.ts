import { describe, expect, it } from "vitest";
import { evaluateKeyframes, evaluateParam, ZERO_FEATURES } from "@/model/evaluate";
import type { FeatureSampler } from "@/model/evaluate";
import type { Keyframe, VisualClip } from "@/model/types";

function clip(overrides: Partial<VisualClip> = {}): VisualClip {
  return {
    id: "c1",
    type: "visual",
    presetId: "particleField",
    start: 10,
    duration: 8,
    seed: 42,
    params: { burst: 0.2 },
    keyframes: {},
    modulations: [],
    ...overrides,
  };
}

describe("evaluateKeyframes", () => {
  const lane: Keyframe[] = [
    { time: 0, value: 0, easing: "linear" },
    { time: 2, value: 1, easing: "linear" },
    { time: 4, value: 1, easing: "step" },
  ];

  it("returns fallback for an empty lane", () => {
    expect(evaluateKeyframes([], 1, 0.7)).toBe(0.7);
  });

  it("clamps before the first and after the last keyframe", () => {
    expect(evaluateKeyframes(lane, -5, 0)).toBe(0);
    expect(evaluateKeyframes(lane, 99, 0)).toBe(1);
  });

  it("interpolates linearly between keyframes", () => {
    expect(evaluateKeyframes(lane, 1, 0)).toBeCloseTo(0.5);
  });

  it("holds the previous value with step easing", () => {
    expect(evaluateKeyframes(lane, 3, 0)).toBe(1);
  });
});

describe("evaluateParam", () => {
  const range = { min: 0, max: 1 };

  it("uses base params when no keyframes or modulations exist", () => {
    const value = evaluateParam(clip(), "burst", 12, range, 0, ZERO_FEATURES);
    expect(value).toBeCloseTo(0.2);
  });

  it("adds audio-reactive modulation scaled by the param range", () => {
    const modulated = clip({
      modulations: [{ id: "m1", param: "burst", source: "rms", amount: 0.5, smoothing: 0 }],
    });
    const features = () => 0.8;
    const value = evaluateParam(modulated, "burst", 12, range, 0, features);
    expect(value).toBeCloseTo(0.2 + 0.8 * 0.5);
  });

  it("clamps the final value to the param range", () => {
    const modulated = clip({
      modulations: [{ id: "m1", param: "burst", source: "rms", amount: 1, smoothing: 0 }],
    });
    const features = () => 1;
    const value = evaluateParam(modulated, "burst", 12, range, 0, features);
    expect(value).toBe(1);
  });

  it("evaluates keyframes in clip-local time", () => {
    const keyframed = clip({
      keyframes: {
        burst: [
          { time: 0, value: 0, easing: "linear" },
          { time: 4, value: 1, easing: "linear" },
        ],
      },
    });
    // Timeline time 12 = clip-local time 2 (clip starts at 10).
    const value = evaluateParam(keyframed, "burst", 12, range, 0, ZERO_FEATURES);
    expect(value).toBeCloseTo(0.5);
  });
});

describe("modulation smoothing", () => {
  const range = { min: 0, max: 1 };
  const at = (features: FeatureSampler, smoothing: number, time: number) =>
    evaluateParam(
      clip({
        params: { burst: 0 },
        modulations: [{ id: "m1", param: "burst", source: "rms", amount: 1, smoothing }],
      }),
      "burst",
      time,
      range,
      0,
      features,
    );
  /** Pulse at t = 12 with the attack and release of the real onset pulse. */
  const pulse: FeatureSampler = (_, time) => {
    const rise = Math.max(0, 1 - (12 - time) / 0.06);
    const fall = (time - 12) / 0.05;
    return time < 12 ? rise * rise * (3 - 2 * rise) : (1 + fall) * Math.exp(-fall);
  };

  it.each([0.01, 0.05, 0.3, 1])("keeps a constant feature unchanged at smoothing %d", (smoothing) => {
    expect(at(() => 0.6, smoothing, 12)).toBeCloseTo(0.6);
  });

  it.each([0.05, 0.16, 0.3, 0.6, 1])("turns a pulse into one smooth hump at smoothing %d", (smoothing) => {
    const values = Array.from({ length: 2000 }, (_, i) => at(pulse, smoothing, 11 + i * 0.001));
    const peak = values.indexOf(Math.max(...values));
    const wrongWay = values.map((value, i) => {
      const change = i === 0 ? 0 : value - values[i - 1];
      return i <= peak ? -change : change;
    });
    expect(Math.max(...wrongWay)).toBeLessThan(1e-4);
  });

  it("keeps the peak of a smoothed pulse close to the beat", () => {
    const values = Array.from({ length: 1000 }, (_, i) => at(pulse, 0.3, 11.5 + i * 0.001));
    const peakTime = 11.5 + values.indexOf(Math.max(...values)) * 0.001;
    expect(Math.abs(peakTime - 12)).toBeLessThan(0.1);
  });

  it("does not depend on evaluation order", () => {
    const times = [11.9, 12, 12.1, 12.2];
    const forward = times.map((time) => at(pulse, 0.3, time));
    const backward = [...times].reverse().map((time) => at(pulse, 0.3, time));
    expect(backward.reverse()).toEqual(forward);
  });
});
