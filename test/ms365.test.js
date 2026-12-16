import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig, emailOn, ms365On } from '../src/config.js';
import { sendGraphMail, _resetGraphToken } from '../src/graphmail.js';

const env = { MS365_TENANT_ID: 'tid', MS365_CLIENT_ID: 'cid', MS365_CLIENT_SECRET: 'sec', MS365_SENDER: 'info@araluae.com', SUPERADMIN_EMAIL: 'o@test.local' };

test('ms365 is on only when all four values are set, and wins over SMTP', () => {
  assert.equal(ms365On(loadConfig(env)), true);
  assert.equal(ms365On(loadConfig({ ...env, MS365_CLIENT_SECRET: '' })), false);
  assert.equal(emailOn(loadConfig({ SUPERADMIN_EMAIL: 'o@test.local' })), false);
  assert.equal(emailOn(loadConfig({ SMTP_HOST: 'smtp.x', SUPERADMIN_EMAIL: 'o@test.local' })), true);
});

test('sendGraphMail: token once, then sendMail as the sender with cc and PDF', async () => {
  _resetGraphToken();
  const calls = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, o = {}) => {
    calls.push({ url: String(url), o });
    if (String(url).includes('login.microsoftonline.com')) return { ok: true, status: 200, json: async () => ({ access_token: 'tok', expires_in: 3600 }) };
    return { ok: true, status: 202, json: async () => ({}) };
  };
  try {
    const c = loadConfig(env).ms365;
    const mail = { fromName: 'ARAL Property Inspection Services', to: 'Client <c@example.com>', cc: ['office@example.com'], subject: 'Quotation', html: '<p>Hi</p>', attachments: [{ filename: 'QT.pdf', contentType: 'application/pdf', content: Buffer.from('%PDF') }] };
    await sendGraphMail(c, mail);
    await sendGraphMail(c, mail);
    assert.equal(calls.filter((x) => x.url.includes('login.microsoftonline.com/tid/')).length, 1);
    const send = calls.find((x) => x.url.includes('graph.microsoft.com'));
    assert.equal(send.url, 'https://graph.microsoft.com/v1.0/users/info%40araluae.com/sendMail');
    assert.equal(send.o.headers.Authorization, 'Bearer tok');
    const { message, saveToSentItems } = JSON.parse(send.o.body);
    assert.equal(saveToSentItems, true);
    assert.deepEqual(message.from.emailAddress, { address: 'info@araluae.com', name: 'ARAL Property Inspection Services' });
    assert.deepEqual(message.toRecipients, [{ emailAddress: { name: 'Client', address: 'c@example.com' } }]);
    assert.deepEqual(message.ccRecipients, [{ emailAddress: { address: 'office@example.com' } }]);
    assert.equal(message.body.contentType, 'HTML');
    assert.equal(message.attachments[0].contentBytes, Buffer.from('%PDF').toString('base64'));
  } finally { globalThis.fetch = real; }
});

test('sendGraphMail: a refused send surfaces Microsoft\'s reason', async () => {
  _resetGraphToken();
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => String(url).includes('login.')
    ? { ok: true, status: 200, json: async () => ({ access_token: 'tok', expires_in: 3600 }) }
    : { ok: false, status: 403, json: async () => ({ error: { message: 'Access is denied.' } }) };
  try {
    await assert.rejects(sendGraphMail(loadConfig(env).ms365, { to: 'c@example.com', subject: 's', text: 't' }), /Access is denied/);
  } finally { globalThis.fetch = real; }
});
