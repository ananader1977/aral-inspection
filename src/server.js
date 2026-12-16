import { loadConfig, validateConfig, emailOn } from './config.js';
import { createContext, createWebApp } from './app.js';

const config = loadConfig();
const problems = validateConfig(config);
if (problems.length) {
  console.error('Configuration problems:\n - ' + problems.join('\n - '));
  process.exit(1);
}
const ctx = createContext({ config });
const server = createWebApp(ctx).server();

if (ctx.seeded) console.log('[setup] Service catalogue, prices, picklists, checklists and draft report wording loaded.');
if (ctx.createdUsers.length) {
  console.log('\n=== Accounts created ===');
  for (const u of ctx.createdUsers) console.log(`  ${u.role.padEnd(12)} ${u.email}   password: ${u.password || '(from environment)'}`);
  console.log('Generated passwords are shown once. Change them after signing in.\n');
}
if (config.paymentProvider === 'mock') console.warn('[info] PAYMENT_PROVIDER=mock: card payments use the DEMO checkout (no real money).');
if (config.paymentProvider === 'ngenius') console.log(`[info] PAYMENT_PROVIDER=ngenius: Network International N-Genius (${config.ngenius.env}). ${config.ngenius.env === 'live' ? 'REAL cards are charged.' : 'Sandbox: no real money.'}`);
if (!emailOn(config)) console.warn('[info] Email not configured (MS365_* or SMTP): emails are only logged (Settings > Messages).');
if (config.ai.apiKey) console.log(`[info] AI photo suggestions: ${ctx.ai.label()}, model ${ctx.ai.model()}.`);
if (!config.require2fa) console.warn('[warn] REQUIRE_2FA=false: two-step sign-in is not enforced. Use only for testing.');

// hourly: expire old quotations, send overdue-invoice reminders, nightly database backup (after 02:00 Dubai)
const tick = async () => {
  await ctx.finance.tick().then((r) => { if (r.expired || r.reminded) console.log(`[tick] quotes expired: ${r.expired}, reminders sent: ${r.reminded}`); }).catch((e) => console.error('[tick]', e.message));
  await ctx.reconcilePayments?.().then((r) => { if (r.settled) console.log(`[payments] settled ${r.settled} card payment(s) the payer did not return from`); }).catch((e) => console.error('[payments]', e.message));
  await ctx.backup.tick().then((r) => { if (r) console.log(`[backup] ${r.name} saved to ${r.storage} (${Math.round(r.size / 1024)} KB${r.encrypted ? ', encrypted' : ''})${r.driveError ? ' - Google Drive failed: ' + r.driveError : ''}`); }).catch((e) => console.error('[backup] failed:', e.message));
};
setTimeout(tick, 30000).unref();
setInterval(tick, 60 * 60 * 1000).unref();

server.listen(config.port, () => console.log(`A R A L inspection app running at ${config.baseUrl} (port ${config.port})`));
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 3000).unref(); });
