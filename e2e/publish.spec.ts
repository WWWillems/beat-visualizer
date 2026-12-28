/// <reference types="node" />

import { expect, type Page, test } from "@playwright/test";
import path from "node:path";
import { fileURLToPath } from "node:url";

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "beat120.wav");
const SESSION_URL = "https://www.googleapis.com/upload/youtube/v3/session";
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Expose-Headers": "Location, Range",
};
/** What the fake YouTube has stored when the connection drops. */
const RECEIVED = 100_000;

const SCOPES =
  "https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly";

interface FakeYouTube {
  created: { snippet: { title: string }; status: Record<string, unknown> }[];
  ranges: string[];
  thumbnails: number;
}

async function fakeYouTube(page: Page, scopes = SCOPES): Promise<FakeYouTube> {
  const calls: FakeYouTube = { created: [], ranges: [], thumbnails: 0 };
  await page.route("https://accounts.google.com/gsi/client", (route) =>
    route.fulfill({
      contentType: "text/javascript",
      body: `window.google = { accounts: { oauth2: {
        initTokenClient: (config) => ({ requestAccessToken: () => config.callback(
          { access_token: "token", expires_in: 3600, scope: ${JSON.stringify(scopes)} }) }),
        revoke: () => {},
      } } };`,
    }),
  );
  await page.route("https://www.googleapis.com/**", async (route) => {
    const request = route.request();
    const url = request.url();
    if (url.includes("/channels?")) {
      await route.fulfill({ headers: CORS, json: { items: [{ snippet: { title: "Test Channel" } }] } });
    } else if (url.includes("/videos?uploadType=resumable")) {
      calls.created.push(request.postDataJSON());
      await route.fulfill({ headers: { ...CORS, Location: SESSION_URL }, body: "" });
    } else if (url === SESSION_URL) {
      const range = (await request.headerValue("content-range")) ?? "";
      calls.ranges.push(range);
      if (calls.ranges.length === 1) {
        await route.abort("connectionreset");
      } else if (range.startsWith("bytes */")) {
        await route.fulfill({ status: 308, headers: { ...CORS, Range: `bytes=0-${RECEIVED - 1}` } });
      } else {
        await route.fulfill({
          headers: CORS,
          json: { id: "video123", status: { privacyStatus: "private" } },
        });
      }
    } else if (url.includes("/thumbnails/set")) {
      calls.thumbnails++;
      await route.fulfill({ headers: CORS, json: {} });
    } else {
      await route.abort();
    }
  });
  return calls;
}

async function openPublish(page: Page) {
  await page.goto("/");
  await page.locator('input[accept*="audio"]').first().setInputFiles(FIXTURE);
  await expect(page.locator("#bpm")).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: "Publish", exact: true }).click();
}

test("publish renders, resumes a dropped upload, and links to one private video", async ({ page }) => {
  test.setTimeout(180_000);
  const calls = await fakeYouTube(page);
  await openPublish(page);

  const upload = page.getByRole("button", { name: "Render and upload" });
  await expect(upload).toBeDisabled();
  await page.getByRole("button", { name: "Connect YouTube" }).click();
  await expect(page.getByText("Test Channel")).toBeVisible();

  // An empty title is caught before anything is rendered.
  await page.getByLabel("Title", { exact: true }).fill("");
  await upload.click();
  await expect(page.getByText("Enter a title.")).toBeVisible();
  await page.getByLabel("Title", { exact: true }).fill("Night Drive");
  await upload.click();

  await expect(page.getByRole("heading", { name: "Uploaded to YouTube" })).toBeVisible({
    timeout: 150_000,
  });
  await expect(page.getByRole("link", { name: "Watch the video" })).toHaveAttribute(
    "href",
    "https://www.youtube.com/watch?v=video123",
  );

  expect(calls.created).toHaveLength(1);
  expect(calls.created[0].snippet.title).toBe("Night Drive");
  expect(calls.created[0].status).toEqual({ privacyStatus: "private", selfDeclaredMadeForKids: false });
  expect(calls.thumbnails).toBe(1);
  const [first, question, rest] = calls.ranges;
  expect(calls.ranges).toHaveLength(3);
  expect(first).toMatch(/^bytes 0-\d+\/\d+$/);
  expect(question).toMatch(/^bytes \*\/\d+$/);
  expect(rest).toMatch(new RegExp(`^bytes ${RECEIVED}-`));
});

test("publish asks for the missing permission when one was unticked", async ({ page }) => {
  await fakeYouTube(page, SCOPES.split(" ")[1]);
  await openPublish(page);
  await page.getByRole("button", { name: "Connect YouTube" }).click();
  await expect(page.getByRole("alert")).toContainText("Allow both YouTube permissions");
  await expect(page.getByRole("button", { name: "Render and upload" })).toBeDisabled();
});
