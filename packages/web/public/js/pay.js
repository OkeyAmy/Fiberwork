// Checkout: /s/<slug> (payment link) → invoice → paid receipt; /pay/<orderId> opens an invoice directly.
// Signed-in payers send their session so the payment is recorded under "Paying freelancers".

import { api, fmtBpsPct, getRates, session } from './api.js';
import { formatAmountInput, parseAmount } from './link-form.js';
import { initRipples, toast } from './motion.js';
import { initSegmented, markInvalid, placeAllThumbs, segValue, setSeg } from './sheet.js';

const $ = (sel) => document.querySelector(sel);
const STATES = ['loading', 'error', 'link', 'order', 'paid', 'closed'];
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const initial = (s) => (String(s || 'F').trim().charAt(0) || 'F').toUpperCase();

const state = {
  link: null,
  data: null,
  es: null,
  timer: 0,
  redirectTimer: 0,
  slug: null,
  rates: null,
  idemSig: '',
  idemKey: '',
};

function makeIdempotencyKey() {
  if (globalThis.crypto?.randomUUID) return `web_${crypto.randomUUID()}`;
  return `web_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
}

function getCheckoutIdempotencyKey(sig) {
  if (state.idemSig !== sig || !state.idemKey) {
    state.idemSig = sig;
    state.idemKey = makeIdempotencyKey();
  }
  return state.idemKey;
}

function safeRedirectUrl(raw) {
  if (!raw || typeof raw !== 'string') return null;
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : null;
  } catch {
    return null;
  }
}

function updateRailHint(rail) {
  const spreadBps = state.rates?.fees?.lightningSpreadBps?.default ?? 40;
  const fiberBps = state.rates?.fees?.fiberFeeBps ?? 0;
  $('#l-rail-hint').textContent =
    rail === 'LIGHTNING'
      ? `Pay a Bitcoin Lightning invoice. A ${fmtBpsPct(spreadBps, '0.4')} swap fee is added.`
      : `${fmtBpsPct(fiberBps, '0')} fee. Pay the invoice from any Fiber wallet or node.`;
}

function renderVerificationEvents(container, events) {
  if (!container) return;
  if (!Array.isArray(events) || !events.length) {
    container.hidden = true;
    container.innerHTML = '';
    return;
  }
  container.hidden = false;
  container.innerHTML = `<div class="muted" style="font-weight:600;margin-bottom:6px">Verification log (${events.length})</div>` +
    events
      .slice(-5)
      .reverse()
      .map((ev) => {
        const at = ev.createdAt ? new Date(ev.createdAt).toLocaleTimeString('en-GB') : '';
        const status = ev.statusAfter || ev.invoiceStatus || 'checked';
        const note = ev.reason || ev.message || (ev.paidAmount ? `paid ${ev.paidAmount}` : '');
        return `<div style="display:flex;justify-content:space-between;gap:8px;padding:4px 0;border-top:1px solid var(--border-subtle)">
          <span><strong>${esc(status)}</strong>${note ? ` · ${esc(note)}` : ''}</span>
          <span class="mono muted">${esc(at)}</span>
        </div>`;
      })
      .join('');
}

function show(name) {
  STATES.forEach((s) => ($(`#st-${s}`).hidden = s !== name));
  if (name === 'link' || name === 'order') placeAllThumbs(document.body);
}

function fail(title, body) {
  $('#err-title').textContent = title;
  $('#err-body').textContent = body;
  show('error');
}

/* ---- Payment link ------------------------------------------------------- */
async function loadLink(slug) {
  state.slug = slug;
  try {
    const res = await api(`/api/payment-links/${encodeURIComponent(slug)}`, { auth: false });
    state.link = res;
    renderLink(res);
  } catch (err) {
    if (err.status === 404) fail("This link doesn't exist", 'Check the link with the person who sent it.');
    else fail("We couldn't open this link", err.message);
  }
}

