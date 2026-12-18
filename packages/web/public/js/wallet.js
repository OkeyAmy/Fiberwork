// Wallet discovery + signed sign-in against FiberPay's challenge flow:
//   POST /api/auth/challenge  ->  wallet signs message  ->  POST /api/auth/wallet-login

import { api, session } from './api.js';

const evmProviders = new Map();

export function startWalletDiscovery(onChange) {
  window.addEventListener('eip6963:announceProvider', (event) => {
    const { info, provider } = event.detail || {};
    if (!info || !provider) return;
    const key = info.uuid || info.rdns || info.name;
    if (!evmProviders.has(key)) {
      evmProviders.set(key, { key, kind: 'evm', name: info.name, icon: info.icon || '', provider });
      onChange?.(listWallets());
    }
  });
  try {
    window.dispatchEvent(new Event('eip6963:requestProvider'));
  } catch {
    /* noop */
  }
  // Some wallets inject late
  setTimeout(() => onChange?.(listWallets()), 400);
}

export function listWallets() {
  const list = [...evmProviders.values()];
  if (list.length === 0 && window.ethereum) {
    const raw = Array.isArray(window.ethereum.providers) ? window.ethereum.providers : [window.ethereum];
    raw.forEach((p, i) => {
      if (!p || typeof p.request !== 'function') return;
      let name = 'Browser Wallet';
      if (p.isMetaMask) name = 'MetaMask';
      else if (p.isRabby) name = 'Rabby';
      else if (p.isCoinbaseWallet) name = 'Coinbase Wallet';
      else if (p.isOkxWallet || p.isOKExWallet) name = 'OKX Wallet';
      else if (p.isBraveWallet) name = 'Brave Wallet';
      list.push({ key: `injected-${i}`, kind: 'evm', name, icon: '', provider: p });
    });
  }
  const ckb = [
    [window.joyid?.ckb, 'joyid', 'JoyID'],
    [window.okxwallet?.ckb, 'okx-ckb', 'OKX (CKB)'],
    [window.utxoglobal?.ckb, 'utxo-global', 'UTXO Global'],
    [window.rei?.ckb, 'rei', 'Rei Wallet'],
  ];
  for (const [adapter, key, name] of ckb) {
    if (adapter) list.push({ key, kind: 'ckb', name, icon: '', adapter });
  }
  return list;
}

function utf8ToHex(str) {
  const bytes = new TextEncoder().encode(str);
  return '0x' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Runs the full sign-in. `onStep(step)` receives: 'connect' | 'challenge' | 'sign' | 'verify'.
 * `profile` ({ shopName, category }) creates the shop + Store QR on first sign-in.
 * `role` is 'CUSTOMER' | 'MERCHANT' | 'BOTH'.
 */
export async function signInWithWallet(wallet, { onStep, profile, role = 'BOTH' } = {}) {
  let credentials;
  onStep?.('connect');

  if (wallet.kind === 'evm') {
    const accounts = await wallet.provider.request({ method: 'eth_requestAccounts' });
    const evmAddress = Array.isArray(accounts) ? accounts[0] : null;
    if (!evmAddress) throw new Error(`${wallet.name} returned no account`);

    onStep?.('challenge');
    const challenge = await api('/api/auth/challenge', { method: 'POST', body: { evmAddress }, auth: false });

    onStep?.('sign');
    const signature = await wallet.provider.request({
      method: 'personal_sign',
      params: [utf8ToHex(challenge.message), evmAddress],
    });
    if (!signature) throw new Error('Signature was cancelled');
    credentials = { evmAddress, walletProvider: wallet.name, nonce: challenge.nonce, signature };
  } else {
    const a = wallet.adapter;
    let address = null;
    let pubkey = null;
    if (typeof a.connect === 'function') {
      const r = await a.connect();
      address = r?.address || r?.[0]?.address || r?.[0] || null;
      pubkey = r?.publicKey || r?.pubkey || r?.[0]?.publicKey || null;
    } else if (typeof a.request === 'function') {
      const r = await a.request({ method: 'ckb_requestAccounts' });
      address = Array.isArray(r) ? r[0]?.address || r[0] : r?.address || null;
      pubkey = Array.isArray(r) ? r[0]?.publicKey || null : r?.publicKey || null;
    }
    if (!pubkey && typeof a.getPublicKey === 'function') pubkey = await a.getPublicKey();
    if (!pubkey) throw new Error(`${wallet.name} did not expose a public key for verification`);

    onStep?.('challenge');
    const challenge = await api('/api/auth/challenge', {
      method: 'POST',
      body: { walletPubkey: pubkey, walletAddress: address },
      auth: false,
    });

    onStep?.('sign');
    let signed;
    if (typeof a.signMessage === 'function') signed = await a.signMessage(challenge.message);
    else signed = await a.request({ method: 'ckb_signMessage', params: [challenge.message] });
    const signature = typeof signed === 'string' ? signed : signed?.signature;
    if (!signature) throw new Error('Signature was cancelled');
    credentials = { walletPubkey: pubkey, walletAddress: address, walletProvider: wallet.name, nonce: challenge.nonce, signature };
  }

  onStep?.('verify');
  const result = await api('/api/auth/wallet-login', {
    method: 'POST',
    auth: false,
    body: {
      ...credentials,
      role: role || 'BOTH',
      shopName: profile?.shopName || null,
      category: profile?.shopName ? profile.category : null,
    },
  });

  session.token = result.token;
  const merchant = result.merchant || result.merchants?.[0];
  session.merchantId = merchant?.id || '';
  return result;
}

export async function signOut() {
  try {
    await api('/api/auth/logout', { method: 'POST' });
  } finally {
    session.clear();
  }
}

export function shortAddr(addr, head = 6, tail = 4) {
  if (!addr) return '';
  return addr.length <= head + tail + 1 ? addr : `${addr.slice(0, head)}…${addr.slice(-tail)}`;
}
