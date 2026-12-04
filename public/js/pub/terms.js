// Terms, privacy, refund and delivery policies: /terms.html?doc=terms|privacy|refund|delivery (English or Arabic)
import { api, h, fill, fmtDay, app, param, initLang, card, paras } from '/js/pub/shared.js';
import { getLang } from '/js/i18n.js';

const DOCS = [['terms', 'Terms & Conditions', 'الشروط والأحكام'], ['privacy', 'Privacy Policy', 'سياسة الخصوصية'], ['refund', 'Refund & Cancellation', 'الاسترداد والإلغاء'], ['delivery', 'Service Delivery', 'تقديم الخدمة']];
const doc = DOCS.some(([k]) => k === param('doc')) ? param('doc') : 'terms';
let page, site, err, loaded;

initLang(load).then(load); // language first, then the text in that language
async function load() {
  const lang = getLang();
  if (loaded === lang) return draw();
  try { [page, site] = await Promise.all([api('GET', `/api/public/legal/${doc}?lang=${lang}`), site || api('GET', '/api/public/site')]); loaded = lang; err = null; } catch (e) { err = e; }
  draw();
}

function draw() {
  const ar = getLang() === 'ar';
  const tabs = h('nav', { style: 'display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px' }, DOCS.map(([k, en, a]) => h('a', { class: `btn sm ${k === doc ? '' : 'alt'}`, href: `/terms.html?doc=${k}` }, ar ? a : en)));
  if (err) return fill(app, tabs, card(h('p', {}, err.message)));
  if (!page) return;
  document.title = `${page.title} · A R A L`;
  // the "DRAFT" reminder for the office is not shown to the public
  const body = page.body.split(/\n\s*\n/).filter((p) => !/^DRAFT/.test(p.trim())).join('\n\n');
  const pay = ar ? ['جميع الأسعار بالدرهم الإماراتي (AED).', 'نقبل بطاقات فيزا وماستركارد عبر صفحة دفع آمنة مع خدمة 3-D Secure.'] : ['All prices are in UAE dirhams (AED).', 'Visa and Mastercard are accepted on a secure payment page, with 3-D Secure.'];
  const L = ar ? { eff: 'ساري من', tel: 'هاتف', mob: 'جوال / واتساب', mail: 'البريد الإلكتروني', det: 'رقم رخصة دائرة الاقتصاد والسياحة', rera: 'رقم التسجيل لدى دائرة الأراضي / ريرا' } : { eff: 'Effective', tel: 'Tel', mob: 'Mobile / WhatsApp', mail: 'Email', det: 'DET licence no.', rera: 'DLD / RERA registration no.' };
  fill(app, tabs, card(h('h1', {}, page.title), h('p', { class: 'muted small' }, `${L.eff} ${fmtDay(page.effective_from)}`), ...paras(body)),
    card(h('h2', {}, site.company), h('p', { class: 'small' }, [site.address, site.phone && `${L.tel}: ${site.phone}`, site.mobile && `${L.mob}: ${site.mobile}`, site.email && `${L.mail}: ${site.email}`, site.licence && `${L.det}: ${site.licence}`, site.rera && `${L.rera}: ${site.rera}`].filter(Boolean).join(' · ')), ...pay.map((v) => h('p', { class: 'small muted' }, v))));
}
