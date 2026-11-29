/**
 * Browser error tracking. Does nothing unless NEXT_PUBLIC_SENTRY_DSN is set at
 * build time: the Sentry SDK chunk is never requested. See
 * src/lib/error-tracking.ts.
 */
const dsn = process.env.NEXT_PUBLIC_SENTRY_DSN;

if (dsn) {
  void Promise.all([import("@sentry/nextjs"), import("@/lib/error-tracking")])
    .then(([Sentry, { sentryOptions }]) => {
      Sentry.init(sentryOptions(dsn));
    })
    .catch(() => {
      // Error tracking must never break the page.
    });
}
