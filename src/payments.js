// Online card payments: a built-in DEMO checkout (default, test card 4242 4242 4242 4242), Stripe Checkout, or
// Network International N-Genius Online (hosted payment page, AED).
// Switch with PAYMENT_PROVIDER=ngenius + NGENIUS_API_KEY + NGENIUS_OUTLET_ID (+ NGENIUS_ENV=sandbox|live),
// or PAYMENT_PROVIDER=stripe + STRIPE_SECRET_KEY + STRIPE_WEBHOOK_SECRET. Same pattern as the Dar Al Bunyan app.
// A checkout pays either a quotation (advance before the inspection) or an invoice (balance / credit clients).
import crypto from 'node:crypto';
import { HttpError } from './http.js';
import { safeEqual } from './auth.js';

const STRIPE_API = 'https://api.stripe.com/v1';

export function createPayments(ctx) {
  const p = ctx.config.paymentProvider;
  return p === 'ngenius' ? ngeniusProvider(ctx) : p === 'stripe' ? stripeProvider(ctx) : mockProvider(ctx);
}
const insertSession = (ctx, id, t, provider) =>
  ctx.db.prepare('INSERT INTO payment_sessions(id,quotation_id,invoice_id,provider,status,amount,return_url,initiated_by,created_at) VALUES(?,?,?,?,?,?,?,?,?)')
    .run(id, t.kind === 'quote' ? t.id : null, t.kind === 'invoice' ? t.id : null, provider, 'open', t.amount, t.returnUrl || null, t.userId || null, ctx.now());

function mockProvider(ctx) {
  const { db, config } = ctx;
  return {
    name: 'mock',
    /** t = {kind:'quote'|'invoice', id, number, amount, email, back} → {id, url} */
    async createCheckout(t) {
      const id = `demo_${crypto.randomBytes(9).toString('hex')}`;
      insertSession(ctx, id, t, 'mock');
      return { id, url: `${config.baseUrl}/pay-demo.html?s=${id}` };
    },
    async retrieve(sessionId) {
      const s = db.prepare('SELECT * FROM payment_sessions WHERE id=?').get(sessionId);
      return s ? { paid: s.status === 'paid', paymentRef: s.payment_ref } : { paid: false };
    },
    session: (sessionId) => db.prepare('SELECT * FROM payment_sessions WHERE id=? AND provider=?').get(sessionId, 'mock'),
    /** Demo only: the payer presses "Pay" on the demo checkout page with a test card. */
    completeMock(sessionId, card) {
      const s = db.prepare('SELECT * FROM payment_sessions WHERE id=?').get(sessionId);
      if (!s || s.provider !== 'mock') throw new HttpError(404, 'Payment session not found');
      const digits = String(card || '').replace(/\D/g, '');
      if (digits === '4000000000000002') throw new HttpError(402, 'The card was declined (demo decline card).');
      if (!/^4242(4242){3}$/.test(digits)) throw new HttpError(400, 'Demo mode: use the test card 4242 4242 4242 4242.');
      const ref = s.payment_ref || `demo_pi_${crypto.randomBytes(8).toString('hex')}`;
      db.prepare("UPDATE payment_sessions SET status='paid', payment_ref=? WHERE id=?").run(ref, sessionId);
      return { ...s, payment_ref: ref, already: s.status === 'paid' };
    },
  };
}

