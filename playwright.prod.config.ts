import { defineConfig } from "@playwright/test";
import { e2eServers } from "./tests/e2e/servers";

const servers = e2eServers({ appPort: 3102, stripePort: 3192, outbox: "prod" });
process.env.E2E_MAIL_OUTBOX_DIR = servers.outboxDir;
process.env.E2E_MOCK_STRIPE_URL = servers.stripeUrl;

/**
 * Runs specs against a PRODUCTION build (`next build` + `next start`), where
 * Next.js hides thrown server-action messages and sets production-only
 * headers and Secure cookies. Use `npm run test:e2e:prod`; DATABASE_URL comes
 * from .env.test.
 */
export default defineConfig({
  testDir: "./tests/e2e",
  testMatch: [
    "action-errors.spec.ts",
    "security-headers.spec.ts",
    "login-code.spec.ts",
    "billing.spec.ts",
    "workflows.spec.ts",
  ],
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
      command: "npx next build && npx next start --port 3102",
      url: servers.appUrl,
      reuseExistingServer: false,
      timeout: 600000,
      env: {
        NODE_ENV: "production",
        ...servers.appEnv,
      },
    },
  ],
});
