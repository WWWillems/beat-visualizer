import { describe, expect, it } from "vitest";
import type { AudioAnalysis } from "@/audio/analysisTypes";
import { createFeatureSampler } from "@/audio/features";
import type { FeatureSampler } from "@/model/evaluate";
import { ZERO_FEATURES } from "@/model/evaluate";
import {
  buildRays,
  buildShards,
  emissionPulses,
  findPulses,
  pulseSlot,
  radialForm,
  trailDecay,
} from "@/renderer/radialBurst";

const beats: FeatureSampler = createFeatureSampler(null as AudioAnalysis | null, { bpm: 120, offset: 0.1 });

describe("findPulses", () => {
  it("recovers beat times from the pulse feature", () => {
    const times = findPulses(beats, "beat", 1, 3, 0.2).map((pulse) => pulse.time);
    expect(times).toHaveLength(4);
    [1.1, 1.6, 2.1, 2.6].forEach((time, i) => expect(times[i]).toBeCloseTo(time, 3));
  });

  it("gives a hit the same time and strength in every later frame", () => {
    for (let t = 1.101; t < 2.5; t += 0.0137) {
      const hit = findPulses(beats, "beat", t - 1.4, t, 0.2).find((p) => Math.abs(p.time - 1.1) < 0.01);
      expect(hit?.time).toBe(findPulses(beats, "beat", 0, 3, 0.2)[2].time);
      expect(hit?.strength).toBeGreaterThan(0.99);
    }
  });

  it("does not report a hit before it happens", () => {
    expect(findPulses(beats, "beat", 1, 1.09, 0.2)).toHaveLength(0);
  });
});

describe("emissionPulses", () => {
  it("keeps idling through silence and constant features", () => {
    expect(emissionPulses(ZERO_FEATURES, "beat", 0, 2, 0.2).map((p) => p.time)).toEqual([0.5, 1, 1.5, 2]);
    expect(emissionPulses(() => 1, "beat", 0, 1, 0.2).every((p) => p.strength === 1)).toBe(true);
  });

  it("adds no idle pulses while the song has beats", () => {
    expect(emissionPulses(beats, "beat", 2, 4, 0.2)).toEqual(findPulses(beats, "beat", 2, 4, 0.2));
  });

  it("keeps waves already on their way when the first beat arrives", () => {
    const late = createFeatureSampler(null, { bpm: 120, offset: 3.2 });
    const before = emissionPulses(late, "beat", 1, 3.19, 0.2);
    const after = emissionPulses(late, "beat", 1, 3.21, 0.2);
    expect(after.slice(0, before.length)).toEqual(before);
    expect(after).toHaveLength(before.length + 1);
  });
});

describe("pulse slots", () => {
  it("never puts two live hits in one slot", () => {
    const slot = 0.25;
    for (let start = 0; start < 6; start += 0.07) {
      const used = Array.from({ length: 11 }, (_, i) => pulseSlot(start + i * slot, slot));
      expect(new Set(used).size).toBe(used.length);
    }
    expect(pulseSlot(-0.1, slot)).toBeGreaterThanOrEqual(0);
  });
});

describe("radial geometry", () => {
  it("is deterministic per seed and differs between seeds", () => {
    for (const build of [(s: number) => buildShards(9, s), (s: number) => buildRays(12, 0.1, s)]) {
      const values = (seed: number) => Array.from(build(seed).getAttribute("position").array);
      const random = (seed: number) => {
        const geometry = build(seed);
        const name = geometry.hasAttribute("aRay") ? "aRay" : "aShard";
        return Array.from(geometry.getAttribute(name).array);
      };
      expect(values(1)).toEqual(values(1));
      expect(random(1)).not.toEqual(random(2));
      expect(values(1).every(Number.isFinite)).toBe(true);
    }
  });

  it("keeps resting shards inside the ring", () => {
    const geometry = buildShards(11, 5);
    const position = geometry.getAttribute("position");
    const center = geometry.getAttribute("aCenter");
    for (let i = 0; i < position.count; i++) {
      const radius = Math.hypot(position.getX(i) + center.getX(i), position.getY(i) + center.getY(i));
      expect(radius).toBeLessThan(1.001);
      expect(radius).toBeGreaterThan(0.6);
    }
  });
});

describe("radial params", () => {
  it("maps any form value to a known form", () => {
    expect([-1, 0, 1.2, 2, 3, 9].map(radialForm)).toEqual(["rays", "rays", "rings", "tunnel", "shards", "shards"]);
  });

  it("decays trails equally at any frame rate", () => {
    expect(trailDecay(0.8, 1 / 60) ** 2).toBeCloseTo(trailDecay(0.8, 1 / 30), 10);
    expect(trailDecay(0, 1 / 30)).toBe(0);
  });
});
