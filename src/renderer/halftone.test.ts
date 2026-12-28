import { describe, expect, it } from "vitest";
import { createFeatureSampler } from "@/audio/features";
import type { FeatureSampler } from "@/model/evaluate";
import {
  halftoneDotRadius,
  MAX_DOT_RADIUS,
  MIN_DOT_RADIUS,
  PULSE_STEP,
  PulseHistory,
} from "@/renderer/halftone";

describe("halftoneDotRadius", () => {
  it("grows monotonically with field amplitude", () => {
    const low = halftoneDotRadius(0.1, 0.45, 0);
    const mid = halftoneDotRadius(0.5, 0.45, 0);
    const high = halftoneDotRadius(0.9, 0.45, 0);

    expect(low).toBeLessThan(mid);
    expect(mid).toBeLessThan(high);
  });

  it("clamps amplitude so out-of-range input cannot blow up the radius", () => {
    const max = halftoneDotRadius(1, 0.5, 0);
    expect(halftoneDotRadius(5, 0.5, 0)).toBeCloseTo(max);
    expect(halftoneDotRadius(-2, 0.5, 0)).toBeCloseTo(halftoneDotRadius(0, 0.5, 0));
  });

  it("lets bass swell the dot radius", () => {
    expect(halftoneDotRadius(0.5, 0.45, 1)).toBeGreaterThan(halftoneDotRadius(0.5, 0.45, 0));
  });

  it("keeps every dot visible and inside its own cell", () => {
    expect(halftoneDotRadius(0, 0.1, 0)).toBeCloseTo(MIN_DOT_RADIUS);
    expect(halftoneDotRadius(1, 0.7, 1)).toBeLessThan(MAX_DOT_RADIUS);
    expect(MAX_DOT_RADIUS).toBeLessThan(0.5);
  });
});

describe("PulseHistory", () => {
  // Steps per beat at 120 BPM.
  const beat = Math.round(0.5 / PULSE_STEP);
  const beats = createFeatureSampler(null, { bpm: 120, offset: 0 });

  it("peaks on beats and fades before the next one", () => {
    const history = new PulseHistory();
    const peak = history.at(beats, beat * 8);
    expect(peak).toBeGreaterThan(0.15);
    expect(history.at(beats, beat * 9 - 2)).toBeLessThan(peak * 0.35);
  });

  it("does not depend on the order steps are read in", () => {
    const steps = Array.from({ length: 60 }, (_, i) => i + 30);
    const forward = new PulseHistory();
    const backward = new PulseHistory();
    const a = steps.map((step) => forward.at(beats, step));
    const b = [...steps].reverse().map((step) => backward.at(beats, step)).reverse();
    expect(b).toEqual(a);
  });

  it("ignores a sustained level", () => {
    const constant: FeatureSampler = () => 0.9;
    const beatPeak = new PulseHistory().at((s, t) => (s === "bass" ? 1 : beats(s, t)), beat * 8);
    expect(new PulseHistory().at(constant, 300)).toBeLessThan(beatPeak * 0.5);
  });

  it("starts over when the features change", () => {
    const history = new PulseHistory();
    history.at(beats, beat * 8);
    expect(history.at(() => 0, beat * 8)).toBe(0);
  });
});
