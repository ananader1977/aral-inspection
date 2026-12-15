// Customer portal: lead → job order + quotation → accept → sign → pay → book (≥3 business days) with the "subject to change" notice.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp, SA } from './helpers.js';

test('website lead becomes job + quotation; customer pays then books a slot at least 3 business days out', async () => {
  const t = await startTestApp(); const { call, ctx } = t;
  try {
    await t.login('sa', SA.email, SA.password);
    ctx.db.prepare("INSERT INTO inspectors(name,email,licence_expiry,insurance_expiry,agreement_expiry,thermal_certified,created_at) VALUES('Eng. Auto','a@test.local','2099-12-31','2099-12-31','2099-12-31',1,?)").run(t.clock.now());
    ctx.db.prepare("INSERT INTO equipment(name,kind,calibration_due) VALUES('Thermal #1','thermal','2099-06-30')").run();
    const r = await call(null, 'POST', '/api/public/leads', { name: 'Sara Buyer', mobile: '0501234567', building: 'Tower 1, 101', preferred_date: '2099-10-25', email: 'sara@example.com', service_code: 'OWN-PPI', property_type: 'apartment', bedrooms: 2, community: 'Downtown Dubai', consent: true });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const tok = r.body.quote_token;
    assert.ok(tok, 'quote link returned');
    const job = ctx.db.prepare('SELECT * FROM jobs').get();
    assert.equal(job.status, 'quoted');
    const pub = await call(null, 'GET', `/api/public/quote/${tok}`);
    assert.equal(pub.body.total, r.body.estimate.total, 'quotation equals the price shown');
    assert.equal((await call(null, 'GET', `/api/public/quote/${tok}/slots`)).status, 409, 'no booking before payment');

    await call(null, 'POST', `/api/public/quote/${tok}/decide`, { action: 'accept', name: 'Sara Buyer' }, { csrf: false });
    await call(null, 'POST', `/api/public/quote/${tok}/sign`, { name: 'Sara Buyer', agree: true }, { csrf: false });
    const co = await call(null, 'POST', `/api/public/quote/${tok}/pay`, {}, { csrf: false });
    const sid = new URL(co.body.url).searchParams.get('s');
    await call(null, 'POST', `/api/public/pay-demo/${sid}`, { card: '4242 4242 4242 4242', expiry: '12/30', cvc: '123' }, { csrf: false });
    assert.equal(ctx.db.prepare('SELECT status FROM jobs').get().status, 'paid');

    const sl = await call(null, 'GET', `/api/public/quote/${tok}/slots`);
    assert.equal(sl.status, 200, JSON.stringify(sl.body));
    const first = sl.body.days[0];
    assert.equal(first.date, sl.body.earliest);
    // 3 business days ahead, never a weekend
    let d = new Date(t.clock.now() + 4 * 3600e3), n = 0;
    while (n < 3) { d = new Date(d.getTime() + 86400e3); if (![0, 6].includes(d.getUTCDay())) n++; }
    assert.equal(first.date, d.toISOString().slice(0, 10));
    assert.ok(sl.body.days.every((x) => ![0, 6].includes(new Date(x.date).getUTCDay())));

    const tooSoon = new Date(t.clock.now() + 4 * 3600e3 + 86400e3).toISOString().slice(0, 10);
    assert.equal((await call(null, 'POST', `/api/public/quote/${tok}/book`, { date: tooSoon, time: '09:00' }, { csrf: false })).status, 400);
    const ok = await call(null, 'POST', `/api/public/quote/${tok}/book`, { date: first.date, time: first.slots[0] }, { csrf: false });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.match(ok.body.appointment, /Dubai time/);
    assert.equal(ctx.db.prepare('SELECT status FROM jobs').get().status, 'scheduled');
    assert.match(ctx.db.prepare("SELECT body FROM outbox WHERE template_code='inspection_confirmation'").get()?.body ?? '', /subject to change/);
    assert.equal((await call(null, 'POST', `/api/public/quote/${tok}/book`, { date: first.date, time: first.slots[0] }, { csrf: false })).status, 409, 'only once');
  } finally { await t.close?.(); }
});

test('preferred date on the website form must be at least 3 business days ahead', async () => {
  const t = await startTestApp();
  try {
    const body = { name: 'Omar', mobile: '0507654321', community: 'Downtown Dubai', building: 'Tower 1, 101', preferred_date: '2099-10-25', email: 'omar@example.com', service_code: 'OWN-PPI', property_type: 'apartment', bedrooms: 1, consent: true };
    const soon = new Date(t.clock.now() + 4 * 3600e3 + 86400e3).toISOString().slice(0, 10);
    assert.equal((await t.call(null, 'POST', '/api/public/leads', { ...body, preferred_date: soon })).status, 400);
    const site = (await t.call(null, 'GET', '/api/public/site')).body;
    assert.equal((await t.call(null, 'POST', '/api/public/leads', { ...body, preferred_date: site.earliest_date })).status, 200);
  } finally { await t.close?.(); }
});

test('price is available before the enquiry is sent', async () => {
  const t = await startTestApp();
  try {
    const r = await t.call(null, 'POST', '/api/public/estimate', { service_code: 'OWN-PPI', property_type: 'apartment', bedrooms: 2 });
    assert.equal(r.status, 200);
    assert.ok(r.body.estimate.total > 0);
    assert.equal(t.ctx.db.prepare('SELECT COUNT(*) n FROM leads').get().n, 0, 'no lead created');
    assert.equal((await t.call(null, 'POST', '/api/public/estimate', { service_code: 'NOPE' })).body.estimate, null);
  } finally { await t.close?.(); }
});

test('a repeat submit within 10 minutes still returns the quotation link (same email only)', async () => {
  const t = await startTestApp();
  try {
    const body = { name: 'Sara', mobile: '0501234567', community: 'Downtown Dubai', building: 'Tower 1, 101', preferred_date: '2099-10-25', email: 'sara@example.com', service_code: 'OWN-PPI', property_type: 'apartment', bedrooms: 1, consent: true };
    const a = await t.call(null, 'POST', '/api/public/leads', body), b = await t.call(null, 'POST', '/api/public/leads', body);
    assert.ok(a.body.quote_token);
    assert.equal(b.body.quote_token, a.body.quote_token);
    assert.equal((await t.call(null, 'POST', '/api/public/leads', { ...body, email: 'other@example.com' })).body.quote_token, null);
  } finally { await t.close?.(); }
});
