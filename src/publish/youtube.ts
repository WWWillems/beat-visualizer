import type { YouTubeVideoResource } from "@/publish/metadata";

const API = "https://www.googleapis.com/youtube/v3";
const UPLOAD_API = "https://www.googleapis.com/upload/youtube/v3";
/** Failed attempts in a row, without any progress, before giving up. */
const MAX_RETRIES = 5;

export class YouTubeError extends Error {
  /** True when connecting to Google again can solve it. */
  readonly needsSignIn: boolean;

  constructor(message: string, needsSignIn = false) {
    super(message);
    this.name = "YouTubeError";
    this.needsSignIn = needsSignIn;
  }
}

export class UploadCancelledError extends Error {
  constructor() {
    super("Upload cancelled.");
    this.name = "UploadCancelledError";
  }
}

/** The request got no answer; the server may or may not have received it. */
class ConnectionError extends Error {}

export interface UploadedVideo {
  id: string;
  /** The visibility YouTube applied, which can differ from the requested one. */
  privacyStatus?: string;
}

interface Reply {
  status: number;
  text: string;
  header: (name: string) => string | null;
}

interface SendOptions {
  headers?: Record<string, string>;
  body?: Blob | string;
  signal?: AbortSignal;
  onSent?: (bytes: number) => void;
}

/** XMLHttpRequest, because `fetch` can't report upload progress. */
function send(method: string, url: string, options: SendOptions): Promise<Reply> {
  const { headers = {}, body, signal, onSent } = options;
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new UploadCancelledError());
      return;
    }
    const xhr = new XMLHttpRequest();
    const abort = () => xhr.abort();
    xhr.open(method, url);
    for (const [name, value] of Object.entries(headers)) xhr.setRequestHeader(name, value);
    if (onSent) xhr.upload.onprogress = (event) => onSent(event.loaded);
    xhr.onload = () =>
      resolve({
        status: xhr.status,
        text: xhr.responseText,
        header: (name) => xhr.getResponseHeader(name),
      });
    xhr.onerror = () => reject(new ConnectionError("No connection to YouTube."));
    xhr.onabort = () => reject(new UploadCancelledError());
    xhr.onloadend = () => signal?.removeEventListener("abort", abort);
    signal?.addEventListener("abort", abort);
    xhr.send(body);
  });
}

/** Turns an API error reply into something the user can act on. */
export function youTubeErrorFrom(status: number, text: string): YouTubeError {
  let reason = "";
  let message = "";
  try {
    const { error } = JSON.parse(text) as {
      error?: { message?: string; errors?: { reason?: string }[] };
    };
    reason = error?.errors?.[0]?.reason ?? "";
    message = (error?.message ?? "").replace(/<[^>]*>/g, "");
  } catch {
    // Not every error reply is JSON.
  }
  if (status === 401) return new YouTubeError("Your Google sign-in has expired. Connect again.", true);
  switch (reason) {
    case "quotaExceeded":
    case "rateLimitExceeded":
      return new YouTubeError("The daily YouTube upload quota is used up. Try again tomorrow.");
    case "uploadLimitExceeded":
      return new YouTubeError("Your channel has reached YouTube's upload limit. Try again later.");
    case "youtubeSignupRequired":
      return new YouTubeError("This Google account has no YouTube channel. Use another account.", true);
    case "accessNotConfigured":
      return new YouTubeError("Enable the YouTube Data API v3 in your Google Cloud project.");
    default:
      return new YouTubeError(message || `YouTube returned an error (${status}).`);
  }
}

/** Bytes YouTube has stored, from the `Range` header of an incomplete upload. */
export function receivedBytes(range: string | null): number {
  const match = range?.match(/^bytes=0-(\d+)$/);
  return match ? Number(match[1]) + 1 : 0;
}

export async function fetchChannelName(token: string): Promise<string> {
  const reply = await send("GET", `${API}/channels?part=snippet&mine=true`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (reply.status !== 200) throw youTubeErrorFrom(reply.status, reply.text);
  const { items } = JSON.parse(reply.text) as { items?: { snippet: { title: string } }[] };
  if (!items?.length) {
    throw new YouTubeError("This Google account has no YouTube channel. Use another account.", true);
  }
  return items[0].snippet.title;
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const cancel = () => {
      clearTimeout(timer);
      reject(new UploadCancelledError());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", cancel);
      resolve();
    }, ms);
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
  });
}

function toUploadedVideo(text: string): UploadedVideo {
  const video = JSON.parse(text) as { id: string; status?: { privacyStatus?: string } };
  return { id: video.id, privacyStatus: video.status?.privacyStatus };
}

/**
 * Uploads through one resumable session. After a dropped connection it asks
 * YouTube how much arrived and continues there, so a retry never creates a
 * second video.
 */
export async function uploadVideo(
  token: string,
  file: Blob,
  video: YouTubeVideoResource,
  signal: AbortSignal,
  onProgress: (fraction: number) => void,
): Promise<UploadedVideo> {
  const start = await send("POST", `${UPLOAD_API}/videos?uploadType=resumable&part=snippet,status`, {
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json; charset=UTF-8",
      "X-Upload-Content-Length": String(file.size),
      "X-Upload-Content-Type": "video/mp4",
    },
    body: JSON.stringify(video),
    signal,
  });
  if (start.status !== 200) throw youTubeErrorFrom(start.status, start.text);
  const session = start.header("Location");
  if (!session) throw new YouTubeError("YouTube did not start the upload. Try again.");

  let offset = 0;
  let failures = 0;
  let askFirst = false;
  for (;;) {
    try {
      const from = offset;
      const reply = askFirst
        ? await send("PUT", session, {
            headers: { "Content-Range": `bytes */${file.size}` },
            signal,
          })
        : await send("PUT", session, {
            headers: { "Content-Range": `bytes ${from}-${file.size - 1}/${file.size}` },
            body: file.slice(from, file.size, "video/mp4"),
            signal,
            onSent: (bytes) => onProgress(Math.min(1, (from + bytes) / file.size)),
          });
      if (reply.status === 200 || reply.status === 201) return toUploadedVideo(reply.text);
      if (reply.status === 308) {
        const received = receivedBytes(reply.header("Range"));
        if (received > offset) failures = 0;
        else if (!askFirst) failures++;
        offset = received;
        askFirst = false;
        onProgress(offset / file.size);
      } else if (reply.status >= 500) {
        failures++;
        askFirst = true;
      } else {
        throw youTubeErrorFrom(reply.status, reply.text);
      }
    } catch (error) {
      if (!(error instanceof ConnectionError)) throw error;
      failures++;
      askFirst = true;
    }
    if (failures > MAX_RETRIES) {
      throw new YouTubeError(
        "The connection to YouTube was lost. Check YouTube Studio for the video before trying again.",
      );
    }
    if (failures > 0) await delay(500 * 2 ** failures, signal);
  }
}

export async function setVideoThumbnail(token: string, videoId: string, image: Blob): Promise<void> {
  const reply = await send(
    "POST",
    `${UPLOAD_API}/thumbnails/set?uploadType=media&videoId=${encodeURIComponent(videoId)}`,
    { headers: { Authorization: `Bearer ${token}`, "Content-Type": image.type }, body: image },
  );
  if (reply.status !== 200) throw youTubeErrorFrom(reply.status, reply.text);
}
