import { describe, expect, it } from "vitest";
import type { FeatureSampler } from "@/model/evaluate";
import {
  createOrbits,
  createPuffs,
  hitStrength,
  ORBIT_COUNT,
  particleAudioGates,
  particleVisualEnergy,
  PUFF_COUNT,
  ripple,
} from "@/renderer/particleField";

describe("particleVisualEnergy", () => {
  it("uses rms as the main signal with bass and onset accents", () => {
    const silent = particleVisualEnergy(() => 0, 1);
    const energetic = particleVisualEnergy((source) => {
      switch (source) {
        case "rms":
          return 0.5;
        case "bass":
          return 0.4;
        case "bar":
        case "section":
        case "onset":
          return 0.8;
        case "mid":
        case "high":
        case "beat":
          return 0;
        default: {
          const exhaustive: never = source;
          throw new Error(`Unhandled modulation source: ${String(exhaustive)}`);
        }
      }
    }, 1);

    expect(silent).toBe(0);
    expect(energetic).toBeGreaterThan(0.7);
  });
});

describe("particleAudioGates", () => {
  it("keeps default-reactive silence mostly still and dim", () => {
    const gates = particleAudioGates(0, 0.8);

    expect(gates.motion).toBeGreaterThanOrEqual(0.05);
    expect(gates.motion).toBeLessThanOrEqual(0.1);
    expect(gates.brightness).toBeGreaterThanOrEqual(0.15);
    expect(gates.brightness).toBeLessThanOrEqual(0.25);
  });

  it("preserves full motion and brightness on peaks", () => {
    const gates = particleAudioGates(1, 0.8);

    expect(gates.motion).toBe(1);
    expect(gates.brightness).toBe(1);
  });

  it("lets zero reactivity keep current autonomous behavior", () => {
    const gates = particleAudioGates(0, 0);

    expect(gates.motion).toBe(1);
    expect(gates.brightness).toBe(1);
  });
});

describe("orbit and cloud layout", () => {
  it("is the same for equal seeds and varies between seeds", () => {
    expect(createOrbits(7)).toEqual(createOrbits(7));
    expect(createOrbits(7)).not.toEqual(createOrbits(8));
    expect(createPuffs(7)).toEqual(createPuffs(7));
    expect(createPuffs(7)).not.toEqual(createPuffs(8));
  });

  it("matches the array sizes the shader declares", () => {
    expect(createOrbits(1)).toHaveLength(ORBIT_COUNT);
    expect(createPuffs(1)).toHaveLength(PUFF_COUNT);
  });
});

describe("hitStrength", () => {
  it("ignores the beat grid during silence", () => {
    const silence: FeatureSampler = (source) => (source === "beat" || source === "bar" ? 1 : 0);

    expect(hitStrength(silence, 0)).toBe(0);
  });
});

describe("ripple", () => {
  // One hit at t = 1, over a steady level.
  const oneHit: FeatureSampler = (source, time) => {
    if (source === "beat") return time >= 1 ? Math.exp(-(time - 1) * 20) : 0;
    return source === "rms" || source === "bass" ? 0.8 : 0;
  };
  const brightestStep = (time: number) => {
    const steps = ripple(oneHit, time, new Array<number>(16).fill(0));
    return steps.indexOf(Math.max(...steps));
  };

  it("carries a hit from the centre outward", () => {
    expect(brightestStep(1)).toBe(0);
    expect(brightestStep(1.2)).toBeGreaterThan(4);
    expect(brightestStep(1.4)).toBeGreaterThan(brightestStep(1.2));
  });
});
