# ADR 0011: Publish to YouTube directly from the browser

Status: accepted (2026-12-28)

## Context

Artists want to publish without downloading and re-uploading files. The app has
no backend (ADR 0001). YouTube accepts OAuth access tokens and resumable uploads
from a web page. TikTok's token exchange needs a client secret, so a server, and
its posts stay private until the app is audited. Instagram needs a professional
account and usually fetches the video from a public URL.

## Decision

Support YouTube only, from the browser, with Google Identity Services' token
flow. The OAuth client ID comes from `VITE_GOOGLE_CLIENT_ID`; each installation
brings its own. Access tokens stay in memory and are never persisted. Uploads
start as private unless the user chooses otherwise.

## Consequences

- No server and no stored credentials, but no refresh token either: the user
  reconnects after about an hour or a reload. A finished render is kept so
  reconnecting doesn't mean rendering again.
- Offering this to other people requires Google's app verification.
- TikTok and Instagram would need a small backend and a new decision.
