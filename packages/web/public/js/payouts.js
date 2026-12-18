// Payouts: the withdraw drawer, the payout-details form in Settings,
// and the "start getting paid" drawer that adds a payee profile to a wallet.

import { api, fmtBpsPct, getRates, WORK_CATEGORIES } from './api.js';
import { toast } from './motion.js';
import { closeSheet, initSegmented, markInvalid, openSheet, placeAllThumbs, segValue, setSeg } from './sheet.js';
import { shortAddr } from './wallet.js';

const $ = (sel, root = document) => root.querySelector(sel);
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

let ctx = { merchant: null, user: null, balances: [], banks: [], rates: null, onChanged: () => {} };

export function setPayoutContext(next) {
  ctx = { ...ctx, ...next };
}

/* ---- Units -------------------------------------------------------------- */
export function toBaseUnits(raw, decimals) {
  const clean = String(raw).trim().replace(/,/g, '');
  if (!/^\d*\.?\d*$/.test(clean) || clean === '' || clean === '.') return null;
  const [whole = '0', frac = ''] = clean.split('.');
  if (frac.length > decimals) return null;
  return BigInt(whole || '0') * 10n ** BigInt(decimals) + BigInt((frac + '0'.repeat(decimals)).slice(0, decimals) || '0');
}
export function fromBaseUnits(base, decimals) {
  const v = BigInt(base);
  const d = 10n ** BigInt(decimals);
  const frac = (v % d).toString().padStart(decimals, '0').replace(/0+$/, '');
  return `${v / d}${frac ? `.${frac}` : ''}`;
}
const bankName = (code) => ctx.banks.find((b) => b.code === code)?.name || code;

export async function loadBanks() {
  if (ctx.banks.length) return ctx.banks;
  try {
    const { banks } = await api('/api/banks', { auth: false });
    ctx.banks = banks || [];
  } catch {
    ctx.banks = [];
  }
  return ctx.banks;
}

/* ======================================================================== */
/* Withdraw drawer                                                          */
/* ======================================================================== */
const WD = 'withdraw-sheet';
let quoteTimer = 0;
let quoteSeq = 0;

function wdRoot() {
  return document.getElementById(WD);
}
function wdAsset() {
  return ctx.balances.find((b) => b.assetSymbol === $('#wd-asset').value);
}

export function openWithdraw() {
  if (!ctx.merchant) return;
  const root = wdRoot();
  $('#withdraw-form').reset();
  $('#wd-fields').hidden = false;
  $('#wd-done').hidden = true;
  $('#wd-foot').hidden = false;
  $('#wd-foot-done').hidden = true;
  $('#wd-alert').hidden = true;
  $('#wd-quote').hidden = true;
  markInvalid($('#wd-f-amount'), $('#wd-amount-error'), false);

  const funded = ctx.balances.filter((b) => BigInt(b.availableBalance) > 0n);
  const options = funded.length ? funded : ctx.balances;
  $('#wd-asset').innerHTML = options
    .map((b) => `<option value="${esc(b.assetSymbol)}">${esc(b.assetSymbol)} · ${esc(b.availableBalanceFormatted)} available</option>`)
    .join('');
  setSeg(root, 'dest', ctx.merchant.bankCode ? 'BANK' : 'WALLET');
  syncAsset();
  openSheet(WD, { focus: '#wd-amount' });
  placeAllThumbs(root);
  if (!funded.length) {
    showAlert('Nothing to withdraw yet. Your balance fills up as companies pay your links.');
  }
}

function showAlert(msg) {
  const el = $('#wd-alert');
  el.textContent = msg;
  el.hidden = !msg;
}

function syncAsset() {
  const b = wdAsset();
  $('#wd-unit').textContent = b?.assetSymbol || '';
  $('#wd-available').textContent = b
    ? `Available: ${b.availableBalanceFormatted} ${b.assetSymbol}${b.estimatedNgnFormatted ? ` (≈ ${b.estimatedNgnFormatted})` : ''}`
    : 'Available: —';
  renderDest();
  scheduleQuote();
}

