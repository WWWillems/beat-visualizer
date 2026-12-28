import { SCHEMA_VERSION, type Project, type Track } from "@/model/types";

interface ShapeUpgrade {
  /** Params the clip's saved version did not have. */
  added: Record<string, number>;
  /** Old Look trail, too long for the new shape, and its replacement. */
  trail?: { from: number; to: number };
}

const SHAPE_UPGRADES: Record<string, ShapeUpgrade> = {
  "radial-ring-pulse": { added: { form: 1 }, trail: { from: 0.82, to: 0.3 } },
  "radial-spoked-tunnel": { added: { form: 2 }, trail: { from: 0.9, to: 0 } },
  "radial-shattered-halo": { added: { form: 3 }, trail: { from: 0.76, to: 0.2 } },
  "flow-brush-stroke": { added: { ribbons: 1, bristle: 1 } },
  "halftone-pulse-matrix": { added: { rings: 1 } },
};

function addShapeParams(track: Track): Track {
  if (track.type !== "visual") return track;
  return {
    ...track,
    clips: track.clips.map((clip) => {
      const upgrade = clip.lookId ? SHAPE_UPGRADES[clip.lookId] : undefined;
      if (!upgrade) return clip;
      const params = { ...upgrade.added, ...clip.params };
      // A trail the user changed is their choice; keep it.
      if (upgrade.trail && params.trail === upgrade.trail.from) params.trail = upgrade.trail.to;
      return { ...clip, params };
    }),
  };
}

/**
 * Versioned project migrations. Each entry upgrades a project document from
 * version N to N+1. Persisted projects run through every migration between
 * their stored version and SCHEMA_VERSION before being loaded.
 */
const migrations: Record<number, (doc: Record<string, unknown>) => Record<string, unknown>> = {
  1: (doc) => ({
    ...doc,
    songName: typeof doc.songName === "string" ? doc.songName : "",
    schemaVersion: 2,
  }),
  2: (doc) => ({
    ...doc,
    schemaVersion: 3,
  }),
  3: (doc) => ({
    ...doc,
    schemaVersion: 4,
  }),
  // Version 5 adds the "bar" and "section" modulation sources, and params that
  // select a Look's shape. Clips saved without them would change shape.
  4: (doc) => ({
    ...doc,
    tracks: Array.isArray(doc.tracks) ? doc.tracks.map(addShapeParams) : doc.tracks,
    schemaVersion: 5,
  }),
};

export class UnsupportedSchemaError extends Error {
  constructor(version: number) {
    super(
      `Project schema version ${version} is newer than the supported version ${SCHEMA_VERSION}.`,
    );
    this.name = "UnsupportedSchemaError";
  }
}

export function migrateProject(raw: unknown): Project {
  let doc = raw as Record<string, unknown>;
  let version = typeof doc.schemaVersion === "number" ? doc.schemaVersion : 1;

  if (version > SCHEMA_VERSION) {
    throw new UnsupportedSchemaError(version);
  }

  while (version < SCHEMA_VERSION) {
    const migrate = migrations[version];
    if (!migrate) {
      throw new Error(`Missing migration from project schema version ${version}.`);
    }
    doc = migrate(doc);
    version = doc.schemaVersion as number;
  }

  return doc as unknown as Project;
}
