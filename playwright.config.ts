import { defineConfig } from "@playwright/test";
import { e2eServers } from "./tests/e2e/servers";

const servers = e2eServers({ appPort: 3101, stripePort: 3191, outbox: "dev" });
process.env.E2E_MAIL_OUTBOX_DIR = servers.outboxDir;
process.env.E2E_MOCK_STRIPE_URL = servers.stripeUrl;

export default defineConfig({
  testDir: "./tests/e2e",
  // Needs a GA id on the server: run with playwright.analytics.config.ts.
  // security-headers.spec.ts checks production-only headers (HSTS): run with playwright.prod.config.ts.
  testIgnore: ["analytics-consent.spec.ts", "security-headers.spec.ts"],
  timeout: 30000,
  fullyParallel: false,
  workers: 1,
  reporter: "list",
  use: {
    baseURL: servers.appUrl,
    screenshot: "only-on-failure",
  },
  webServer: [
    servers.stripeServer,
    {
      command: "npm run dev -- --port 3101",
      url: servers.appUrl,
      reuseExistingServer: false,
      // The project drive is slow (NTFS over FUSE); a cold `next dev` compile of
      // the first page can take over a minute. Startup only, not test timeouts.
      timeout: 180000,
      env: {
        NODE_ENV: "development",
        ...servers.appEnv,
      },
    },
  ],
});
