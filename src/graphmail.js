// Sends email through Microsoft 365 (Microsoft Graph sendMail) with an app registration (client credentials).
// Needs an Entra app with the Mail.Send application permission, admin consent, and ideally limited to the sender mailbox.
let cached = { key: '', token: '', exp: 0 };

async function token(c) {
  const key = `${c.tenantId}|${c.clientId}`;
  if (cached.key === key && cached.exp > Date.now() + 60_000) return cached.token;
  const r = await fetch(`https://login.microsoftonline.com/${encodeURIComponent(c.tenantId)}/oauth2/v2.0/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: c.clientId, client_secret: c.clientSecret, scope: 'https://graph.microsoft.com/.default', grant_type: 'client_credentials' }).toString(),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error(`Microsoft 365 sign-in failed: ${j.error_description || j.error || r.status}`.slice(0, 300));
  cached = { key, token: j.access_token, exp: Date.now() + (Number(j.expires_in) || 3600) * 1000 };
  return cached.token;
}

const addr = (a) => {
  const m = /^\s*(.*?)\s*<([^>]+)>\s*$/.exec(a);
  return m ? { emailAddress: { name: m[1].replace(/^"|"$/g, ''), address: m[2].trim() } } : { emailAddress: { address: String(a).trim() } };
};

export async function sendGraphMail(c, { fromName, to, cc = [], subject, text, html, attachments = [] }) {
  const t = await token(c);
  const message = {
    subject,
    body: html ? { contentType: 'HTML', content: html } : { contentType: 'Text', content: text || '' },
    from: { emailAddress: { address: c.sender, ...(fromName ? { name: fromName } : {}) } },
    toRecipients: [].concat(to).filter(Boolean).map(addr),
    ccRecipients: [].concat(cc).filter(Boolean).map(addr),
    attachments: attachments.map((a) => ({
      '@odata.type': '#microsoft.graph.fileAttachment',
      name: a.filename,
      contentType: a.contentType || 'application/octet-stream',
      contentBytes: Buffer.from(a.content).toString('base64'),
    })),
  };
  const r = await fetch(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(c.sender)}/sendMail`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${t}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ message, saveToSentItems: true }),
  });
  if (r.status !== 202) {
    const j = await r.json().catch(() => ({}));
    throw new Error(`Microsoft 365 rejected the message: ${j.error?.message || r.status}`.slice(0, 300));
  }
  return { accepted: message.toRecipients.length + message.ccRecipients.length };
}

export function _resetGraphToken() { cached = { key: '', token: '', exp: 0 }; }