function renderDest() {
  const dest = segValue(wdRoot(), 'dest');
  const box = $('#wd-dest');
  const m = ctx.merchant || {};
  if (dest === 'BANK') {
    const stampLabel = fmtBpsPct(ctx.rates?.nrs?.stampDutyBps ?? 150, '1.5');
    box.innerHTML = m.bankCode && m.bankAccountNumber
      ? `<strong>${esc(bankName(m.bankCode))}</strong>${esc(m.bankAccountName || m.businessName)} · <span class="mono">••••${esc(m.bankAccountNumber.slice(-4))}</span>
         <div><button type="button" class="link-btn" data-goto-settings>Change bank details</button></div>`
      : `<strong>No bank account yet</strong>Add your bank in Settings to withdraw in naira. ${esc(stampLabel)} stamp duty applies.
         <div><button type="button" class="link-btn" data-goto-settings>Add bank details</button></div>`;
  } else {
    const addr = m.walletAddress || ctx.user?.walletAddress;
    box.innerHTML = `<strong>CKB wallet</strong><span class="mono">${esc(addr || 'No wallet address')}</span>
      <div><button type="button" class="link-btn" data-goto-settings>Use a different wallet</button></div>`;
  }
}

function scheduleQuote() {
  clearTimeout(quoteTimer);
  quoteTimer = setTimeout(fetchQuote, 350);
}

async function fetchQuote() {
  const b = wdAsset();
  const q = $('#wd-quote');
  const base = b ? toBaseUnits($('#wd-amount').value, b.decimals) : null;
  if (!b || !base || base <= 0n) {
    q.hidden = true;
    return;
  }
  const seq = ++quoteSeq;
  q.hidden = false;
  q.classList.add('is-loading');
  try {
    const dest = segValue(wdRoot(), 'dest');
    const quote = await api('/api/withdrawals/quote', {
      method: 'POST',
      body: { merchantId: ctx.merchant.id, destinationType: dest, assetSymbol: b.assetSymbol, amountAsset: base.toString() },
    });
    if (seq !== quoteSeq) return;
    const stampLabel = fmtBpsPct(ctx.rates?.nrs?.stampDutyBps ?? 150, '1.5');
    q.innerHTML =
      dest === 'BANK'
        ? `<div><span>Converted</span><span>${esc(quote.formatted.grossNgn)}</span></div>
           <div><span>Stamp duty (${esc(stampLabel)})</span><span>− ${esc(quote.formatted.stampDutyNgn)}</span></div>
           <div><span>VAT</span><span>${esc(quote.formatted.vatNgn)}</span></div>
           <div class="total"><span>You receive</span><span>${esc(quote.formatted.netNgn)}</span></div>
           <span class="note">${esc(quote.providerName)} · ${esc(String(quote.executionMode).toLowerCase().replace('_', ' '))}${quote.executionMode !== 'LIVE' ? ': no real naira is sent' : ''}</span>`
        : `<div class="total"><span>You receive</span><span>${esc(quote.amountAssetFormatted)} ${esc(quote.assetSymbol)}</span></div>
           <span class="note">CKB ${esc(quote.network)} · ${quote.executionMode === 'LIVE' ? 'sent on-chain' : 'dry run: no CKB is sent until a payout key is configured'}</span>`;
  } catch (err) {
    if (seq !== quoteSeq) return;
    q.innerHTML = `<span class="note">${esc(err.message)}</span>`;
  } finally {
    if (seq === quoteSeq) q.classList.remove('is-loading');
  }
}

