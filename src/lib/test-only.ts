/**
 * Guard for settings that replace a real provider with a local stand-in
 * (`MAIL_OUTBOX_DIR`, `STRIPE_API_BASE_URL`). They exist only so browser tests
 * can drive the real login-code and checkout flows without sending mail or
 * calling Stripe. If one of them is ever set next to a real database, the app
 * fails loudly instead of writing login codes to disk or talking to a fake
 * payment server.
 */
export function isTestDatabaseUrl(url: string | undefined): boolean {
  if (!url) return false;
  try {
    const name = decodeURIComponent(new URL(url).pathname.replace(/^\//, ""));
    return /_test$/.test(name);
  } catch {
    return false;
  }
}

export function assertTestOnlySetting(name: string): void {
  if (!isTestDatabaseUrl(process.env.DATABASE_URL)) {
    throw new Error(`${name} is a test-only setting: it is refused unless DATABASE_URL names a *_test database.`);
  }
}
