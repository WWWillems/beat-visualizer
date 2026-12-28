import { describe, expect, it } from "vitest";
import { BLOOM_WEIGHTS, bloomLevelSizes, bloomTaps, grainScale } from "@/renderer/postFx";

describe("bloomLevelSizes", () => {
  it("gives a frame the same bloom grid at every resolution", () => {
    const preview = bloomLevelSizes(960, 540);

    expect(bloomLevelSizes(1920, 1080)).toEqual(preview);
    expect(bloomLevelSizes(1280, 720)).toEqual(preview);
    expect(bloomLevelSizes(540, 960)).toEqual(bloomLevelSizes(1080, 1920));
    expect(bloomLevelSizes(192, 192)).toEqual(bloomLevelSizes(1080, 1080));
  });
});

describe("BLOOM_WEIGHTS", () => {
  it("keeps total bloom energy independent of the number of levels", () => {
    expect(BLOOM_WEIGHTS.reduce((sum, weight) => sum + weight, 0)).toBeCloseTo(1);
  });
});

describe("bloomTaps", () => {
  it("leaves no source pixel unsampled up to a 1080x1920 export", () => {
    for (const height of [192, 540, 720, 960, 1080, 1350, 1920]) {
      // Taps span two bloom texels; a bilinear tap averages two pixels.
      const spacing = (2 * (height / 270)) / bloomTaps(height);
      expect(spacing).toBeLessThanOrEqual(2);
    }
  });
});

describe("grainScale", () => {
  it("scales grain cells with the frame's short side", () => {
    expect(grainScale(960, 540)).toEqual({ cellPixels: 1, amplitude: 1 });
    expect(grainScale(1920, 1080)).toEqual({ cellPixels: 2, amplitude: 1 });
    expect(grainScale(1080, 1920)).toEqual({ cellPixels: 2, amplitude: 1 });
  });

  it("fades grain finer than a pixel instead of enlarging it", () => {
    const { cellPixels, amplitude } = grainScale(192, 192);

    expect(cellPixels).toBe(1);
    expect(amplitude).toBeCloseTo(192 / 540);
  });
});
