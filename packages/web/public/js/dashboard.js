// Dashboard: session guard, two workspaces on one wallet, empty states, network status.
//   "Paying freelancers" — every account: payments this wallet sent (GET /api/payer/orders).
//   "Getting paid"       — any payee profile (merchant) the wallet owns: links, payments in, payouts.

import { api, ApiError, session } from './api.js';
import { copyText, initLinkForm, openLinkEditor, setLinkFormContext } from './link-form.js';
import { countUp, initRipples, navigate, toast } from './motion.js';
import { fillProfileForm, fromBaseUnits, initPayouts, loadBanks, setPayoutContext } from './payouts.js';
import { closeSheet, markInvalid, openSheet } from './sheet.js';
import { shortAddr, signOut } from './wallet.js';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const MODE_KEY = 'fiberpay.web.mode';
const state = {
  user: null,
  merchants: [],
  merchant: null,
  mode: 'paying',
  orders: [],
  payerOrders: [],
  links: [],
  withdrawals: [],
  balances: [],
  newLinkId: null,
};

/* ---- Formatting --------------------------------------------------------- */
const ngn = new Intl.NumberFormat('en-NG', { maximumFractionDigits: 0 });
const koboToNaira = (kobo) => Number(BigInt(kobo ?? 0) / 100n);
const fmtNaira = (naira) => `₦${ngn.format(naira)}`;
const fmtDate = (d) =>
  d ? new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '—';
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const initial = (s) => (String(s || 'F').trim().charAt(0) || 'F').toUpperCase();

const STATUS_BADGE = {
  PAID: 'badge-success',
  COMPLETED: 'badge-success',
  PENDING: 'badge-info',
  PROCESSING: 'badge-info',
  UNDER_REVIEW: 'badge-warning',
  FAILED: 'badge-danger',
};
const badge = (status, label) =>
  `<span class="badge ${STATUS_BADGE[status] || ''}">${esc(label || String(status).replace('_', ' ').toLowerCase())}</span>`;

const ICON = {
  copy: '<svg width="16" height="16" viewBox="0 0 20 20"><rect x="7" y="7" width="9.5" height="9.5" rx="2" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M13 7V5.5A1.5 1.5 0 0 0 11.5 4h-6A1.5 1.5 0 0 0 4 5.5v6A1.5 1.5 0 0 0 5.5 13H7" fill="none" stroke="currentColor" stroke-width="1.6"/></svg>',
  edit: '<svg width="16" height="16" viewBox="0 0 20 20"><path d="M4 16h3l8.5-8.5a2.1 2.1 0 0 0-3-3L4 13Z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg>',
  arrow: '<svg width="16" height="16"><use href="#i-arrow" /></svg>',
  tick: '<svg width="16" height="16" viewBox="0 0 20 20"><path d="m5 10.5 3.2 3.2L15 6.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
};

/* ---- Visual helpers ----------------------------------------------------- */
function buildDots(el, cols, rows, columnsOn = []) {
  const color = el.dataset.color || 'var(--blue-500)';
  el.innerHTML = '';
  for (let x = 0; x < cols; x++) {
    const col = document.createElement('div');
    col.className = 'dots-col';
    const on = columnsOn[x] || { n: 0 };
    for (let y = 0; y < rows; y++) {
      const dot = document.createElement('span');
      const lit = rows - y <= on.n;
      dot.className = `dot${lit ? ' on' : ''}`;
      dot.style.setProperty('--d', String(x * rows + y));
      dot.style.setProperty('--x', String(x));
      if (lit) dot.style.setProperty('--c', on.color || color);
      col.append(dot);
    }
    el.append(col);
  }
}

function sparkFor(el, value) {
  const [cols, rows] = el.dataset.dots.split('x').map(Number);
  if (!value) {
    el.classList.add('is-empty');
    buildDots(el, cols, rows);
    return;
  }
  el.classList.remove('is-empty');
  // A gentle rising shape: a cue that there's activity, not a data series.
  const heights = Array.from({ length: cols }, (_, i) =>
    Math.max(1, Math.round(((i + 1) / cols) * rows * (0.6 + 0.4 * Math.abs(Math.sin(i * 1.7))))),
  );
  buildDots(el, cols, rows, heights.map((n) => ({ n })));
}

