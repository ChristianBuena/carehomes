import path from "node:path";

/**
 * Settings shared by playwright.config.ts (dev server) and
 * playwright.prod.config.ts (production build). Each suite gets its own app
 * port, mock-Stripe port and mail outbox so the two can never read each
 * other's mail.
 */
export function e2eServers(opts: { appPort: number; stripePort: number; outbox: string }) {
  const appUrl = `http://localhost:${opts.appPort}`;
  const stripeUrl = `http://localhost:${opts.stripePort}`;
  const outboxDir = path.resolve(__dirname, "..", "..", ".playwright-mail", opts.outbox);
  return {
    appUrl,
    stripeUrl,
    outboxDir,
    /** Env for the app server: test doubles on, app URL matches the real port. */
    appEnv: {
      NEXT_PUBLIC_APP_URL: appUrl,
      MAIL_OUTBOX_DIR: outboxDir,
      STRIPE_API_BASE_URL: stripeUrl,
    },
    stripeServer: {
      command: `npx tsx tests/e2e/mock-stripe-server.ts ${opts.stripePort} ${appUrl}`,
      url: stripeUrl,
      reuseExistingServer: false,
      timeout: 60000,
    },
  };
}
