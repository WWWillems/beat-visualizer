import type { Project } from "@/model/types";
import type { AppSettings } from "@/settings/types";

export type PublishVisibility = "private" | "unlisted" | "public" | "scheduled";

/** What the publish form edits. */
export interface PublishDraft {
  title: string;
  description: string;
  /** Comma-separated. */
  tags: string;
  visibility: PublishVisibility;
  /** Local date and time as given by a `datetime-local` input; only used when scheduled. */
  publishAt: string;
  madeForKids: boolean;
}

export type PublishDraftErrors = Partial<
  Record<"title" | "description" | "tags" | "publishAt", string>
>;

/** The `video` resource sent to the YouTube Data API. */
export interface YouTubeVideoResource {
  snippet: { title: string; description: string; tags: string[]; categoryId: string };
  status: {
    privacyStatus: "private" | "unlisted" | "public";
    publishAt?: string;
    selfDeclaredMadeForKids: boolean;
  };
}

export const MAX_TITLE_LENGTH = 100;
const MAX_DESCRIPTION_BYTES = 5000;
const MAX_TAGS_LENGTH = 500;
const MUSIC_CATEGORY_ID = "10";

export function createPublishDraft(project: Project, settings: AppSettings): PublishDraft {
  const song = project.songName.trim() || project.name.trim();
  const artist = settings.artistName.trim();
  const links = [
    settings.website,
    settings.socials.instagram,
    settings.socials.tiktok,
    settings.socials.snapchat,
    settings.socials.x,
  ]
    .map((link) => link.trim())
    .filter(Boolean);
  return {
    title: artist ? `${artist} - ${song}` : song,
    description: [settings.customMessage.trim(), links.join("\n")].filter(Boolean).join("\n\n"),
    tags: ["visualizer", artist, song].filter(Boolean).join(", "),
    visibility: "private",
    publishAt: "",
    madeForKids: false,
  };
}

export function parseTags(tags: string): string[] {
  return [...new Set(tags.split(",").map((tag) => tag.trim()).filter(Boolean))];
}

/** YouTube counts the commas between tags, and quotes around tags with spaces. */
function tagsLength(tags: string[]): number {
  return tags.reduce(
    (sum, tag) => sum + tag.length + (tag.includes(" ") ? 2 : 0),
    Math.max(0, tags.length - 1),
  );
}

export function validatePublishDraft(draft: PublishDraft, now: number): PublishDraftErrors {
  const errors: PublishDraftErrors = {};
  const title = draft.title.trim();
  if (!title) errors.title = "Enter a title.";
  else if (title.length > MAX_TITLE_LENGTH) errors.title = `Use at most ${MAX_TITLE_LENGTH} characters.`;
  else if (/[<>]/.test(title)) errors.title = "YouTube does not allow < or > in titles.";

  if (new TextEncoder().encode(draft.description).length > MAX_DESCRIPTION_BYTES) {
    errors.description = "The description is too long for YouTube.";
  } else if (/[<>]/.test(draft.description)) {
    errors.description = "YouTube does not allow < or > in descriptions.";
  }

  if (tagsLength(parseTags(draft.tags)) > MAX_TAGS_LENGTH) {
    errors.tags = `Use at most ${MAX_TAGS_LENGTH} characters of tags.`;
  }

  if (draft.visibility === "scheduled") {
    const time = new Date(draft.publishAt).getTime();
    if (Number.isNaN(time)) errors.publishAt = "Choose a date and time.";
    // YouTube publishes at once when the time has already passed.
    else if (time <= now) errors.publishAt = "Choose a time in the future.";
  }
  return errors;
}

export function toVideoResource(draft: PublishDraft): YouTubeVideoResource {
  const scheduled = draft.visibility === "scheduled";
  return {
    snippet: {
      title: draft.title.trim(),
      description: draft.description.trim(),
      tags: parseTags(draft.tags),
      categoryId: MUSIC_CATEGORY_ID,
    },
    status: {
      // A scheduled video has to be private until YouTube releases it.
      privacyStatus: draft.visibility === "scheduled" ? "private" : draft.visibility,
      ...(scheduled ? { publishAt: new Date(draft.publishAt).toISOString() } : {}),
      selfDeclaredMadeForKids: draft.madeForKids,
    },
  };
}
