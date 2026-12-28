import { defineConfig, devices } from "@playwright/test";

// Dedicated port, never reused: another project's dev server on Vite's default
// port must not be mistaken for this app.
const PORT = 47813;
const BASE_URL = `http://localhost:${PORT}`;

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: true,
  retries: 0,
  use: {
    baseURL: BASE_URL,
    trace: "retain-on-failure",
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
  webServer: {
    command: `pnpm dev --port ${PORT} --strictPort`,
    url: BASE_URL,
    // Google and YouTube are mocked in e2e/publish.spec.ts; no real account is used.
    env: { VITE_GOOGLE_CLIENT_ID: "e2e-client-id" },
    reuseExistingServer: false,
  },
});
