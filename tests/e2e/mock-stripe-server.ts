/**
 * Local stand-in for Stripe, for browser tests only. The app's Stripe SDK is
 * pointed here with STRIPE_API_BASE_URL (refused unless the database is a
 * *_test one, see src/lib/test-only.ts). Nothing here talks to Stripe.
 *
 *   POST /v1/checkout/sessions        -> session whose url is our /pay page
 *   GET  /pay/:id                     -> "hosted checkout" page (Pay / Cancel)
 *   POST /pay/:id                     -> sends a signed checkout.session.completed
 *                                        webhook to the app, then 303 to success_url
 *   GET  /v1/subscriptions/:id        -> subscription with current_period_end
 *   POST /v1/billing_portal/sessions  -> session whose url is our /portal page
 *   GET  /portal/:id                  -> "billing portal" page with a return link
 *   GET  /__log                       -> every API call received, for assertions
 *
 * Usage: tsx tests/e2e/mock-stripe-server.ts <port> <appUrl>
 * Needs STRIPE_WEBHOOK_SECRET (from .env.test) to sign the webhook.
 */
import http from "node:http";
import Stripe from "stripe";

const port = Number(process.argv[2]);
const appUrl = process.argv[3];
const secret = process.env.STRIPE_WEBHOOK_SECRET;
if (!port || !appUrl || !secret) {
  console.error("usage: tsx tests/e2e/mock-stripe-server.ts <port> <appUrl> (STRIPE_WEBHOOK_SECRET must be set)");
  process.exit(1);
}
const self = `http://localhost:${port}`;

type Params = Record<string, string>;
type CheckoutSession = { id: string; params: Params; customer: string; subscription: string };
type PortalSession = { id: string; params: Params };

const log: { method: string; path: string; params: Params }[] = [];
const checkouts = new Map<string, CheckoutSession>();
const portals = new Map<string, PortalSession>();
let seq = 0;

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => resolve(data));
  });
}

function json(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function html(res: http.ServerResponse, status: number, title: string, body: string) {
  res.writeHead(status, { "content-type": "text/html; charset=utf-8" });
  res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title></head><body><main><h1>${title}</h1>${body}</main></body></html>`);
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

async function sendCheckoutCompleted(session: CheckoutSession) {
  const metadata: Params = {};
  for (const [k, v] of Object.entries(session.params)) {
    const m = /^metadata\[(.+)\]$/.exec(k);
    if (m) metadata[m[1]] = v;
  }
  const payload = JSON.stringify({
    id: `evt_mock_${++seq}`,
    object: "event",
    type: "checkout.session.completed",
    data: {
      object: {
        id: session.id,
        object: "checkout.session",
        client_reference_id: session.params.client_reference_id,
        metadata,
        customer: session.customer,
        subscription: session.subscription,
      },
    },
  });
  const signature = Stripe.webhooks.generateTestHeaderString({ payload, secret: secret! });
  return fetch(`${appUrl}/api/stripe/webhook`, {
    method: "POST",
    headers: { "content-type": "application/json", "stripe-signature": signature },
    body: payload,
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", self);
  const raw = req.method === "POST" ? await readBody(req) : "";
  const params: Params = Object.fromEntries(new URLSearchParams(raw));
  const p = url.pathname;

  if (p.startsWith("/v1/")) log.push({ method: req.method ?? "", path: p, params });

  if (req.method === "POST" && p === "/v1/checkout/sessions") {
    const id = `cs_test_mock_${++seq}`;
    const session = { id, params, customer: `cus_mock_${seq}`, subscription: `sub_mock_${seq}` };
    checkouts.set(id, session);
    return json(res, 200, { id, object: "checkout.session", url: `${self}/pay/${id}`, metadata: {} });
  }

  const sub = /^\/v1\/subscriptions\/([^/]+)$/.exec(p);
  if (req.method === "GET" && sub) {
    return json(res, 200, {
      id: sub[1],
      object: "subscription",
      status: "active",
      current_period_end: Math.floor(Date.now() / 1000) + 365 * 24 * 3600,
    });
  }

  if (req.method === "POST" && p === "/v1/billing_portal/sessions") {
    const id = `bps_mock_${++seq}`;
    portals.set(id, { id, params });
    return json(res, 200, { id, object: "billing_portal.session", url: `${self}/portal/${id}` });
  }

  const pay = /^\/pay\/([^/]+)$/.exec(p);
  if (pay) {
    const session = checkouts.get(pay[1]);
    if (!session) return html(res, 404, "Unknown checkout session", "");
    if (req.method === "GET") {
      return html(
        res,
        200,
        "Mock Stripe Checkout",
        `<p>Price: <span data-testid="price">${esc(session.params["line_items[0][price]"] ?? "")}</span></p>` +
          `<form method="post"><button type="submit">Pay</button></form>` +
          `<p><a href="${esc(session.params.cancel_url ?? "")}">Cancel</a></p>`
      );
    }
    const hook = await sendCheckoutCompleted(session);
    if (!hook.ok) return html(res, 502, "Webhook failed", `<p>status ${hook.status}</p>`);
    res.writeHead(303, { location: session.params.success_url });
    return res.end();
  }

  const portal = /^\/portal\/([^/]+)$/.exec(p);
  if (req.method === "GET" && portal) {
    const session = portals.get(portal[1]);
    if (!session) return html(res, 404, "Unknown portal session", "");
    return html(
      res,
      200,
      "Mock Stripe Billing Portal",
      `<p>Customer: <span data-testid="customer">${esc(session.params.customer ?? "")}</span></p>` +
        `<p><a href="${esc(session.params.return_url ?? "")}">Return to CareHomesSupportDocs</a></p>`
    );
  }

  if (req.method === "GET" && p === "/__log") return json(res, 200, log);
  if (req.method === "GET" && p === "/") return json(res, 200, { ok: true });

  json(res, 404, { error: { message: `mock-stripe: no handler for ${req.method} ${p}` } });
});

server.listen(port, () => console.log(`mock-stripe listening on ${self}`));
