import { describe, expect, it } from "vitest";
import { SEED_OFFSET_RANGE, seedVariation } from "@/renderer/fullscreenPreset";

const SEEDS = [0, 1, 2, 30259, 41011, 2 ** 31, 2 ** 32 - 1];

describe("seedVariation", () => {
  it("is deterministic per seed", () => {
    expect(seedVariation(30259)).toEqual(seedVariation(30259));
  });

  it("keeps offsets small enough for float precision and traits in 0..1", () => {
    for (const seed of SEEDS) {
      const { offset, traits } = seedVariation(seed);
      for (const value of offset) {
        expect(value).toBeGreaterThanOrEqual(0);
        expect(value).toBeLessThan(SEED_OFFSET_RANGE);
      }
      for (const value of traits) {
        expect(value).toBeGreaterThanOrEqual(0);
        expect(value).toBeLessThan(1);
      }
    }
  });

  it("gives neighboring seeds unrelated variations", () => {
    const offsets = SEEDS.map((seed) => seedVariation(seed).offset.join());
    expect(new Set(offsets).size).toBe(SEEDS.length);
    const [a, b] = [seedVariation(1).offset, seedVariation(2).offset];
    expect(Math.hypot(a[0] - b[0], a[1] - b[1])).toBeGreaterThan(4);
  });
});
