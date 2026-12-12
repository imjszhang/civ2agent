import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "e2e",
  workers: 1,
  use: { actionTimeout: 6000, channel: process.env.ATLAS_BROWSER_CHANNEL, viewport: { width: 1280, height: 800 } },
  expect: { timeout: 8000 },
});
