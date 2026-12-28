import { describe, expect, it } from "vitest";
import { createEmptyProject, createVisualClip } from "@/model/defaults";
import { migrateProject, UnsupportedSchemaError } from "@/model/schema";
import { SCHEMA_VERSION } from "@/model/types";

describe("migrateProject", () => {
  it("passes a current-version project through unchanged", () => {
    const project = createEmptyProject("Test");
    const migrated = migrateProject(JSON.parse(JSON.stringify(project)));
    expect(migrated).toEqual(project);
  });

  it("rejects documents from a newer schema version", () => {
    const doc = { ...createEmptyProject(), schemaVersion: SCHEMA_VERSION + 1 };
    expect(() => migrateProject(doc)).toThrow(UnsupportedSchemaError);
  });

  it("survives a JSON serialization round trip", () => {
    const project = createEmptyProject("Round Trip");
    const roundTripped = migrateProject(JSON.parse(JSON.stringify(project)));
    expect(roundTripped.id).toBe(project.id);
    expect(roundTripped.tracks).toHaveLength(3);
  });

  it("migrates version 1 projects by adding songName", () => {
    const legacy = createEmptyProject("Legacy") as unknown as Record<string, unknown>;
    delete legacy.songName;
    legacy.schemaVersion = 1;

    const migrated = migrateProject(legacy);

    expect(migrated.schemaVersion).toBe(SCHEMA_VERSION);
    expect(migrated.songName).toBe("");
  });

  it("migrates version 2 projects after adding the onset modulation source", () => {
    const legacy = createEmptyProject("Legacy") as unknown as Record<string, unknown>;
    legacy.schemaVersion = 2;

    const migrated = migrateProject(legacy);

    expect(migrated.schemaVersion).toBe(SCHEMA_VERSION);
  });

  it("migrates version 3 projects after adding optional look provenance", () => {
    const legacy = createEmptyProject("Legacy");
    legacy.schemaVersion = 3;
    const visualTrack = legacy.tracks.find((track) => track.type === "visual");
    if (visualTrack?.type === "visual") {
      visualTrack.clips.push(createVisualClip(0, 4));
    }
    const clip = visualTrack?.clips[0];
    if (clip?.type === "visual") {
      delete clip.lookId;
    }

    const migrated = migrateProject(legacy);

    expect(migrated.schemaVersion).toBe(SCHEMA_VERSION);
    const migratedVisualTrack = migrated.tracks.find((track) => track.type === "visual");
    const migratedClip = migratedVisualTrack?.clips[0];
    if (migratedClip?.type === "visual") {
      expect(migratedClip.lookId).toBeUndefined();
    }
  });

  it("migrates version 4 clips to the shape their look now needs", () => {
    const migrateClip = (lookId: string, params: Record<string, number>) => {
      const legacy = createEmptyProject("Legacy");
      legacy.schemaVersion = 4;
      const track = legacy.tracks.find((t) => t.type === "visual");
      if (track?.type !== "visual") throw new Error("missing visual track");
      track.clips.push({ ...createVisualClip(0, 4), lookId, params });
      const migrated = migrateProject(legacy).tracks.find((t) => t.type === "visual");
      return migrated?.type === "visual" ? migrated.clips[0].params : undefined;
    };

    expect(migrateClip("radial-spoked-tunnel", { trail: 0.9 })).toEqual({ form: 2, trail: 0 });
    expect(migrateClip("radial-spoked-tunnel", { trail: 0.5 })).toEqual({ form: 2, trail: 0.5 });
    expect(migrateClip("flow-brush-stroke", { size: 2 })).toEqual({ ribbons: 1, bristle: 1, size: 2 });
    expect(migrateClip("particle-soft-cloud", { size: 2 })).toEqual({ orbits: 0, size: 2 });
    expect(migrateClip("radial-starburst", { trail: 0.68 })).toEqual({ trail: 0.68 });
  });
});