function stripeProvider(ctx) {
  const { db, config } = ctx;
  const call = async (method, path, params) => {
    const res = await fetch(`${STRIPE_API}${path}`, {
      method,
      headers: { Authorization: `Bearer ${config.stripe.secretKey}`, ...(params ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}) },
      body: params ? new URLSearchParams(params).toString() : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new HttpError(502, `Stripe: ${data?.error?.message || res.status}`);
    return data;
  };
  return {
    name: 'stripe',
    async createCheckout(t) {
      const data = await call('POST', '/checkout/sessions', {
        mode: 'payment', 'payment_method_types[0]': 'card',
        success_url: `${t.back}${t.back.includes('?') ? '&' : '?'}done=1&s={CHECKOUT_SESSION_ID}`, cancel_url: t.returnUrl || t.back,
        ...(t.email ? { customer_email: t.email } : {}),
        client_reference_id: `${t.kind}:${t.id}`, 'metadata[kind]': t.kind, 'metadata[id]': String(t.id), 'metadata[number]': t.number,
        'line_items[0][quantity]': '1', 'line_items[0][price_data][currency]': 'aed',
        'line_items[0][price_data][unit_amount]': String(Math.round(t.amount * 100)),
        'line_items[0][price_data][product_data][name]': `${t.kind === 'quote' ? 'Inspection booking' : 'Invoice'} ${t.number}`,
      });
      insertSession(ctx, data.id, t, 'stripe');
      return { id: data.id, url: data.url };
    },
    async retrieve(sessionId) {
      const s = await call('GET', `/checkout/sessions/${encodeURIComponent(sessionId)}`);
      return { paid: s.payment_status === 'paid', paymentRef: s.payment_intent || s.id };
    },
    session: (sessionId) => db.prepare('SELECT * FROM payment_sessions WHERE id=?').get(sessionId),
    verifyWebhook(rawBody, header) {
      const secret = config.stripe.webhookSecret;
      if (!secret) throw new HttpError(400, 'Webhook secret not configured');
      const parts = Object.fromEntries(String(header || '').split(',').map((p) => p.split('=')));
      if (!parts.t || !parts.v1) throw new HttpError(400, 'Bad signature header');
      const expected = crypto.createHmac('sha256', secret).update(`${parts.t}.${rawBody.toString('utf8')}`).digest('hex');
      if (!safeEqual(expected, parts.v1)) throw new HttpError(400, 'Invalid signature');
      if (Math.abs(ctx.now() / 1000 - Number(parts.t)) > 300) throw new HttpError(400, 'Signature timestamp too old');
      return JSON.parse(rawBody.toString('utf8'));
    },
  };
}

// ---------- Network International: N-Genius Online (hosted payment page) ----------
// Flow: API key -> short-lived bearer token -> create order (SALE, minor units) -> redirect the payer to the hosted page
// (card entry and 3-D Secure happen there; no card data ever reaches this server) -> payer returns to `redirectUrl`
// -> we ask N-Genius for the order and only mark it paid if a payment is PURCHASED/CAPTURED for the exact amount.
// We never trust the browser redirect itself. Orders left open (payer closed the tab) are settled by the hourly reconcile.
export const NGENIUS_HOSTS = {
  sandbox: 'https://api-gateway.sandbox.ngenius-payments.com',
  live: 'https://api-gateway.ngenius-payments.com',
};
const NG_PAID_STATES = new Set(['PURCHASED', 'CAPTURED']);

function ngeniusProvider(ctx) {
  const { db, config } = ctx;
  const ng = config.ngenius;
  const base = ng.baseUrl || NGENIUS_HOSTS[ng.env];
  let token = null; // { value, expires } cached for the token's short life
  const accessToken = async () => {
    if (token && token.expires > ctx.now() + 30000) return token.value;
    const res = await fetch(`${base}/identity/auth/access-token`, {
      method: 'POST',
      headers: { Authorization: `Basic ${String(ng.apiKey).trim().replace(/^Basic\s+/i, '')}`, 'Content-Type': 'application/vnd.ni-identity.v1+json', Accept: 'application/vnd.ni-identity.v1+json' },
      body: JSON.stringify({ realmName: 'ni' }), // N-Genius documents this body on the token call; a bodyless call can be rejected with 400
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.access_token) console.error(`[ngenius] sign-in ${res.status} ${base}: ${JSON.stringify(data).slice(0, 300)}`);
    if (!res.ok || !data.access_token) throw new HttpError(502, `N-Genius sign-in failed (${res.status}${data?.errors?.[0]?.message || data?.message ? ': ' + (data?.errors?.[0]?.message || data?.message) : ''}). Check NGENIUS_API_KEY and NGENIUS_ENV.`);
    token = { value: data.access_token, expires: ctx.now() + (Number(data.expires_in) || 300) * 1000 };
    return token.value;
  };
  const call = async (method, path, body) => {
    const res = await fetch(`${base}/transactions/outlets/${encodeURIComponent(ng.outletId)}${path}`, {
      method,
      headers: { Authorization: `Bearer ${await accessToken()}`, Accept: 'application/vnd.ni-payment.v2+json', ...(body ? { 'Content-Type': 'application/vnd.ni-payment.v2+json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (res.status === 401) token = null;
      throw new HttpError(502, `N-Genius: ${data?.errors?.[0]?.message || data?.message || res.status}`);
    }
    return data;
  };
  const minor = (aed) => Math.round(Number(aed) * 100);
  return {
    name: 'ngenius',
    async createCheckout(t) {
      const localId = `ng_${crypto.randomBytes(12).toString('hex')}`; // our own id travels in the return URL; the N-Genius order ref stays server-side
      const back = `${t.back}${t.back.includes('?') ? '&' : '?'}done=1&s=${localId}`;
      const order = await call('POST', '/orders', {
        action: 'SALE',
        amount: { currencyCode: 'AED', value: minor(t.amount) },
        merchantOrderReference: String(t.number).slice(0, 100),
        ...(/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(t.email || '') ? { emailAddress: t.email } : {}),
        merchantAttributes: { redirectUrl: back, cancelUrl: t.returnUrl || t.back, skipConfirmationPage: true },
      });
      const url = order?._links?.payment?.href;
      if (!order?.reference || !url) throw new HttpError(502, 'N-Genius did not return a payment page.');
      insertSession(ctx, localId, t, 'ngenius');
      db.prepare('UPDATE payment_sessions SET payment_ref=? WHERE id=?').run(order.reference, localId); // order ref while open; replaced by the payment ref when paid
      return { id: localId, url };
    },
    /** Asks N-Genius (never the browser) whether this session's order is paid, for the exact amount, in AED. */
    async retrieve(sessionId) {
      const s = db.prepare('SELECT * FROM payment_sessions WHERE id=? AND provider=?').get(sessionId, 'ngenius');
      if (!s || !s.payment_ref) return { paid: false };
      const o = await call('GET', `/orders/${encodeURIComponent(s.payment_ref)}`);
      const pay = (o?._embedded?.payment || []).find((p) => NG_PAID_STATES.has(p.state));
      const amountOk = o?.amount?.currencyCode === 'AED' && Number(o?.amount?.value) === minor(s.amount);
      if (pay && !amountOk) console.error(`[payments] N-Genius order ${s.payment_ref} is paid but its amount differs from session ${s.id}; not settled.`);
      return pay && amountOk ? { paid: true, paymentRef: `ngenius:${o.reference}` } : { paid: false };
    },
    session: (sessionId) => db.prepare('SELECT * FROM payment_sessions WHERE id=?').get(sessionId),
    /** Sessions the payer may have abandoned mid-redirect: open, older than 5 minutes, younger than 3 days. */
    openSessions: () => db.prepare("SELECT * FROM payment_sessions WHERE provider='ngenius' AND status='open' AND created_at>? AND created_at<?").all(ctx.now() - 3 * 86400e3, ctx.now() - 5 * 60e3),
  };
}
