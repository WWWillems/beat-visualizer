import { describe, expect, it } from "vitest";
import { sectionEnergy } from "@/audio/section";

const RATE = 40;

/** Energy curve with a 120 BPM ripple on top of the level at each time. */
function curve(seconds: number, level: (time: number) => number): Float32Array {
  return Float32Array.from({ length: seconds * RATE }, (_, i) => {
    const time = i / RATE;
    return level(time) * (0.4 + 0.6 * Math.exp(-(time % 0.5) * 8));
  });
}

function section(raw: Float32Array): (time: number) => number {
  const out = sectionEnergy([raw], [1e-3], RATE);
  expect(out.length).toBe(raw.length);
  expect(out.every((value) => value >= 0 && value <= 1)).toBe(true);
  return (time) => out[Math.floor(time * RATE)];
}

/** Quiet verse to 30 s, build to 45 s, drop to 90 s. */
const song = (time: number) => (time < 30 ? 0.25 : time < 45 ? 0.25 + (time - 30) * 0.02 : 1);

describe("sectionEnergy", () => {
  it("is low in the verse, rises through the build and is high in the drop", () => {
    const at = section(curve(90, song));
    expect(at(15)).toBeLessThan(0.1);
    expect(at(43)).toBeGreaterThan(at(38));
    expect(at(38)).toBeGreaterThan(at(32));
    expect(at(43)).toBeLessThan(0.7);
    expect(at(70)).toBeGreaterThan(0.9);
  });

  it("rises quickly at a drop but not in a single step", () => {
    const at = section(curve(60, (time) => (time < 30 ? 0.2 : 1)));
    expect(at(29)).toBeLessThan(0.1);
    expect(at(31)).toBeGreaterThan(0.9);
    expect(at(30.1) - at(30)).toBeLessThan(0.25);
  });

  it("holds still through beats, fills and one-bar breaks", () => {
    const at = section(curve(90, (time) => (time > 70 && time < 72 ? 0 : song(time))));
    for (let time = 55; time < 88; time += 0.1) expect(at(time)).toBeGreaterThan(0.9);
  });

  it("separates verse and drop after a long silent intro", () => {
    const at = section(curve(120, (time) => (time < 30 ? 0 : song(time - 30))));
    expect(at(10)).toBe(0);
    expect(at(45)).toBeLessThan(0.1);
    expect(at(100)).toBeGreaterThan(0.9);
  });

  it("does not exaggerate small level differences", () => {
    const at = section(curve(60, (time) => (time < 30 ? 0.9 : 1)));
    expect(at(15)).toBeGreaterThan(0.8);
  });

  it("is zero for silence and ignores curves below their floor", () => {
    expect(Math.max(...sectionEnergy([new Float32Array(400)], [1e-3], RATE))).toBe(0);
    const loud = curve(60, song);
    const unused = curve(60, () => 1e-5);
    expect(sectionEnergy([loud, unused], [1e-3, 1e-3], RATE)).toEqual(
      sectionEnergy([loud], [1e-3], RATE),
    );
  });
});
