// Payment-link drawer: create (POST /api/payment-links) or edit (PATCH /api/payment-links/:slug).
// After a create it shows the share URL and QR.

import { api } from './api.js';
import { toast } from './motion.js';
import { closeSheet, initSegmented, markInvalid, openSheet, placeAllThumbs, segValue, setSeg } from './sheet.js';

const $ = (sel, root = document) => root.querySelector(sel);
const SHEET = 'link-sheet';

let ctx = { merchantId: '', onSaved: () => {} };
let editing = null; // the link being edited, or null when creating
let assetsLoaded = false;

/* ---- Amount formatting -------------------------------------------------- */
const fmt = new Intl.NumberFormat('en-NG', { maximumFractionDigits: 2 });
export function parseAmount(raw) {
  const clean = String(raw).replace(/[^\d.]/g, '');
  const [whole, ...rest] = clean.split('.');
  const normal = rest.length ? `${whole}.${rest.join('').slice(0, 2)}` : whole;
  return { normal, value: Number(normal || 0) };
}
export function formatAmountInput(input) {
  const { normal } = parseAmount(input.value);
  const [whole, dec] = normal.split('.');
  input.value = whole ? `${fmt.format(Number(whole))}${dec !== undefined ? `.${dec}` : ''}` : normal;
  return Number(normal || 0);
}

/* ---- Open --------------------------------------------------------------- */
function sheet() {
  return document.getElementById(SHEET);
}

export function openLinkCreator() {
  if (!ctx.merchantId) {
    toast('Switch to Getting paid to create payment links.', { tone: 'error' });
    return;
  }
  editing = null;
  resetForm();
  openSheet(SHEET, { focus: '#link-title' });
  placeAllThumbs(sheet());
  loadAssets();
}

export function openLinkEditor(link) {
  editing = link;
  resetForm();
  $('#sheet-title').textContent = 'Edit payment link';
  $('#sheet-sub').textContent = 'Changes apply to the link you already shared.';
  $('#link-submit span').textContent = 'Save changes';
  $('#link-title').value = link.title;
  $('#link-desc').value = link.description || '';
  $('#title-count').textContent = `${link.title.length}/120`;
  $('#desc-count').textContent = `${(link.description || '').length}/280`;
  if (link.amountNgnKobo) {
    setSeg(sheet(), 'amountMode', 'fixed');
    $('#link-amount').value = fmt.format(Number(BigInt(link.amountNgnKobo)) / 100);
  } else {
    setSeg(sheet(), 'amountMode', 'open');
  }
  setSeg(sheet(), 'rail', link.defaultRail || 'FIBER');
  openSheet(SHEET, { focus: '#link-title' });
  placeAllThumbs(sheet());
  loadAssets().then(() => ($('#link-asset').value = link.assetSymbol));
}

function resetForm() {
  $('#link-form').reset();
  $('#link-fields').hidden = false;
  $('#link-done').hidden = true;
  $('#foot-form').hidden = false;
  $('#foot-done').hidden = true;
  $('#link-alert').hidden = true;
  $('#sheet-title').textContent = 'New payment link';
  $('#sheet-sub').textContent = 'A link and QR code a company can pay you from.';
  $('#link-submit span').textContent = 'Create link';
  markInvalid($('#f-title'), $('#title-error'), false);
  markInvalid($('#f-amount'), $('#amount-error'), false);
  $('#title-count').textContent = '0/120';
  $('#desc-count').textContent = '0/280';
  setSeg(sheet(), 'amountMode', 'fixed');
  setSeg(sheet(), 'rail', 'FIBER');
  const submit = $('#link-submit');
  submit.disabled = false;
  submit.classList.remove('is-loading');
}

async function loadAssets() {
  if (assetsLoaded) return;
  try {
    const { assets } = await api('/api/assets', { auth: false });
    const enabled = (assets || []).filter((a) => a.enabled);
    if (!enabled.length) return;
    const select = $('#link-asset');
    select.innerHTML = enabled
      .map((a) => `<option value="${a.symbol}">${a.symbol} · ${a.name.replace(/[<>&"]/g, '')}</option>`)
      .join('');
    select.value = enabled.some((a) => a.symbol === 'RUSD') ? 'RUSD' : enabled[0].symbol;
    assetsLoaded = true;
  } catch {
    /* keep the RUSD default */
  }
}

