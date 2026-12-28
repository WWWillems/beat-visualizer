import { describe, expect, it } from "vitest";
import { createEmptyProject } from "@/model/defaults";
import {
  createPublishDraft,
  parseTags,
  type PublishDraft,
  toVideoResource,
  validatePublishDraft,
} from "@/publish/metadata";
import { DEFAULT_APP_SETTINGS } from "@/settings/defaults";

const NOW = new Date("2027-01-01T12:00").getTime();
const draft: PublishDraft = {
  title: "Night Drive",
  description: "Out now",
  tags: "visualizer, night drive",
  visibility: "private",
  publishAt: "",
  madeForKids: false,
};

describe("createPublishDraft", () => {
  it("fills in artist, song, message and links, and starts private", () => {
    const project = { ...createEmptyProject("Untitled"), songName: "Night Drive" };
    const result = createPublishDraft(project, {
      ...DEFAULT_APP_SETTINGS,
      artistName: "Nova",
      website: "https://example.com",
      customMessage: "Out now",
    });
    expect(result.title).toBe("Nova - Night Drive");
    expect(result.description).toBe("Out now\n\nhttps://example.com");
    expect(result.visibility).toBe("private");
  });

  it("falls back to the project name", () => {
    expect(createPublishDraft(createEmptyProject("Demo"), DEFAULT_APP_SETTINGS).title).toBe("Demo");
  });
});

describe("validatePublishDraft", () => {
  it("accepts a normal draft", () => {
    expect(validatePublishDraft(draft, NOW)).toEqual({});
  });

  it("rejects what YouTube would refuse", () => {
    expect(validatePublishDraft({ ...draft, title: " " }, NOW).title).toBeDefined();
    expect(validatePublishDraft({ ...draft, title: "x".repeat(101) }, NOW).title).toBeDefined();
    expect(validatePublishDraft({ ...draft, title: "a <b>" }, NOW).title).toBeDefined();
    // The limit is in bytes: 2000 of these take 6000.
    expect(validatePublishDraft({ ...draft, description: "€".repeat(2000) }, NOW).description).toBeDefined();
    expect(validatePublishDraft({ ...draft, tags: "x".repeat(501) }, NOW).tags).toBeDefined();
  });

  it("requires a future time only when scheduled", () => {
    const scheduled = { ...draft, visibility: "scheduled" as const };
    expect(validatePublishDraft(scheduled, NOW).publishAt).toBeDefined();
    expect(validatePublishDraft({ ...scheduled, publishAt: "2027-01-01T11:59" }, NOW).publishAt).toBeDefined();
    expect(validatePublishDraft({ ...scheduled, publishAt: "2027-01-01T12:01" }, NOW)).toEqual({});
  });
});

describe("toVideoResource", () => {
  it("keeps a scheduled video private until its time", () => {
    const { status } = toVideoResource({ ...draft, visibility: "scheduled", publishAt: "2027-01-02T09:00" });
    expect(status.privacyStatus).toBe("private");
    expect(status.publishAt).toBe(new Date("2027-01-02T09:00").toISOString());
  });

  it("ignores a leftover time when not scheduled", () => {
    const { status } = toVideoResource({ ...draft, visibility: "public", publishAt: "2027-01-02T09:00" });
    expect(status).toEqual({ privacyStatus: "public", selfDeclaredMadeForKids: false });
  });
});

describe("parseTags", () => {
  it("trims, drops empty tags and removes duplicates", () => {
    expect(parseTags(" a, b,,a ")).toEqual(["a", "b"]);
  });
});