async function submitWithdraw(e) {
  e.preventDefault();
  const b = wdAsset();
  const base = b ? toBaseUnits($('#wd-amount').value, b.decimals) : null;
  const tooMuch = base && b && base > BigInt(b.availableBalance);
  if (markInvalid($('#wd-f-amount'), $('#wd-amount-error'), !base || base <= 0n || tooMuch)) {
    $('#wd-amount').focus();
    return;
  }
  const dest = segValue(wdRoot(), 'dest');
  if (dest === 'BANK' && !(ctx.merchant.bankCode && ctx.merchant.bankAccountNumber)) {
    showAlert('Add your bank details in Settings first.');
    return;
  }
  const btn = $('#wd-submit');
  btn.disabled = true;
  btn.classList.add('is-loading');
  showAlert('');
  try {
    const { withdrawal } = await api('/api/withdrawals', {
      method: 'POST',
      body: { merchantId: ctx.merchant.id, destinationType: dest, assetSymbol: b.assetSymbol, amountAsset: base.toString() },
    });
    $('#wd-fields').hidden = true;
    $('#wd-foot').hidden = true;
    $('#wd-done').hidden = false;
    $('#wd-foot-done').hidden = false;
    $('#wd-done-title').textContent = `${fromBaseUnits(base, b.decimals)} ${b.assetSymbol} on its way`;
    $('#wd-done-sub').textContent = `Status: ${String(withdrawal.status).toLowerCase()} · ${String(withdrawal.executionMode || '').toLowerCase().replace('_', ' ')}. Track it under Payouts.`;
    ctx.onChanged();
  } catch (err) {
    showAlert(err.message || 'Withdrawal failed. Try again.');
  } finally {
    btn.disabled = false;
    btn.classList.remove('is-loading');
  }
}

/* ======================================================================== */
/* Payout details form (Settings)                                           */
/* ======================================================================== */
export async function fillProfileForm() {
  const m = ctx.merchant;
  if (!m) return;
  await loadBanks();
  const bank = $('#pf-bank');
  bank.innerHTML =
    '<option value="">Choose a bank</option>' +
    ctx.banks.map((b) => `<option value="${esc(b.code)}">${esc(b.name)}</option>`).join('');
  const cats = new Set([...WORK_CATEGORIES, m.category]);
  $('#pf-category').innerHTML = [...cats].map((c) => `<option>${esc(c)}</option>`).join('');
  $('#pf-business').value = m.businessName || '';
  $('#pf-category').value = m.category;
  bank.value = m.bankCode || '';
  $('#pf-account').value = m.bankAccountNumber || '';
  $('#pf-account-name').value = m.bankAccountName || '';
  $('#pf-wallet').value = m.walletAddress || '';
  $('#pf-wallet').placeholder = ctx.user?.walletAddress ? shortAddr(ctx.user.walletAddress, 10, 6) : 'ckt1… or ckb1…';
}

async function submitProfile(e) {
  e.preventDefault();
  const name = $('#pf-business').value.trim();
  const account = $('#pf-account').value.trim();
  const badName = markInvalid($('#pf-name'), $('#pf-name .field-error'), !name);
  const badAcct = markInvalid($('#pf-acct'), $('#pf-acct .field-error'), account !== '' && !/^\d{10}$/.test(account));
  if (badName || badAcct) return;
  const btn = $('#pf-submit');
  btn.disabled = true;
  btn.classList.add('is-loading');
  $('#pf-saved').hidden = true;
  try {
    const { merchant } = await api(`/api/merchants/${encodeURIComponent(ctx.merchant.id)}/payout-profile`, {
      method: 'PATCH',
      body: {
        businessName: name,
        category: $('#pf-category').value,
        bankCode: $('#pf-bank').value || null,
        bankAccountNumber: account || null,
        bankAccountName: $('#pf-account-name').value.trim() || null,
        walletAddress: $('#pf-wallet').value.trim() || null,
      },
    });
    ctx.merchant = merchant;
    const saved = $('#pf-saved');
    saved.hidden = false;
    saved.style.animation = 'none';
    void saved.offsetWidth;
    saved.style.animation = '';
    ctx.onChanged(merchant);
  } catch (err) {
    toast(err.message || 'Could not save payout details', { tone: 'error' });
  } finally {
    btn.disabled = false;
    btn.classList.remove('is-loading');
  }
}