/* ---- Submit ------------------------------------------------------------- */
async function submit(e) {
  e.preventDefault();
  const title = $('#link-title').value.trim();
  const description = $('#link-desc').value.trim();
  const fixed = segValue(sheet(), 'amountMode') === 'fixed';
  const { normal, value } = parseAmount($('#link-amount').value);

  const badTitle = markInvalid($('#f-title'), $('#title-error'), !title);
  const badAmount = markInvalid($('#f-amount'), $('#amount-error'), fixed && !(value > 0));
  if (badTitle) return $('#link-title').focus();
  if (badAmount) return $('#link-amount').focus();

  const btn = $('#link-submit');
  btn.disabled = true;
  btn.classList.add('is-loading');
  $('#link-alert').hidden = true;
  const fields = {
    title,
    description: description || null,
    amountNgn: fixed ? normal : null,
    assetSymbol: $('#link-asset').value,
    defaultRail: segValue(sheet(), 'rail'),
  };
  try {
    if (editing) {
      const res = await api(`/api/payment-links/${encodeURIComponent(editing.slug)}`, { method: 'PATCH', body: fields });
      closeSheet();
      toast('Payment link updated');
      ctx.onSaved(res.paymentLink || editing);
    } else {
      const result = await api('/api/payment-links', { method: 'POST', body: { merchantId: ctx.merchantId, ...fields } });
      showDone(result, fixed ? value : null);
      ctx.onSaved(result.paymentLink);
    }
  } catch (err) {
    const alert = $('#link-alert');
    alert.textContent = err.message || 'Could not save the link. Try again.';
    alert.hidden = false;
  } finally {
    btn.disabled = false;
    btn.classList.remove('is-loading');
  }
}

function showDone(result, amount) {
  $('#link-fields').hidden = true;
  $('#foot-form').hidden = true;
  $('#link-done').hidden = false;
  $('#foot-done').hidden = false;
  $('#sheet-title').textContent = 'Link created';
  $('#done-title').textContent = result.paymentLink.title;
  $('#done-sub').textContent = amount
    ? `₦${fmt.format(amount)} · ${result.paymentLink.defaultRail === 'LIGHTNING' ? 'Lightning' : 'Fiber'}. Send it to the company you're working with.`
    : 'The company enters the amount when they pay.';
  $('#done-qr').src = result.qrDataUrl;
  $('#done-url').textContent = result.shareUrl;
  $('#done-open').href = result.sharePath;
  $('#done-print').href = result.printQrPath;
  const done = $('#link-done');
  done.style.animation = 'none';
  void done.offsetWidth;
  done.style.animation = '';
}

/* ---- Wiring ------------------------------------------------------------- */
export function initLinkForm(options) {
  ctx = { ...ctx, ...options };
  const root = sheet();
  initSegmented(root);

  $('[data-segmented="amountMode"]', root).addEventListener('change', (e) => {
    const fixed = e.detail === 'fixed';
    $('#amount-wrap').classList.toggle('is-closed', !fixed);
    $('#link-amount').tabIndex = fixed ? 0 : -1;
    if (!fixed) markInvalid($('#f-amount'), $('#amount-error'), false);
  });
  $('[data-segmented="rail"]', root).addEventListener('change', (e) => {
    $('#rail-hint').textContent =
      e.detail === 'LIGHTNING'
        ? 'Bitcoin Lightning: the company pays a BTC invoice, swapped at a 0.4% fee.'
        : 'Nervos Fiber: 0% fee, settles in seconds.';
  });

  const amount = $('#link-amount');
  amount.addEventListener('input', () => {
    if (formatAmountInput(amount) > 0) markInvalid($('#f-amount'), $('#amount-error'), false);
  });
  $('#link-title').addEventListener('input', (e) => {
    $('#title-count').textContent = `${e.target.value.length}/120`;
    if (e.target.value.trim()) markInvalid($('#f-title'), $('#title-error'), false);
  });
  $('#link-desc').addEventListener('input', (e) => ($('#desc-count').textContent = `${e.target.value.length}/280`));

  $('#link-form').addEventListener('submit', submit);
  $('#link-another').addEventListener('click', () => {
    openLinkCreator();
  });
  $('#done-copy').addEventListener('click', () => copyText($('#done-url').textContent, 'Link copied'));

  document.addEventListener('click', (e) => {
    if (e.target.closest('[data-action="new-link"]')) {
      e.preventDefault();
      openLinkCreator();
    }
  });
  window.addEventListener('resize', () => placeAllThumbs(root));
}

export function setLinkFormContext(options) {
  ctx = { ...ctx, ...options };
}

export async function copyText(text, message = 'Copied') {
  try {
    await navigator.clipboard.writeText(text);
    toast(message);
  } catch {
    toast(`Copy this: ${text}`);
  }
}