function renderLink({ paymentLink: l, merchant, assets }) {
  document.title = `Pay ${merchant?.businessName || 'freelancer'} — FiberPay`;
  $('#l-initial').textContent = initial(merchant?.businessName);
  $('#l-payee').textContent = merchant?.businessName || 'Freelancer';
  $('#l-cat').textContent = merchant?.category || '';
  $('#l-title').textContent = l.title;
  $('#l-desc').hidden = !l.description;
  $('#l-desc').textContent = l.description || '';
  const assetMeta = Array.isArray(assets) ? assets.find((a) => a.symbol === l.assetSymbol) : null;
  const assetLabel = assetMeta ? `${assetMeta.symbol} (${assetMeta.name})` : l.assetSymbol;
  const fixed = l.amountNgnKobo !== null;
  $('#l-fixed').hidden = !fixed;
  $('#l-open').hidden = fixed;
  if (fixed) {
    $('#l-amount').textContent = `₦${new Intl.NumberFormat('en-NG').format(Number(BigInt(l.amountNgnKobo)) / 100)}`;
    $('#l-asset').textContent = `Settles to the freelancer in ${assetLabel}`;
  }
  const rail = l.defaultRail || 'FIBER';
  setSeg(document.body, 'rail', rail);
  updateRailHint(rail);
  $('#l-who').textContent = session.token
    ? 'You’re signed in, so this payment is saved to your FiberPay dashboard.'
    : 'Paying for a company? Log in first to keep a record of this payment.';
  if (!l.active) {
    $('#l-alert').textContent = 'This link is turned off, so it can’t take payments right now. Ask the freelancer for a new one.';
    $('#l-alert').hidden = false;
    $('#l-submit').disabled = true;
  }
  show('link');
  if (!fixed) setTimeout(() => $('#l-amount-input').focus(), 200);
}

async function submitLink(e) {
  e.preventDefault();
  const l = state.link.paymentLink;
  const body = { rail: segValue(document.body, 'rail') };
  if (l.amountNgnKobo === null) {
    const { normal, value } = parseAmount($('#l-amount-input').value);
    if (markInvalid($('#l-open'), $('#l-amount-error'), !(value > 0))) return $('#l-amount-input').focus();
    body.amountNgn = normal;
  }
  const sig = `${l.slug}:${body.rail}:${body.amountNgn ?? l.amountNgnKobo ?? ''}`;
  const idempotencyKey = getCheckoutIdempotencyKey(sig);
  const btn = $('#l-submit');
  btn.disabled = true;
  btn.classList.add('is-loading');
  $('#l-alert').hidden = true;
  try {
    const data = await api(`/api/payment-links/${encodeURIComponent(l.slug)}/checkout`, {
      method: 'POST',
      body: { ...body, idempotencyKey },
      headers: { 'Idempotency-Key': idempotencyKey },
      auth: Boolean(session.token),
    });
    state.idemSig = '';
    state.idemKey = '';
    history.pushState({ orderId: data.order.id }, '', `/pay/${data.order.id}`);
    openOrder(data);
  } catch (err) {
    $('#l-alert').textContent =
      err.status === 502 || /fiber|rpc|connect/i.test(err.message)
        ? `The payment network isn't reachable right now, so we couldn't create an invoice. Try again in a moment. (${err.message})`
        : err.message;
    $('#l-alert').hidden = false;
  } finally {
    btn.disabled = false;
    btn.classList.remove('is-loading');
  }
}

/* ---- Invoice ------------------------------------------------------------ */
async function loadOrder(id) {
  try {
    const data = await api(`/api/orders/${encodeURIComponent(id)}`, { auth: false });
    openOrder(data);
  } catch (err) {
    if (err.status === 404 || err.status === 400) fail('Invoice not found', 'This payment may have been removed. Ask for a new link.');
    else fail("We couldn't load this invoice", err.message);
  }
}

function openOrder(data) {
  state.data = data;
  render();
  subscribe(data.order.id);
  checkTestWallet();
}

