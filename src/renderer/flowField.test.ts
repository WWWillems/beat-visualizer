import { describe, expect, it } from "vitest";
import type { FeatureSampler } from "@/model/evaluate";
import {
  buildFlowPaths,
  FLOW_HISTORY_SIZE,
  FLOW_HISTORY_STEP,
  FLOW_PATH_POINTS,
  type FlowPathInput,
  sampleFlowHistory,
} from "@/renderer/flowField";

const HALF_HEIGHT = 2.1 * Math.tan(Math.PI / 6);

const SMOKE: FlowPathInput = {
  seed: 33017,
  ribbons: 3,
  bristle: 0,
  curl: 0.9,
  spread: 1,
  halfWidth: 0.2,
  phase: 0,
  aspect: 16 / 9,
};
const BRUSH: FlowPathInput = { ...SMOKE, seed: 44026, ribbons: 1, bristle: 1, curl: 0.42 };
const ASPECTS = [16 / 9, 1, 4 / 5, 9 / 16];

function points(paths: Float32Array): [number, number][] {
  return Array.from({ length: paths.length / 4 }, (_, i) => [paths[i * 4], paths[i * 4 + 1]]);
}

function meanDistance(a: Float32Array, b: Float32Array): number {
  const other = points(b);
  const distances = points(a).map(([x, y], i) => Math.hypot(x - other[i][0], y - other[i][1]));
  return distances.reduce((sum, d) => sum + d, 0) / distances.length;
}

describe("buildFlowPaths", () => {
  it("is a pure function of its input (preview/export parity)", () => {
    expect(buildFlowPaths(SMOKE)).toEqual(buildFlowPaths({ ...SMOKE }));
    expect(buildFlowPaths(SMOKE)).toHaveLength(FLOW_PATH_POINTS * SMOKE.ribbons * 4);
  });

  it("gives different seeds visibly different compositions", () => {
    for (const base of [SMOKE, BRUSH]) {
      for (let seed = 1; seed < 8; seed++) {
        const distance = meanDistance(
          buildFlowPaths({ ...base, seed }),
          buildFlowPaths({ ...base, seed: seed + 1 }),
        );
        expect(distance).toBeGreaterThan(0.1);
      }
    }
  });

  it("keeps brush strokes inside the frame and fills it in every aspect ratio", () => {
    for (const aspect of ASPECTS) {
      for (let seed = 1; seed <= 40; seed++) {
        const all = points(buildFlowPaths({ ...BRUSH, seed, aspect, halfWidth: 0.12 * Math.sqrt(aspect) }));
        const x = Math.max(...all.map((p) => Math.abs(p[0]))) / (HALF_HEIGHT * aspect);
        const y = Math.max(...all.map((p) => Math.abs(p[1]))) / HALF_HEIGHT;
        expect(Math.max(x, y)).toBeLessThan(1);
        expect(Math.max(x, y)).toBeGreaterThan(0.6);
      }
    }
  });

  it("moves smoothly with phase, without jumps between frames", () => {
    for (const phase of [0, 3, 200]) {
      const step = meanDistance(
        buildFlowPaths({ ...SMOKE, phase }),
        buildFlowPaths({ ...SMOKE, phase: phase + 0.02 }),
      );
      expect(step).toBeGreaterThan(0);
      expect(step).toBeLessThan(0.01);
    }
  });

  it("returns unit normals", () => {
    const paths = buildFlowPaths(BRUSH);
    for (let i = 0; i < paths.length; i += 4) {
      expect(Math.hypot(paths[i + 2], paths[i + 3])).toBeCloseTo(1, 4);
    }
  });
});

describe("sampleFlowHistory", () => {
  /** A short bass hit at t = 1s. */
  const hit: FeatureSampler = (source, time) =>
    source === "bass" ? Math.max(0, 1 - Math.abs(time - 1) / 0.1) : 0;

  function hitDelay(time: number): number {
    const history = new Float32Array(FLOW_HISTORY_SIZE * 2);
    const shift = sampleFlowHistory(hit, time, history);
    let weighted = 0;
    let total = 0;
    for (let i = 0; i < FLOW_HISTORY_SIZE; i++) {
      weighted += (i - shift) * history[i * 2];
      total += history[i * 2];
    }
    return (weighted / total) * FLOW_HISTORY_STEP;
  }

  it("carries a hit away from the head at constant speed", () => {
    for (const time of [1.3, 1.307, 1.5, 1.913]) {
      expect(hitDelay(time)).toBeCloseTo(time - 1, 5);
    }
  });
});