function identicon(seed) {
  let h = 2166136261;
  for (const ch of seed || 'fiberpay') h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
  const hue = 210 + (h % 30);
  let cells = '';
  for (let y = 0; y < 5; y++) {
    for (let x = 0; x < 3; x++) {
      if ((h >> (y * 3 + x)) & 1) {
        cells += `<rect x="${x}" y="${y}" width="1" height="1"/>`;
        if (x < 2) cells += `<rect x="${4 - x}" y="${y}" width="1" height="1"/>`;
      }
    }
  }
  return `<svg viewBox="-1 -1 7 7" width="34" height="34" fill="hsl(${hue} 72% 46%)" style="background:hsl(${hue} 80% 95%)">${cells}</svg>`;
}

function emptyState(el, { icon, title, body, endpoint, action }) {
  el.hidden = false;
  el.innerHTML = `
    <div class="empty-art"><svg width="26" height="26"><use href="#${icon}" /></svg></div>
    <h3>${esc(title)}</h3>
    <p>${esc(body)}</p>
    ${endpoint ? `<span class="endpoint">${esc(endpoint)}</span>` : ''}
    ${action ? `<button class="btn btn-primary btn-sm" type="button" data-action="${esc(action.id)}">${esc(action.label)}</button>` : ''}`;
}

function renderTable(bodyEl, emptyEl, rows, empty) {
  bodyEl.innerHTML = rows.join('');
  bodyEl.closest('table').hidden = rows.length === 0;
  if (rows.length) emptyEl.hidden = true;
  else emptyState(emptyEl, empty);
}

/* ---- Navigation --------------------------------------------------------- */
function moveIndicator() {
  const active = $('.nav .nav-item.is-active');
  const ind = $('#nav-indicator');
  if (!active || active.offsetParent === null) {
    ind.style.opacity = '0';
    return;
  }
  ind.style.opacity = '1';
  ind.style.transform = `translateY(${active.offsetTop}px)`;
}

function showView(name) {
  const items = $$('.nav .nav-item[data-view]').filter((a) => !a.hidden);
  if (!items.some((a) => a.dataset.view === name)) name = 'overview';
  items.forEach((a) => a.classList.toggle('is-active', a.dataset.view === name));
  $$('[data-view-panel]').forEach((v) => v.classList.toggle('is-active', v.dataset.viewPanel === name));
  moveIndicator();
  $('#shell').classList.remove('is-open');
}

/* ---- Workspace switcher ------------------------------------------------- */
function realName(user) {
  // The API fills in `<wallet> User` when no name was given; treat that as no name.
  const n = user?.displayName?.trim();
  if (!n || (user.walletProvider && n === `${user.walletProvider} User`)) return '';
  return n;
}

function renderWorkspaceMenu() {
  const menu = $('#workspace-menu');
  const tick = (on) => (on ? `<span class="ws-tick">${ICON.tick}</span>` : '');
  const payingName = realName(state.user) || shortAddr(state.user.evmAddress || state.user.walletAddress) || 'This wallet';
  menu.innerHTML = `
    <div class="ws-label">Pay freelancers</div>
    <button class="ws-item" role="menuitemradio" aria-checked="${state.mode === 'paying'}" data-ws="paying">
      <span class="switcher-ico ws-ico-paying">${esc(initial(payingName))}</span>
      <span><strong>${esc(payingName)}</strong><small>Paying freelancers</small></span>${tick(state.mode === 'paying')}
    </button>
    <div class="ws-label">Get paid</div>
    ${state.merchants
      .map(
        (m) => `<button class="ws-item" role="menuitemradio" aria-checked="${state.mode === 'getpaid' && state.merchant?.id === m.id}" data-ws="getpaid" data-merchant="${esc(m.id)}">
        <span class="switcher-ico">${esc(initial(m.businessName))}</span>
        <span><strong>${esc(m.businessName)}</strong><small>Getting paid · ${esc(m.category)}</small></span>${tick(state.mode === 'getpaid' && state.merchant?.id === m.id)}
      </button>`,
      )
      .join('')}
    <div class="ws-sep"></div>
    <button class="ws-item" role="menuitem" data-action="start-getting-paid">
      <span class="switcher-ico ws-ico-add">+</span>
      <span><strong>${state.merchants.length ? 'Add a payee profile' : 'Start getting paid'}</strong><small>Send payment links from this wallet</small></span>
    </button>`;
}