function render() {
  const { order, merchant, swapOrder, formatted } = state.data;
  clearInterval(state.timer);
  if (order.status === 'PAID') return renderPaid();
  if (order.status === 'EXPIRED' || order.status === 'CANCELLED') return renderClosed(order.status);

  const lightning = order.rail === 'LIGHTNING';
  $('#o-payee').textContent = `Paying ${merchant?.businessName || 'freelancer'}`;
  $('#o-amount').textContent = formatted?.amountNgn || '';
  $('#o-asset').textContent = lightning && swapOrder
    ? `${swapOrder.amountSats} sats via Lightning (incl. ${swapOrder.feeSats} sats swap fee)`
    : `${formatted?.expectedAmount || ''} ${order.assetSymbol} over Nervos Fiber`;
  $('#o-qr').src = state.data.qrDataUrl || '';
  $('#o-invoice').textContent = (lightning ? order.lightningInvoice : order.invoiceAddress) || '—';
  $('#o-step1').textContent = lightning ? 'Open your Lightning wallet' : 'Open your Fiber wallet';
  $('#o-step2-sub').textContent = lightning
    ? 'It settles to the freelancer through an atomic swap — no middleman holds it.'
    : 'Fiber payments settle in seconds with no collection fee.';
  const s = $('#o-status');
  s.className = `badge ${order.status === 'UNDER_REVIEW' ? 'badge-warning' : 'badge-info'}`;
  s.textContent = order.status === 'UNDER_REVIEW' ? 'under review' : 'waiting for payment';
  const anomalyEl = $('#o-anomaly');
  if (order.anomalyReason) {
    anomalyEl.textContent = `Verification notice: ${order.anomalyReason}`;
    anomalyEl.hidden = false;
  } else {
    anomalyEl.hidden = true;
  }
  renderVerificationEvents($('#o-verification'), state.data.verificationEvents);
  show('order');

  const tick = () => {
    const left = new Date(order.expiresAt) - Date.now();
    if (left <= 0) {
      clearInterval(state.timer);
      $('#o-expiry').textContent = 'Invoice expired';
      verify(true);
      return;
    }
    const m = Math.floor(left / 60000);
    const sec = Math.floor((left % 60000) / 1000);
    $('#o-expiry').textContent = `Waiting for payment · expires in ${m}:${String(sec).padStart(2, '0')}`;
  };
  tick();
  state.timer = setInterval(tick, 1000);
}

