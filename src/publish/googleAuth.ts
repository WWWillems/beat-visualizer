/**
 * Google sign-in for a site without a backend: Google Identity Services hands
 * a short-lived access token to the page. It is only kept in memory, and
 * there is no refresh token, so an expired one needs another click.
 */

const SCRIPT_URL = "https://accounts.google.com/gsi/client";
const UPLOAD_SCOPE = "https://www.googleapis.com/auth/youtube.upload";
/** Only used to show which channel the video goes to. */
const READ_SCOPE = "https://www.googleapis.com/auth/youtube.readonly";
/** Treat a token as expired this long before Google does, milliseconds. */
const EXPIRY_MARGIN = 60_000;

interface TokenResponse {
  access_token?: string;
  expires_in?: number | string;
  scope?: string;
  error?: string;
  error_description?: string;
}

interface GoogleIdentity {
  accounts: {
    oauth2: {
      initTokenClient: (config: {
        client_id: string;
        scope: string;
        callback: (response: TokenResponse) => void;
        error_callback: (error: { type: string; message?: string }) => void;
      }) => { requestAccessToken: () => void };
      revoke: (token: string, done?: () => void) => void;
    };
  };
}

declare global {
  interface Window {
    google?: GoogleIdentity;
  }
}

export interface GoogleToken {
  value: string;
  /** Epoch milliseconds. */
  expiresAt: number;
}

export const googleClientId: string = import.meta.env.VITE_GOOGLE_CLIENT_ID?.trim() ?? "";

export function isTokenValid(token: GoogleToken, now = Date.now()): boolean {
  return now < token.expiresAt - EXPIRY_MARGIN;
}

let loading: Promise<GoogleIdentity> | null = null;

/**
 * Loads Google's script. Call it before the user can click "Connect": the
 * sign-in popup is blocked unless it opens directly from a click.
 */
export function loadGoogleIdentity(): Promise<GoogleIdentity> {
  loading ??= new Promise<GoogleIdentity>((resolve, reject) => {
    const script = document.createElement("script");
    const fail = () => {
      script.remove();
      loading = null;
      reject(new Error("Could not load Google sign-in. Check your connection or ad blocker."));
    };
    script.src = SCRIPT_URL;
    script.async = true;
    script.onload = () => (window.google ? resolve(window.google) : fail());
    script.onerror = fail;
    document.head.append(script);
  });
  return loading;
}

export function requestGoogleToken(google: GoogleIdentity): Promise<GoogleToken> {
  return new Promise((resolve, reject) => {
    const client = google.accounts.oauth2.initTokenClient({
      client_id: googleClientId,
      scope: `${UPLOAD_SCOPE} ${READ_SCOPE}`,
      callback: (response) => {
        if (!response.access_token) {
          reject(new Error(response.error_description ?? response.error ?? "Google sign-in failed."));
          return;
        }
        // Google lets people untick single permissions.
        const granted = response.scope?.split(" ") ?? [];
        if (!granted.includes(UPLOAD_SCOPE) || !granted.includes(READ_SCOPE)) {
          reject(new Error("Allow both YouTube permissions so the video can be uploaded."));
          return;
        }
        resolve({
          value: response.access_token,
          expiresAt: Date.now() + Number(response.expires_in ?? 0) * 1000,
        });
      },
      error_callback: (error) => {
        reject(
          new Error(
            error.type === "popup_failed_to_open"
              ? "The browser blocked the Google sign-in window. Allow pop-ups and try again."
              : "Google sign-in was closed before it finished.",
          ),
        );
      },
    });
    client.requestAccessToken();
  });
}

export function revokeGoogleToken(token: GoogleToken): void {
  window.google?.accounts.oauth2.revoke(token.value);
}