function toggleMenu(open) {
  const btn = $('#account-switcher');
  const menu = $('#workspace-menu');
  const next = open ?? menu.hidden;
  menu.hidden = !next;
  btn.setAttribute('aria-expanded', String(next));
  if (next) menu.querySelector('.ws-item')?.focus();
}

async function switchWorkspace(mode, merchantId) {
  toggleMenu(false);
  state.mode = mode;
  if (mode === 'getpaid') {
    state.merchant = state.merchants.find((m) => m.id === merchantId) || state.merchants[0] || null;
    if (!state.merchant) state.mode = 'paying';
  }
  localStorage.setItem(MODE_KEY, state.mode);
  if (state.merchant) session.merchantId = state.merchant.id;
  document.querySelector('.main').animate([{ opacity: 0.4, transform: 'translateY(6px)' }, { opacity: 1, transform: 'none' }], {
    duration: 380,
    easing: 'cubic-bezier(.2,.8,.2,1)',
  });
  renderAccount();
  await loadWorkspace();
}

/* ---- Rendering ---------------------------------------------------------- */
function orderRow(o) {
  const ref = o.externalOrderRef || o.id.slice(0, 8);
  const who = state.mode === 'paying' && o.payee ? o.payee.businessName : null;
  const search = `${ref} ${who || ''} ${o.status} ${o.rail}`.toLowerCase();
  return `<tr data-search="${esc(search)}">
    <td>${who ? `<div class="payee"><span class="switcher-ico">${esc(initial(who))}</span><span>${esc(who)}<small class="mono">${esc(ref)}</small></span></div>` : `<span class="mono">${esc(ref)}</span>`}</td>
    <td>${fmtNaira(koboToNaira(o.amountNgnKobo))}</td>
    <td>${esc(o.rail === 'LIGHTNING' ? 'Lightning' : 'Fiber')}</td>
    <td>${badge(o.status)}</td>
    <td class="hide-sm">${fmtDate(o.settledAt || o.createdAt)}</td>
  </tr>`;
}

function renderChart(orders) {
  const DAYS = 30;
  const ROWS = 7;
  const el = $('#chart-dots');
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const buckets = Array.from({ length: DAYS }, () => ({ total: 0, lightning: 0 }));
  for (const o of orders.filter((o) => o.status === 'PAID')) {
    const d = new Date(o.settledAt || o.createdAt);
    d.setHours(0, 0, 0, 0);
    const idx = DAYS - 1 - Math.round((today - d) / 86400000);
    if (idx < 0 || idx >= DAYS) continue;
    const naira = koboToNaira(o.amountNgnKobo);
    buckets[idx].total += naira;
    if (o.rail === 'LIGHTNING') buckets[idx].lightning += naira;
  }
  const max = Math.max(0, ...buckets.map((b) => b.total));
  const total = buckets.reduce((s, b) => s + b.total, 0);
  el.classList.toggle('is-empty', max === 0);
  buildDots(
    el,
    DAYS,
    ROWS,
    buckets.map((b) => ({
      n: b.total ? Math.max(1, Math.round((b.total / max) * ROWS)) : 0,
      color: b.lightning > b.total / 2 ? 'var(--cyan-400)' : 'var(--blue-600)',
    })),
  );
  $('#chart-empty').hidden = max > 0;
  const t = $('#chart-total');
  if (total) countUp(t, { to: total, prefix: '₦' });
  else t.textContent = '₦0';
  const axis = [];
  for (const back of [29, 22, 15, 8, 0]) {
    const d = new Date(today);
    d.setDate(d.getDate() - back);
    axis.push(`<span>${d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}</span>`);
  }
  $('#chart-axis').innerHTML = axis.join('');
}