function renderPaid() {
  const { order, merchant, formatted } = state.data;
  closeStream();
  clearInterval(state.redirectTimer);
  $('#p-sub').textContent = `${formatted?.amountNgn || ''} sent to ${merchant?.businessName || 'the freelancer'}.`;
  const rows = [
    ['Paid to', merchant?.businessName || '—'],
    ['Amount', formatted?.amountNgn || '—'],
    ['Settled as', `${formatted?.expectedAmount || ''} ${order.assetSymbol}`],
    ['Rail', order.rail === 'LIGHTNING' ? 'Bitcoin Lightning' : 'Nervos Fiber'],
    ['Receipt', order.id],
    ['Settled', new Date(order.settledAt || Date.now()).toLocaleString('en-GB')],
  ];
  if (order.anomalyReason) rows.push(['Note', order.anomalyReason]);
  $('#p-receipt').innerHTML = rows.map(([k, v], i) => `<div style="--i:${i}"><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join('');
  renderVerificationEvents($('#p-verification'), state.data.verificationEvents);

  const redirectTo = safeRedirectUrl(order.successUrl);
  const actions = [];
  if (redirectTo) {
    actions.push(`<a class="btn btn-primary btn-sm" href="${esc(redirectTo)}" rel="noopener noreferrer">Continue to ${esc(new URL(redirectTo).hostname)}</a>`);
  }
  if (session.token) {
    actions.push(`<a class="btn ${redirectTo ? 'btn-ghost' : 'btn-primary'} btn-sm" href="/dashboard#payments">View in dashboard</a>`);
  }
  actions.push(`<button class="btn ${redirectTo || session.token ? 'btn-ghost' : 'btn-primary'} btn-sm" type="button" onclick="print()">Print receipt</button>`);
  $('#p-actions').innerHTML = actions.join('');

  const note = $('#p-redirect-note');
  if (redirectTo) {
    let left = 5;
    note.hidden = false;
    note.innerHTML = `Redirecting in <strong id="p-redir-sec">${left}</strong>s… <button type="button" class="link-btn" id="p-redir-cancel">Stay here</button>`;
    $('#p-redir-cancel')?.addEventListener('click', () => {
      clearInterval(state.redirectTimer);
      note.hidden = true;
    });
    state.redirectTimer = setInterval(() => {
      left -= 1;
      const secEl = $('#p-redir-sec');
      if (secEl) secEl.textContent = String(Math.max(0, left));
      if (left <= 0) {
        clearInterval(state.redirectTimer);
        location.assign(redirectTo);
      }
    }, 1000);
  } else {
    note.hidden = true;
  }
  show('paid');
}

function renderClosed(status) {
  closeStream();
  $('#c-title').textContent = status === 'EXPIRED' ? 'This invoice expired' : 'This payment was cancelled';
  const slug = state.slug || state.data.paymentLink?.slug || state.data.merchant?.slug;
  $('#c-again').href = slug ? `/s/${slug}` : '/';
  $('#c-again').hidden = !slug;
  show('closed');
}

/* ---- Live updates ------------------------------------------------------- */
function subscribe(orderId) {
  closeStream();
  if (state.data.order.status !== 'PENDING' && state.data.order.status !== 'UNDER_REVIEW') return;
  const es = new EventSource(`/api/orders/${encodeURIComponent(orderId)}/events`);
  state.es = es;
  es.onmessage = (evt) => {
    try {
      const msg = JSON.parse(evt.data);
      if (msg.type !== 'order_update' || msg.order?.id !== orderId) return;
      const before = state.data.order.status;
      state.data = { ...state.data, order: { ...state.data.order, ...msg.order }, swapOrder: msg.swapOrder ?? state.data.swapOrder };
      if (before !== state.data.order.status) {
        api(`/api/orders/${encodeURIComponent(orderId)}`, { auth: false })
          .then((fresh) => {
            state.data = { ...state.data, ...fresh };
            render();
          })
          .catch(() => render());
      }
    } catch {
      /* ignore malformed frames */
    }
  };
}
function closeStream() {
  state.es?.close();
  state.es = null;
}

async function verify(quiet = false) {
  const btn = $('#o-verify');
  btn.classList.add('is-loading');
  btn.disabled = true;
  try {
    const res = await api(`/api/orders/${encodeURIComponent(state.data.order.id)}/verify`, { method: 'POST', auth: false });
    const before = state.data.order.status;
    state.data = { ...state.data, order: res.order, swapOrder: res.swapOrder ?? state.data.swapOrder };
    if (before !== res.order.status || res.order.anomalyReason) {
      const fresh = await api(`/api/orders/${encodeURIComponent(state.data.order.id)}`, { auth: false }).catch(() => null);
      if (fresh) state.data = { ...state.data, ...fresh };
      render();
    } else if (!quiet) $('#o-feedback').textContent = 'Not received yet. This page updates as soon as it lands.';
  } catch (err) {
    if (!quiet) $('#o-feedback').textContent = err.message;
  } finally {
    btn.classList.remove('is-loading');
    btn.disabled = false;
  }
}

// Devnet only: the API can pay from its own funded test wallet.
async function checkTestWallet() {
  try {
    const st = await api('/api/customer-wallet/status', { auth: false });
    const rail = state.data.order.rail;
    $('#o-test-pay').hidden = !(rail === 'LIGHTNING' ? st.lndCustomer : st.fiberPayer);
  } catch {
    $('#o-test-pay').hidden = true;
  }
}
async function testPay() {
  const btn = $('#o-test-pay');
  btn.classList.add('is-loading');
  btn.disabled = true;
  const path = state.data.order.rail === 'LIGHTNING' ? '/api/customer-wallet/lightning/pay' : '/api/customer-wallet/fiber/pay';
  try {
    const res = await api(path, { method: 'POST', body: { orderId: state.data.order.id }, auth: false });
    state.data = { ...state.data, order: res.order, swapOrder: res.swapOrder ?? state.data.swapOrder };
    render();
  } catch (err) {
    $('#o-feedback').textContent = err.message;
  } finally {
    btn.classList.remove('is-loading');
    btn.disabled = false;
  }
}

/* ---- Boot --------------------------------------------------------------- */
function route() {
  const path = location.pathname;
  const slug = path.match(/^\/(?:s|link)\/([a-z0-9-]+)\/?$/i)?.[1];
  const orderId = path.match(/^\/pay\/([0-9a-f-]{36})\/?$/i)?.[1];
  closeStream();
  clearInterval(state.timer);
  if (orderId) loadOrder(orderId);
  else if (slug) loadLink(slug.toLowerCase());
  else fail('Nothing to pay here', 'Open the payment link the freelancer sent you.');
}

initRipples();
initSegmented(document.body);
getRates().then((r) => {
  if (r) {
    state.rates = r;
    updateRailHint(segValue(document.body, 'rail') || 'FIBER');
  }
});
document.querySelector('[data-segmented="rail"]').addEventListener('change', (e) => {
  updateRailHint(e.detail);
});
$('#l-amount-input').addEventListener('input', (e) => {
  if (formatAmountInput(e.target) > 0) markInvalid($('#l-open'), $('#l-amount-error'), false);
});
$('#link-pay-form').addEventListener('submit', submitLink);
$('#o-copy').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText($('#o-invoice').textContent);
    toast('Invoice copied — paste it in your wallet');
  } catch {
    toast('Select the invoice text and copy it', { tone: 'error' });
  }
});
$('#o-verify').addEventListener('click', () => verify(false));
$('#o-test-pay').addEventListener('click', testPay);
window.addEventListener('popstate', route);
window.addEventListener('resize', () => placeAllThumbs(document.body));
route();