/* ======================================================================== */
/* Start getting paid (new payee profile)                                   */
/* ======================================================================== */
let newCategory = WORK_CATEGORIES[0];

export function openNewProfile() {
  $('#newprofile-form').reset();
  $('#ps-alert').hidden = true;
  markInvalid($('#ps-f-name'), $('#ps-f-name .field-error'), false);
  newCategory = WORK_CATEGORIES[0];
  $('#ps-chips').innerHTML = WORK_CATEGORIES.map(
    (c, i) => `<button type="button" class="chip" aria-pressed="${i === 0}" data-v="${esc(c)}">${esc(c)}</button>`,
  ).join('');
  openSheet('profile-sheet', { focus: '#ps-name' });
}

async function submitNewProfile(e) {
  e.preventDefault();
  const name = $('#ps-name').value.trim();
  if (markInvalid($('#ps-f-name'), $('#ps-f-name .field-error'), !name)) return $('#ps-name').focus();
  const btn = $('#ps-submit');
  btn.disabled = true;
  btn.classList.add('is-loading');
  try {
    const { merchant } = await api('/api/merchants', { method: 'POST', body: { businessName: name, category: newCategory } });
    closeSheet();
    toast(`${merchant.businessName} is ready to get paid`);
    ctx.onChanged(merchant, { created: true });
  } catch (err) {
    const alert = $('#ps-alert');
    alert.textContent = err.message || 'Could not create the profile.';
    alert.hidden = false;
  } finally {
    btn.disabled = false;
    btn.classList.remove('is-loading');
  }
}

/* ---- Wiring ------------------------------------------------------------- */
export function initPayouts(options) {
  ctx = { ...ctx, ...options };
  getRates().then((r) => {
    if (r) ctx.rates = r;
  });
  const root = wdRoot();
  initSegmented(root);
  $('[data-segmented="dest"]', root).addEventListener('change', () => {
    renderDest();
    scheduleQuote();
  });
  $('#wd-asset').addEventListener('change', syncAsset);
  $('#wd-amount').addEventListener('input', () => {
    markInvalid($('#wd-f-amount'), $('#wd-amount-error'), false);
    scheduleQuote();
  });
  $('#wd-max').addEventListener('click', () => {
    const b = wdAsset();
    if (!b) return;
    $('#wd-amount').value = fromBaseUnits(b.availableBalance, b.decimals);
    scheduleQuote();
  });
  $('#withdraw-form').addEventListener('submit', submitWithdraw);

  $('#profile-form').addEventListener('submit', submitProfile);
  $('#pf-account').addEventListener('input', (e) => {
    e.target.value = e.target.value.replace(/\D/g, '').slice(0, 10);
    markInvalid($('#pf-acct'), $('#pf-acct .field-error'), false);
  });

  $('#newprofile-form').addEventListener('submit', submitNewProfile);
  $('#ps-chips').addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    newCategory = chip.dataset.v;
    $('#ps-chips').querySelectorAll('.chip').forEach((c) => c.setAttribute('aria-pressed', String(c === chip)));
  });
  $('#ps-name').addEventListener('input', () => markInvalid($('#ps-f-name'), $('#ps-f-name .field-error'), false));

  document.addEventListener('click', (e) => {
    if (e.target.closest('[data-action="withdraw"]')) openWithdraw();
    else if (e.target.closest('[data-action="start-getting-paid"]')) openNewProfile();
    else if (e.target.closest('[data-goto-settings]')) {
      closeSheet({ restore: false });
      location.hash = 'settings';
      setTimeout(() => $('#pf-bank')?.focus(), 300);
    }
  });
}
