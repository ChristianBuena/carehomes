import type { Breadcrumb, ErrorEvent } from "@sentry/nextjs";

/**
 * Optional error tracking (Sentry). OFF unless a DSN is set:
 * - server: SENTRY_DSN (src/instrumentation.ts)
 * - browser: NEXT_PUBLIC_SENTRY_DSN (src/instrumentation-client.ts), which
 *   also adds the DSN's host to the CSP connect-src.
 *
 * Nothing that identifies a person or unlocks a resource leaves the app:
 * no cookies, headers, request bodies, query strings or user object; email
 * addresses are masked; attorney share-link tokens in URLs are masked.
 */

const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const SHARE_TOKEN = /\/(api\/)?share\/[^/?#\s"']+/g;
const JWT_LIKE = /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g;

export function scrubText(text: string): string {
  return text
    .replace(EMAIL, "[email]")
    .replace(SHARE_TOKEN, (_m, api: string | undefined) => `/${api ?? ""}share/[token]`)
    .replace(JWT_LIKE, "[token]");
}

function scrubUrl(url: string | undefined): string | undefined {
  if (!url) return url;
  return scrubText(url.split("?")[0]);
}

export function scrubEvent(event: ErrorEvent): ErrorEvent {
  delete event.user;
  if (event.request) {
    event.request = {
      method: event.request.method,
      url: scrubUrl(event.request.url),
    };
  }
  if (event.message) event.message = scrubText(event.message);
  if (event.transaction) event.transaction = scrubText(event.transaction);
  for (const ex of event.exception?.values ?? []) {
    if (ex.value) ex.value = scrubText(ex.value);
  }
  if (event.breadcrumbs) event.breadcrumbs = event.breadcrumbs.map(scrubBreadcrumb);
  delete event.extra;
  return event;
}

export function scrubBreadcrumb(b: Breadcrumb): Breadcrumb {
  const out: Breadcrumb = { ...b };
  if (out.message) out.message = scrubText(out.message);
  if (out.data) {
    const data: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(out.data)) {
      if (k === "url" || k === "to" || k === "from") data[k] = typeof v === "string" ? scrubUrl(v) : v;
      else if (k === "method" || k === "status_code") data[k] = v;
    }
    out.data = data;
  }
  return out;
}

export function sentryOptions(dsn: string) {
  return {
    dsn,
    sendDefaultPii: false,
    tracesSampleRate: 0,
    environment: process.env.NODE_ENV,
    beforeSend: (event: ErrorEvent) => scrubEvent(event),
    beforeBreadcrumb: (b: Breadcrumb) => scrubBreadcrumb(b),
  };
}

/** Origin of a Sentry DSN, for the CSP. Null when unset or malformed. */
export function dsnOrigin(dsn: string | undefined): string | null {
  if (!dsn) return null;
  try {
    const u = new URL(dsn);
    return u.protocol === "https:" ? `https://${u.host}` : null;
  } catch {
    return null;
  }
}
