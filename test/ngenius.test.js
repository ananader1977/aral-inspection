import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createPayments } from '../src/payments.js';
import { loadConfig, validateConfig } from '../src/config.js';

const OUTLET = '11111111-2222-3333-4444-555555555555';
const env = { PAYMENT_PROVIDER: 'ngenius', NGENIUS_API_KEY: 'key', NGENIUS_OUTLET_ID: OUTLET, NGENIUS_ENV: 'sandbox', SUPERADMIN_EMAIL: 'o@test.local' };

function setup(orderOverrides = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE payment_sessions (id TEXT PRIMARY KEY, quotation_id INTEGER, invoice_id INTEGER, provider TEXT NOT NULL, status TEXT NOT NULL DEFAULT \'open\', amount REAL NOT NULL, payment_ref TEXT, return_url TEXT, initiated_by INTEGER, created_at INTEGER NOT NULL)');
  const config = loadConfig(env);
  const calls = [];
  const real = globalThis.fetch;
  let state = [];
  globalThis.fetch = async (url, o = {}) => {
    calls.push({ url: String(url), method: o.method || 'GET', headers: o.headers, body: o.body && JSON.parse(o.body) });
    const json = (b, status = 200) => ({ ok: status < 400, status, json: async () => b });
    if (String(url).endsWith('/identity/auth/access-token')) return json({ access_token: 'tok', expires_in: 300 });
    if (o.method === 'POST') return json({ reference: 'ord-1', _links: { payment: { href: 'https://paypage.sandbox.ngenius-payments.com/?code=abc' } } }, 201);
    return json({ reference: 'ord-1', amount: { currencyCode: 'AED', value: 120000 }, _embedded: { payment: state }, ...orderOverrides });
  };
  const ctx = { db, config, now: () => 1_000_000_000_000 };
  return { p: createPayments(ctx), db, calls, ctx, setState: (s) => { state = s; }, restore: () => { globalThis.fetch = real; } };
}
const T = { kind: 'quote', id: 7, number: 'QT-2026-00007', amount: 1200, email: 'c@example.com', back: 'https://app.test/q/abc' };

test('config: ngenius requires key + outlet UUID, https for live', () => {
  assert.deepEqual(validateConfig(loadConfig(env)), []);
  assert.ok(validateConfig(loadConfig({ ...env, NGENIUS_API_KEY: '' })).some((m) => /NGENIUS_API_KEY/.test(m)));
  assert.ok(validateConfig(loadConfig({ ...env, NGENIUS_OUTLET_ID: 'x' })).some((m) => /OUTLET/.test(m)));
  assert.ok(validateConfig(loadConfig({ ...env, NGENIUS_ENV: 'live', BASE_URL: 'http://x.test' })).some((m) => /https/.test(m)));
});

test('createCheckout: SALE order in fils, our session id in the return URL, order ref kept server-side', async () => {
  const s = setup();
  try {
    const r = await s.p.createCheckout(T);
    assert.match(r.url, /^https:\/\/paypage\.sandbox\.ngenius-payments\.com/);
    const post = s.calls.find((c) => c.method === 'POST' && c.url.includes('/orders'));
    assert.ok(post.url.includes(`/transactions/outlets/${OUTLET}/orders`));
    assert.equal(post.body.action, 'SALE');
    assert.deepEqual(post.body.amount, { currencyCode: 'AED', value: 120000 });
    assert.ok(post.body.merchantAttributes.redirectUrl.includes(`done=1&s=${r.id}`));
    assert.equal(s.calls[0].headers.Authorization, 'Basic key');
    const row = s.db.prepare('SELECT * FROM payment_sessions WHERE id=?').get(r.id);
    assert.equal(row.payment_ref, 'ord-1'); assert.equal(row.status, 'open');
  } finally { s.restore(); }
});

test('retrieve: paid only when PURCHASED/CAPTURED for the exact AED amount', async () => {
  const s = setup();
  try {
    const { id } = await s.p.createCheckout(T);
    s.setState([{ state: 'FAILED' }]);
    assert.equal((await s.p.retrieve(id)).paid, false);
    s.setState([{ state: 'AWAIT_3DS' }]);
    assert.equal((await s.p.retrieve(id)).paid, false);
    s.setState([{ state: 'FAILED' }, { state: 'PURCHASED' }]);
    assert.deepEqual(await s.p.retrieve(id), { paid: true, paymentRef: 'ngenius:ord-1' });
  } finally { s.restore(); }
});

test('retrieve: a paid order with a different amount or currency is not settled', async () => {
  for (const o of [{ amount: { currencyCode: 'AED', value: 100 } }, { amount: { currencyCode: 'USD', value: 120000 } }]) {
    const s = setup(o);
    try {
      const { id } = await s.p.createCheckout(T);
      s.setState([{ state: 'CAPTURED' }]);
      assert.equal((await s.p.retrieve(id)).paid, false);
    } finally { s.restore(); }
  }
});

test('openSessions: only ngenius sessions still open, 5 min to 3 days old', async () => {
  const s = setup();
  try {
    const { id } = await s.p.createCheckout(T);
    assert.equal(s.p.openSessions().length, 0); // too new
    s.ctx.now = () => 1_000_000_000_000 + 10 * 60e3;
    assert.deepEqual(s.p.openSessions().map((x) => x.id), [id]);
    s.ctx.now = () => 1_000_000_000_000 + 4 * 86400e3;
    assert.equal(s.p.openSessions().length, 0); // too old
  } finally { s.restore(); }
});