function renderAccount() {
  const { user, merchant, mode } = state;
  const name = realName(user);
  const addr = user.evmAddress || user.walletAddress;
  const getpaid = mode === 'getpaid' && merchant;

  $('#acct-name').textContent = getpaid ? merchant.businessName : name || shortAddr(addr);
  $('#acct-kind').textContent = getpaid ? `Getting paid · ${merchant.category || 'Services'}` : 'Paying freelancers';
  $('#acct-initial').textContent = initial(getpaid ? merchant.businessName : name || 'P');
  $('#acct-initial').style.background = getpaid ? '' : 'var(--blue-600)';
  $('#user-name').textContent = name || merchant?.businessName || 'Wallet account';
  $('#user-addr').textContent = shortAddr(addr, 6, 4) || '—';
  $('#identicon').innerHTML = identicon(addr || user.id);
  const first = (name || (getpaid ? merchant.businessName : '')).split(' ')[0];
  $('#greeting').textContent = first ? `Welcome back, ${first}` : 'Welcome back';
  $('#greeting-sub').textContent = getpaid
    ? 'Money you have been paid, the links you share, and your payouts.'
    : "Payments you've sent to freelancers, all in one place.";

  $$('[data-mode]').forEach((el) => (el.hidden = el.dataset.mode !== mode));
  showView(location.hash.slice(1));
  renderWorkspaceMenu();

  const cta = $('#primary-cta');
  if (getpaid) {
    $('#primary-cta-label').textContent = 'New payment link';
    cta.setAttribute('href', '#links');
    cta.dataset.action = 'new-link';
  } else {
    $('#primary-cta-label').textContent = 'Pay a freelancer';
    cta.setAttribute('href', '#freelancers');
    cta.dataset.action = 'pay';
  }

  const MONO = new Set(['EVM address', 'CKB address']);
  const rows = [
    ['Workspaces', state.merchants.length ? `Paying freelancers + ${state.merchants.length} payee profile${state.merchants.length > 1 ? 's' : ''}` : 'Paying freelancers'],
    ['Display name', name || '—'],
    ['Wallet', user.walletProvider ? `${user.walletProvider} · ${user.walletType || ''}` : user.walletType || '—'],
    ['EVM address', user.evmAddress || '—'],
    ['CKB address', user.walletAddress || '—'],
    ['Member since', fmtDate(user.createdAt)],
  ];
  $('#settings-list').innerHTML = rows
    .map(([k, v]) => `<div class="kv"><dt>${esc(k)}</dt><dd class="${MONO.has(k) ? 'mono' : ''}">${esc(v)}</dd></div>`)
    .join('');

  setLinkFormContext({ merchantId: getpaid ? merchant.id : '' });
  setPayoutContext({ merchant: getpaid ? merchant : null, user });
  if (getpaid) fillProfileForm();
}

function setKpi(n, value, { money = false, note, label } = {}) {
  const el = $(`#kpi${n}`);
  if (label) $(`#kpi${n}-label`).textContent = label;
  if (value) countUp(el, { to: value, prefix: money ? '₦' : '' });
  else el.textContent = money ? '₦0' : '0';
  if (note) $(`#kpi${n}-note`).textContent = note;
  sparkFor(el.closest('.panel').querySelector('[data-dots]'), value);
}

function payeesFrom(orders) {
  const byId = new Map();
  for (const o of orders) {
    if (!o.payee) continue;
    const p = byId.get(o.payee.id) || { ...o.payee, total: 0, count: 0, last: null };
    if (o.status === 'PAID') {
      p.total += koboToNaira(o.amountNgnKobo);
      p.count += 1;
      const at = new Date(o.settledAt || o.createdAt);
      if (!p.last || at > p.last) p.last = at;
    }
    byId.set(o.payee.id, p);
  }
  return [...byId.values()].sort((a, b) => (b.last || 0) - (a.last || 0));
}

