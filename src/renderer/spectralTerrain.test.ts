import { describe, expect, it } from "vitest";
import {
  createTerrainLayout,
  ridgeBirthTime,
  ridgeElevation,
  ridgeRate,
  smoothBin,
  spectralTerrainRidge,
} from "@/renderer/spectralTerrain";

const bins = new Float32Array(64).map((_, i) => 0.9 - 0.7 * (i / 63));

describe("spectralTerrainRidge", () => {
  it("preserves peak ordering under high contrast instead of hard-clipping", () => {
    const mid = spectralTerrainRidge(0.5, 2.5);
    const high = spectralTerrainRidge(0.8, 2.5);
    const peak = spectralTerrainRidge(1, 2.5);

    expect(mid).toBeLessThan(high);
    expect(high).toBeLessThan(peak);
  });
});

describe("ridgeRate", () => {
  it("moves less than half a ridge per frame at 30 fps for every history", () => {
    for (const history of [0.1, 1.4, 3]) {
      expect(ridgeRate(history) / 30).toBeLessThan(0.5);
    }
    expect(ridgeRate(3)).toBeLessThan(ridgeRate(0.1));
  });
});

describe("ridgeBirthTime", () => {
  // Speed varies between 2 and 6 ridges per second.
  const travelled = (time: number) => 4 * (time - 5) + 2 * (1 - Math.cos(time - 5));

  it("inverts the travelled distance", () => {
    const born = ridgeBirthTime(17, 5, 12, 4, travelled);
    expect(travelled(born)).toBeCloseTo(17, 2);
  });

  it("keeps a ridge's time fixed while the song plays on", () => {
    const born = ridgeBirthTime(17, 5, 10, 4, travelled);
    for (const now of [10.033, 13.7, 240]) {
      expect(ridgeBirthTime(17, 5, now, 4, travelled)).toBe(born);
    }
  });

  it("extends the terrain to before the clip start", () => {
    expect(ridgeBirthTime(0, 5, 5, 4, travelled)).toBe(5);
    expect(ridgeBirthTime(-8, 5, 5, 4, travelled)).toBe(3);
  });
});

describe("smoothBin", () => {
  it("turns a hard step between bins into a gradual slope", () => {
    const step = new Float32Array([0, 0, 0, 0, 1, 1, 1, 1]);
    let previous = smoothBin(step, 0);
    for (let position = 0; position <= 7; position += 0.1) {
      const value = smoothBin(step, position);
      expect(value - previous).toBeGreaterThanOrEqual(-1e-9);
      expect(value - previous).toBeLessThan(0.08);
      previous = value;
    }
    expect(previous).toBeCloseTo(1, 1);
  });
});

describe("ridgeElevation", () => {
  const layout = createTerrainLayout(70419);
  const profile = (seed: number) =>
    Array.from({ length: 101 }, (_, i) =>
      ridgeElevation(bins, i / 50 - 1, 12, 2.4, createTerrainLayout(seed)),
    );

  it("fades to the ground at both edges", () => {
    expect(ridgeElevation(bins, -1, 3, 2.4, layout)).toBe(0);
    expect(ridgeElevation(bins, 1, 3, 2.4, layout)).toBe(0);
    expect(ridgeElevation(bins, 0.98, 3, 2.4, layout)).toBeLessThan(0.02);
  });

  it("never drops below the ground, even in silence", () => {
    const silence = new Float32Array(64);
    for (let x = -1; x <= 1; x += 0.05) {
      expect(ridgeElevation(silence, x, -7, 2.4, layout)).toBeGreaterThanOrEqual(0);
    }
  });

  it("is repeatable per seed and different between seeds", () => {
    expect(profile(1)).toEqual(profile(1));
    const other = profile(2);
    const change = profile(1).reduce((sum, value, i) => sum + Math.abs(value - other[i]), 0) / 101;
    expect(change).toBeGreaterThan(0.03);
  });
});
