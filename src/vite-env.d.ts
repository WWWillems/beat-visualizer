/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Google OAuth client ID; publishing is off without it. */
  readonly VITE_GOOGLE_CLIENT_ID?: string;
}