function renderGetPaid() {
  const { orders, links, withdrawals, balances } = state;
  const paid = orders.filter((o) => o.status === 'PAID');
  const paidNaira = paid.reduce((s, o) => s + koboToNaira(o.amountNgnKobo), 0);
  const available = balances.reduce((s, b) => s + koboToNaira(b.estimatedNgnKobo || 0), 0);
  const active = links.filter((l) => l.active).length;

  $('#count-payments').textContent = String(orders.length);
  $('#count-links').textContent = String(links.length);
  setKpi(1, available, { money: true, label: 'Balance', note: available ? 'Estimated in naira, ready to withdraw' : 'Nothing received yet' });
  setKpi(2, paid.length, { label: 'Payments', note: paid.length ? `${fmtNaira(paidNaira)} received, all time` : 'Paid orders, all time' });
  setKpi(3, active, { label: 'Active links', note: active ? `${links.length} link${links.length === 1 ? '' : 's'} in total` : 'Share one to get paid' });
  $('#kpi1-link').setAttribute('href', '#payouts');
  $('#kpi3-link').setAttribute('href', '#links');
  $('#chart-title').textContent = 'Money received';
  $('#chart-unit').textContent = 'received';
  $('#chart-empty-title').textContent = 'No payments yet';
  $('#chart-empty-sub').textContent = 'Share a payment link and daily totals show up here.';
  $('#recent-title').textContent = 'Recent payments';
  $('#payments-sub').textContent = 'Every payment companies have sent you, its rail and its status.';
  renderChart(orders);

  const paymentsEmpty = {
    icon: 'i-pay',
    title: 'No payments yet',
    body: 'When a company pays one of your links, it lands here with its rail and status.',
    action: { id: 'new-link', label: 'Create payment link' },
  };
  renderRecent(paymentsEmpty);
  renderTable($('#payments-body'), $('#payments-empty'), orders.map(orderRow), paymentsEmpty);

  renderTable(
    $('#links-body'),
    $('#links-empty'),
    links.map(
      (l) => `<tr data-slug="${esc(l.slug)}"${l.id === state.newLinkId ? ' class="is-new"' : ''}>
        <td>${esc(l.title)}</td>
        <td>${l.amountNgnKobo ? fmtNaira(koboToNaira(l.amountNgnKobo)) : 'Any amount'}</td>
        <td>${esc(l.defaultRail === 'LIGHTNING' ? 'Lightning' : 'Fiber')}</td>
        <td><button type="button" class="switch" role="switch" aria-checked="${l.active}" data-link-toggle aria-label="${l.active ? 'Turn off' : 'Turn on'} ${esc(l.title)}"></button></td>
        <td class="hide-sm"><a class="mono" href="${esc(l.sharePath || `/s/${l.slug}`)}" target="_blank" rel="noopener">/s/${esc(l.slug)}</a></td>
        <td class="col-actions"><div class="row-actions">
          <button type="button" class="row-btn" data-link-copy title="Copy link" aria-label="Copy link">${ICON.copy}</button>
          <button type="button" class="row-btn" data-link-edit title="Edit" aria-label="Edit link">${ICON.edit}</button>
        </div></td>
      </tr>`,
    ),
    {
      icon: 'i-link',
      title: 'No payment links yet',
      body: 'A payment link is a URL and QR code a company can pay from. Set a fixed amount or let them enter one.',
      action: { id: 'new-link', label: 'Create payment link' },
    },
  );

  $('#balance-grid').innerHTML = balances
    .map(
      (b, i) => `<article class="panel balance-card" style="--i:${i}">
        <div class="asset"><span>${esc(b.assetSymbol)}</span>${BigInt(b.availableBalance) > 0n ? badge('PAID', 'available') : ''}</div>
        <div class="amt">${esc(b.availableBalanceFormatted)} <small>${esc(b.assetSymbol)}</small></div>
        <div class="ngn">${b.estimatedNgnKobo && b.estimatedNgnKobo !== '0' ? `≈ ${esc(b.estimatedNgnFormatted)}` : 'No balance yet'} · ${esc(b.withdrawnTotalFormatted)} withdrawn</div>
      </article>`,
    )
    .join('');
  setPayoutContext({ balances });

  renderTable(
    $('#payouts-body'),
    $('#payouts-empty'),
    withdrawals.map(
      (w) => `<tr>
        <td>${esc(w.destinationType === 'BANK' ? 'Bank account' : 'CKB wallet')}</td>
        <td class="mono">${esc(fromBaseUnits(w.amountAsset, balances.find((b) => b.assetSymbol === w.assetSymbol)?.decimals ?? 8))} ${esc(w.assetSymbol)}${w.netAmountNgnKobo ? ` → ${fmtNaira(koboToNaira(w.netAmountNgnKobo))}` : ''}</td>
        <td>${esc((w.executionMode || '—').toLowerCase().replace('_', ' '))}</td>
        <td>${badge(w.status)}</td>
        <td class="hide-sm">${fmtDate(w.createdAt)}</td>
      </tr>`,
    ),
    {
      icon: 'i-out',
      title: 'No payouts yet',
      body: 'Withdraw your balance to a CKB wallet, or to a Nigerian bank account (1.5% stamp duty).',
      action: { id: 'withdraw', label: 'Withdraw' },
    },
  );
}

