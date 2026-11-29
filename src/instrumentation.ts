import type { Instrumentation } from "next";

/**
 * Server-side error tracking. Does nothing unless SENTRY_DSN is set: the
 * Sentry SDK is not even loaded. See src/lib/error-tracking.ts.
 */
export async function register() {
  const dsn = process.env.SENTRY_DSN;
  if (!dsn) return;
  if (process.env.NEXT_RUNTIME !== "nodejs" && process.env.NEXT_RUNTIME !== "edge") return;

  const Sentry = await import("@sentry/nextjs");
  const { sentryOptions } = await import("@/lib/error-tracking");
  Sentry.init({
    ...sentryOptions(dsn),
    // Route handlers catch their own errors and log them with console.error
    // (already free of personal data, tests/integration/personal-data.test.ts).
    // Capture those too, so a caught 500 is not invisible.
    integrations: [Sentry.captureConsoleIntegration({ levels: ["error"] })],
  });
}

export const onRequestError: Instrumentation.onRequestError = async (err, request, context) => {
  if (!process.env.SENTRY_DSN) return;
  const Sentry = await import("@sentry/nextjs");
  Sentry.captureRequestError(err, request, context);
};
