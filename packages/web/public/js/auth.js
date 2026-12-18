// Shared UI for the sign-up and login pages: wallet picker + signing progress.

import { listWallets, startWalletDiscovery, signInWithWallet } from './wallet.js';
import { navigate, toast } from './motion.js';

const WALLET_ICON = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M19 7V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/><path d="M21 12h-5a2 2 0 0 0 0 4h5v-4Z"/></svg>`;
const CHEV = `<svg class="chev" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m6 4 4 4-4 4"/></svg>`;

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

export function mountWalletPicker(container, onPick) {
  const render = (wallets) => {
    if (!wallets.length) {
      container.innerHTML = `
        <div class="empty-wallets">
          <h3>No wallet detected</h3>
          <p>Install MetaMask or a CKB wallet like JoyID, or open this page inside your mobile wallet's browser.</p>
          <a class="btn btn-sm" href="https://metamask.io/download/" target="_blank" rel="noopener">Get MetaMask</a>
        </div>`;
      return;
    }
    container.innerHTML = wallets
      .map(
        (w, i) => `
        <button type="button" class="wallet" data-key="${esc(w.key)}" style="--i:${i}">
          <span class="wallet-ico">${w.icon ? `<img src="${esc(w.icon)}" alt="">` : WALLET_ICON}</span>
          <span class="wallet-name">${esc(w.name)}<small>${w.kind === 'evm' ? 'Signs with personal_sign · OmniLock' : 'Signs with CKB secp256k1'}</small></span>
          <span class="tag">${w.kind === 'evm' ? 'EVM' : 'CKB'}</span>
          ${CHEV}
        </button>`,
      )
      .join('');
    container.querySelectorAll('.wallet').forEach((btn) => {
      btn.addEventListener('click', () => {
        const wallet = listWallets().find((w) => w.key === btn.dataset.key);
        if (wallet) onPick(wallet);
      });
    });
  };
  render(listWallets());
  startWalletDiscovery(render);
}

const STEP_ORDER = ['connect', 'challenge', 'sign', 'verify'];

/** Drives the .progress-list checklist while the wallet sign-in runs. */
export async function runSignIn(wallet, { progressEl, feedbackEl, profile, role = 'BOTH' }) {
  const items = [...progressEl.querySelectorAll('.progress-item')];
  const setStep = (step) => {
    const idx = STEP_ORDER.indexOf(step);
    items.forEach((el, i) => {
      el.classList.remove('is-error');
      el.classList.toggle('is-done', i < idx);
      el.classList.toggle('is-active', i === idx);
    });
  };
  feedbackEl.textContent = '';
  items.forEach((el) => el.classList.remove('is-done', 'is-active', 'is-error'));
  try {
    const result = await signInWithWallet(wallet, { onStep: setStep, profile, role });
    items.forEach((el) => {
      el.classList.remove('is-active');
      el.classList.add('is-done');
    });
    return result;
  } catch (err) {
    const active = items.find((el) => el.classList.contains('is-active'));
    active?.classList.replace('is-active', 'is-error');
    const msg = err?.code === 4001 ? 'You rejected the request in your wallet.' : err?.message || 'Sign-in failed';
    feedbackEl.textContent = msg;
    toast(msg, { tone: 'error' });
    throw err;
  }
}

export function goToDashboard(delay = 1600) {
  setTimeout(() => navigate('/dashboard'), delay);
}