function renderPaying() {
  const orders = state.payerOrders;
  const paid = orders.filter((o) => o.status === 'PAID');
  const paidNaira = paid.reduce((s, o) => s + koboToNaira(o.amountNgnKobo), 0);
  const payees = payeesFrom(orders);

  $('#count-payments').textContent = String(orders.length);
  setKpi(1, paidNaira, { money: true, label: 'Paid out', note: paidNaira ? 'Across all freelancers' : 'You have not paid anyone yet' });
  setKpi(2, paid.length, { label: 'Payments sent', note: 'Settled payments' });
  setKpi(3, payees.filter((p) => p.count).length, { label: 'Freelancers', note: payees.length ? 'Unique payees' : 'Invite your first freelancer' });
  $('#kpi1-link').setAttribute('href', '#payments');
  $('#kpi3-link').setAttribute('href', '#freelancers');
  $('#chart-title').textContent = 'Money sent';
  $('#chart-unit').textContent = 'paid out';
  $('#chart-empty-title').textContent = 'No payments sent yet';
  $('#chart-empty-sub').textContent = 'Pay a freelancer from their link and it shows up here.';
  $('#recent-title').textContent = 'Recent payments sent';
  $('#payments-sub').textContent = 'Every payment you have sent, who it went to, and its status.';
  renderChart(orders);

  const paymentsEmpty = {
    icon: 'i-pay',
    title: 'No payments sent yet',
    body: 'Open a freelancer’s payment link while signed in and pay over Fiber or Lightning. Each payment lands here.',
    action: { id: 'pay', label: 'Pay a freelancer' },
  };
  renderRecent(paymentsEmpty);
  renderTable($('#payments-body'), $('#payments-empty'), orders.map(orderRow), paymentsEmpty);

  renderTable(
    $('#freelancers-body'),
    $('#freelancers-empty'),
    payees.map(
      (p) => `<tr>
        <td><div class="payee"><span class="switcher-ico">${esc(initial(p.businessName))}</span><span>${esc(p.businessName)}<small>${esc(p.category)}</small></span></div></td>
        <td>${fmtNaira(p.total)}</td>
        <td>${p.count}</td>
        <td class="hide-sm">${p.last ? fmtDate(p.last) : '—'}</td>
        <td class="col-actions">${p.slug ? `<a class="btn btn-ghost btn-sm" href="/s/${esc(p.slug)}">Pay again</a>` : ''}</td>
      </tr>`,
    ),
    {
      icon: 'i-people',
      title: 'No freelancers yet',
      body: 'Freelancers you pay show up here. Send them the sign-up link so they can create a FiberPay payee profile and share a payment link with you.',
      action: { id: 'invite', label: 'Copy invite link' },
    },
  );

  $('#pay-recent').innerHTML = payees.length
    ? `<div class="ws-label">Pay again</div>${payees
        .filter((p) => p.slug)
        .slice(0, 5)
        .map((p) => `<a href="/s/${esc(p.slug)}"><span class="switcher-ico" style="width:26px;height:26px">${esc(initial(p.businessName))}</span>${esc(p.businessName)}${ICON.arrow}</a>`)
        .join('')}`
    : '';
}

function renderRecent(empty = state.recentEmpty) {
  state.recentEmpty = empty;
  const orders = state.mode === 'getpaid' ? state.orders : state.payerOrders;
  const q = $('#recent-search').value.trim().toLowerCase();
  const rows = orders.map(orderRow).filter((r) => !q || r.includes(q)).slice(0, 6);
  renderTable($('#recent-body'), $('#recent-empty'), rows, q ? { icon: 'i-search', title: 'No matches', body: `Nothing matches “${q}”.` } : empty);
}

/* ---- Network ------------------------------------------------------------ */
async function loadHealth() {
  const list = $('#net-list');
  let data;
  try {
    const res = await fetch('/api/health', { headers: { accept: 'application/json' } });
    data = await res.json();
  } catch {
    data = null;
  }
  const dot = $('#net-dot');
  if (!data?.checks) {
    dot.className = 'status-dot down';
    $('#net-label').textContent = 'API unreachable';
    list.innerHTML = '<div class="net-row"><span class="status-dot down"></span>FiberPay API<small>offline</small></div>';
    return;
  }
  const c = data.checks;
  const rows = [
    ['Database', c.postgres?.ok],
    ['CKB chain', c.ckb?.ok],
    ['Fiber hub', c.fiberHub?.ok],
    ['Lightning', c.lndHub?.enabled === false ? null : c.lndHub?.ok],
  ];
  list.innerHTML = rows
    .map(
      ([label, ok]) =>
        `<div class="net-row"><span class="status-dot ${ok ? 'ok' : ok === null ? '' : 'down'}"></span>${label}<small>${ok ? 'online' : ok === null ? 'not configured' : 'offline'}</small></div>`,
    )
    .join('');
  const live = c.fiberHub?.ok;
  dot.className = `status-dot ${data.ok || live ? 'ok' : 'down'}`;
  $('#net-label').textContent = data.ok ? 'All systems online' : live ? 'Partially degraded' : 'Fiber hub offline';
  $('#net-network').textContent = data.modes?.network || '—';
  $('#net-offramp').textContent = (data.modes?.offRampMode || '—').toLowerCase();
  $('#net-tip').textContent = c.ckb?.tipBlock ? ngn.format(Number(c.ckb.tipBlock)) : '—';

  const sandbox = data.modes?.network !== 'mainnet' || data.modes?.offRampMode === 'SIMULATED';
  $('#sandbox-banner').hidden = !sandbox;
  if (sandbox) {
    $('#sandbox-text').textContent = `${data.modes?.network === 'mainnet' ? 'Mainnet' : `CKB ${data.modes?.network || 'test'} sandbox`}. Bank payouts are ${String(data.modes?.offRampMode || 'simulated').toLowerCase()}, so no real naira moves.`;
  }
}

/* ---- Data --------------------------------------------------------------- */
async function loadAccount() {
  const me = await api('/api/auth/me');
  state.user = me.user;
  state.merchants = me.merchants || [];
  const stored = localStorage.getItem(MODE_KEY);
  state.merchant =
    state.merchants.find((m) => m.id === (state.merchant?.id || session.merchantId)) || state.merchants[0] || null;
  state.mode = state.merchant && stored !== 'paying' ? 'getpaid' : 'paying';
  if (state.merchant) session.merchantId = state.merchant.id;
  renderAccount();
}

async function loadWorkspace() {
  if (state.mode === 'getpaid' && state.merchant) {
    const id = encodeURIComponent(state.merchant.id);
    const [bal, ord, lnk, wd] = await Promise.allSettled([
      api(`/api/merchants/${id}/balance`),
      api(`/api/orders?merchantId=${id}&limit=100`),
      api(`/api/payment-links?merchantId=${id}`),
      api(`/api/withdrawals?merchantId=${id}`),
    ]);
    state.balances = bal.value?.balances || [];
    state.orders = ord.value?.orders || [];
    state.links = lnk.value?.paymentLinks || [];
    state.withdrawals = wd.value?.withdrawals || [];
    renderGetPaid();
  } else {
    const res = await api('/api/payer/orders?limit=200').catch(() => ({ orders: [] }));
    state.payerOrders = res.orders || [];
    renderPaying();
  }
}

async function refresh() {
  try {
    await Promise.all([loadAccount().then(loadWorkspace), loadHealth()]);
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) {
      session.clear();
      location.replace('/login');
      return;
    }
    toast(err.message || 'Could not load your dashboard', { tone: 'error' });
  }
}

/* ---- Link row actions --------------------------------------------------- */
async function onLinkTableClick(e) {
  const row = e.target.closest('tr[data-slug]');
  if (!row) return;
  const link = state.links.find((l) => l.slug === row.dataset.slug);
  if (!link) return;
  if (e.target.closest('[data-link-copy]')) {
    copyText(link.shareUrl || `${location.origin}/s/${link.slug}`, 'Link copied');
  } else if (e.target.closest('[data-link-edit]')) {
    openLinkEditor(link);
  } else if (e.target.closest('[data-link-toggle]')) {
    const sw = e.target.closest('[data-link-toggle]');
    const next = !link.active;
    sw.setAttribute('aria-checked', String(next));
    sw.disabled = true;
    try {
      await api(`/api/payment-links/${encodeURIComponent(link.slug)}`, { method: 'PATCH', body: { active: next } });
      link.active = next;
      toast(next ? 'Link is live again' : 'Link turned off: companies can no longer pay it');
      renderGetPaid();
    } catch (err) {
      sw.setAttribute('aria-checked', String(link.active));
      toast(err.message || 'Could not update the link', { tone: 'error' });
    } finally {
      sw.disabled = false;
    }
  }
}

/* ---- Pay a freelancer --------------------------------------------------- */
function slugFrom(raw) {
  const v = String(raw).trim();
  const m = v.match(/\/s\/([a-z0-9-]+)/i) || v.match(/^([a-z0-9][a-z0-9-]{2,})$/i);
  return m ? m[1].toLowerCase() : null;
}

/* ---- Boot --------------------------------------------------------------- */
function boot() {
  if (!session.token) {
    location.replace('/login');
    return;
  }
  initRipples();
  initLinkForm({
    onSaved: async (link) => {
      state.newLinkId = link?.id || null;
      await loadWorkspace();
      if (location.hash !== '#links') location.hash = 'links';
    },
  });
  initPayouts({
    onChanged: async (merchant, opts) => {
      if (opts?.created) {
        await loadAccount();
        await switchWorkspace('getpaid', merchant.id);
        location.hash = 'links';
        return;
      }
      if (merchant) {
        state.merchants = state.merchants.map((m) => (m.id === merchant.id ? merchant : m));
        state.merchant = merchant;
        renderAccount();
      }
      await loadWorkspace();
    },
  });
  loadBanks();

  showView(location.hash.slice(1));
  window.addEventListener('hashchange', () => showView(location.hash.slice(1)));
  window.addEventListener('resize', moveIndicator);
  document.fonts?.ready.then(moveIndicator);

  $('#collapse').addEventListener('click', () => {
    $('#shell').classList.toggle('is-compact');
    setTimeout(moveIndicator, 260);
  });
  $('#menu').addEventListener('click', () => $('#shell').classList.add('is-open'));

  // Workspace menu
  $('#account-switcher').addEventListener('click', (e) => {
    e.stopPropagation();
    toggleMenu();
  });
  $('#workspace-menu').addEventListener('click', (e) => {
    const item = e.target.closest('[data-ws]');
    if (item) switchWorkspace(item.dataset.ws, item.dataset.merchant);
    else if (e.target.closest('[data-action]')) toggleMenu(false);
  });
  $('#workspace-menu').addEventListener('keydown', (e) => {
    const items = $$('.ws-item', $('#workspace-menu'));
    const i = items.indexOf(document.activeElement);
    if (e.key === 'ArrowDown') items[(i + 1) % items.length].focus();
    else if (e.key === 'ArrowUp') items[(i - 1 + items.length) % items.length].focus();
    else if (e.key === 'Escape') {
      toggleMenu(false);
      $('#account-switcher').focus();
    } else return;
    e.preventDefault();
  });

  document.addEventListener('click', async (e) => {
    const shell = $('#shell');
    if (shell.classList.contains('is-open') && !e.target.closest('.sidebar, #menu')) shell.classList.remove('is-open');
    if (!$('#workspace-menu').hidden && !e.target.closest('.switcher-wrap')) toggleMenu(false);

    if (e.target.closest('[data-action="invite"]')) {
      copyText(`${location.origin}/signup`, 'Invite link copied — send it to your freelancer');
    } else if (e.target.closest('[data-action="pay"]')) {
      e.preventDefault();
      $('#pay-form').reset();
      markInvalid($('#pay-f-link'), $('#pay-f-link .field-error'), false);
      openSheet('pay-sheet', { focus: '#pay-link' });
    }
  });
  $('#pay-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const slug = slugFrom($('#pay-link').value);
    if (markInvalid($('#pay-f-link'), $('#pay-f-link .field-error'), !slug)) return;
    closeSheet({ restore: false });
    navigate(`/s/${slug}`);
  });

  $('#links-body').addEventListener('click', onLinkTableClick);

  $('#refresh').addEventListener('click', async (e) => {
    const svg = e.currentTarget.querySelector('svg');
    svg.animate([{ transform: 'rotate(0)' }, { transform: 'rotate(360deg)' }], { duration: 700, easing: 'cubic-bezier(.2,.8,.2,1)' });
    await refresh();
    toast('Dashboard up to date');
  });
  $('#net-refresh').addEventListener('click', loadHealth);
  $('#recent-search').addEventListener('input', () => state.user && renderRecent());

  $('#logout').addEventListener('click', async () => {
    try {
      await signOut();
    } catch {
      /* session already cleared */
    }
    localStorage.removeItem(MODE_KEY);
    navigate('/');
  });

  $$('[data-dots]').forEach((el) => sparkFor(el, 0));
  refresh();
}

boot();
