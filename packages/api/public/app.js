function loadGuestWallet() {
  try {
    const raw = localStorage.getItem('fiberpay.guestWallet');
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function saveGuestWallet(wallet) {
  state.auth.guestWallet = wallet || null;
  if (wallet) {
    localStorage.setItem('fiberpay.guestWallet', JSON.stringify(wallet));
  } else {
    localStorage.removeItem('fiberpay.guestWallet');
  }
}

const state = {
  screen: 'onboarding',
  viewRole: localStorage.getItem('fiberpay.viewRole') || 'MERCHANT',
  auth: {
    token: localStorage.getItem('fiberpay.authToken') || '',
    user: null,
    ownedMerchants: [],
    guestWallet: loadGuestWallet(),
    recentCustomerOrders: [],
    lastIssuedStoreKey: '',
  },
  walletDiscovery: {
    evmProviders: [],
    initialized: false,
  },
  merchants: [],
  activeMerchantId: localStorage.getItem('fiberpay.activeMerchantId') || '',
  assets: [],
  banks: [],
  health: null,
  networkStatus: null,
  paymentLinks: [],
  linksUi: {
    amountMode: 'OPEN',
  },
  pos: {
    channel: 'QR',
    amountStr: '1600',
    assetSymbol: 'RUSD',
    rail: 'FIBER',
    activeOrder: null,
    activeOrderMeta: null,
  },
  hostedLink: {
    slug: '',
    data: null,
    rail: 'FIBER',
  },
  checkout: {
    orderId: '',
    data: null,
    walletStatus: null,
  },
  withdrawal: {
    destinationType: 'BANK',
    balances: [],
  },
  sseSource: null,
  sseOrderId: null,
  countdownTimer: null,
  wasm: {
    instance: null,
    bootPromise: null,
    nodeInfo: null,
  },
};

function escapeHtml(raw) {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatNgnDisplay(amountStr) {
  if (!amountStr) return '₦0.00';
  const clean = String(amountStr).trim();
  const [wholeRaw, fracRaw = ''] = clean.split('.');
  const wholeNum = BigInt(wholeRaw || '0').toLocaleString('en-US');
  if (clean.includes('.')) {
    return `₦${wholeNum}.${fracRaw.padEnd(2, '0').slice(0, 2)}`;
  }
  return `₦${wholeNum}.00`;
}

function formatKobo(koboStr) {
  const kobo = BigInt(koboStr || '0');
  const sign = kobo < 0n ? '-' : '';
  const abs = kobo < 0n ? -kobo : kobo;
  const whole = (abs / 100n).toLocaleString('en-US');
  const rem = (abs % 100n).toString(10).padStart(2, '0');
  return `${sign}₦${whole}.${rem}`;
}

function formatAssetBaseUnits(rawStr, decimals = 8) {
  const n = BigInt(rawStr || '0');
  const scale = 10n ** BigInt(decimals);
  const whole = n / scale;
  const frac = n % scale;
  if (decimals === 0 || frac === 0n) {
    return whole.toString(10);
  }
  const fracStr = frac.toString(10).padStart(decimals, '0').replace(/0+$/, '');
  return `${whole.toString(10)}.${fracStr}`;
}

function parseHumanAssetToBaseUnits(humanStr, decimals = 8) {
  const trimmed = String(humanStr || '').trim();
  if (!/^\d+(?:\.\d+)?$/.test(trimmed)) {
    throw new Error('Enter a positive numeric amount');
  }
  const [whole, frac = ''] = trimmed.split('.');
  if (frac.length > decimals) {
    throw new Error(`Maximum ${decimals} decimal places allowed`);
  }
  const base = BigInt(whole) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, '0') || '0');
  if (base <= 0n) {
    throw new Error('Amount must be greater than zero');
  }
  return base.toString(10);
}

function shortId(str, head = 10, tail = 8) {
  if (!str || str.length <= head + tail + 3) return str || '-';
  return `${str.slice(0, head)}...${str.slice(-tail)}`;
}

function formatCountdown(expiresAtIso) {
  if (!expiresAtIso) return '--:--';
  const diffSec = Math.max(0, Math.floor((new Date(expiresAtIso).getTime() - Date.now()) / 1000));
  const m = Math.floor(diffSec / 60);
  const s = diffSec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function statusBadgeClass(status) {
  switch (status) {
    case 'PAID':
    case 'COMPLETED':
    case 'SETTLED':
    case 'VERIFIED':
      return 'badge-paid';
    case 'UNDER_REVIEW':
    case 'PROCESSING':
      return 'badge-review';
    case 'EXPIRED':
    case 'CANCELLED':
    case 'FAILED':
    case 'REJECTED':
      return 'badge-failed';
    default:
      return 'badge-pending';
  }
}

function setFeedback(elId, msg, isError = false) {
  const el = document.getElementById(elId);
  if (!el) return;
  el.textContent = msg || '';
  el.className = `feedback-line ${msg ? (isError ? 'feedback-err' : 'feedback-ok') : ''}`;
}

function playPaidChime() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ac = new AudioCtx();
    const now = ac.currentTime;
    const notes = [587.33, 880.0];
    notes.forEach((freq, idx) => {
      const osc = ac.createOscillator();
      const gain = ac.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, now + idx * 0.12);
      gain.gain.setValueAtTime(0.001, now + idx * 0.12);
      gain.gain.exponentialRampToValueAtTime(0.14, now + idx * 0.12 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, now + idx * 0.12 + 0.28);
      osc.connect(gain);
      gain.connect(ac.destination);
      osc.start(now + idx * 0.12);
      osc.stop(now + idx * 0.12 + 0.3);
    });
  } catch {
    // Audio playback optional if autoplay blocked.
  }
}

async function apiJson(url, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (state.auth.token && !headers.authorization && !headers.Authorization) {
    headers.authorization = `Bearer ${state.auth.token}`;
  }
  if (options.body !== undefined && !headers['content-type']) {
    headers['content-type'] = 'application/json';
  }
  const res = await fetch(url, { ...options, headers });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { message: text };
  }
  if (!res.ok) {
    throw new Error(data?.message || `Request failed (${res.status})`);
  }
  return data;
}

async function copyText(text, feedbackElId) {
  try {
    await navigator.clipboard.writeText(text);
    if (feedbackElId) setFeedback(feedbackElId, 'Copied to clipboard');
  } catch {
    if (feedbackElId) setFeedback(feedbackElId, 'Copy failed — select and copy manually', true);
  }
}

function getActiveMerchant() {
  return state.merchants.find((m) => m.id === state.activeMerchantId) || null;
}

function getResolvedConnectedWallet(merchant) {
  if (merchant?.walletAddress) {
    return merchant.walletAddress;
  }
  if (state.auth.user?.walletConnected && state.auth.user?.walletAddress) {
    return state.auth.user.walletAddress;
  }
  return '';
}

function getDisplayWalletInfo() {
  if (state.auth.user?.walletConnected && state.auth.user?.walletAddress) {
    return {
      connected: true,
      ckbAddress: state.auth.user.walletAddress,
      evmAddress: state.auth.user.evmAddress || null,
      walletType: state.auth.user.walletType || 'CKB_NATIVE',
      walletProvider: state.auth.user.walletProvider || 'CKB Wallet',
    };
  }
  const active = getActiveMerchant();
  if (active?.walletAddress) {
    return {
      connected: true,
      ckbAddress: active.walletAddress,
      evmAddress: state.auth.guestWallet?.ckbAddress === active.walletAddress ? state.auth.guestWallet.evmAddress : null,
      walletType: state.auth.guestWallet?.ckbAddress === active.walletAddress ? state.auth.guestWallet.walletType : 'CKB_NATIVE',
      walletProvider:
        state.auth.guestWallet?.ckbAddress === active.walletAddress
          ? state.auth.guestWallet.walletProvider
          : 'Shop CKB Wallet',
    };
  }
  if (state.auth.guestWallet?.ckbAddress) {
    return {
      connected: true,
      ckbAddress: state.auth.guestWallet.ckbAddress,
      evmAddress: state.auth.guestWallet.evmAddress || null,
      walletType: state.auth.guestWallet.walletType || 'CKB_NATIVE',
      walletProvider: state.auth.guestWallet.walletProvider || 'Browser Wallet',
    };
  }
  return { connected: false, ckbAddress: '', evmAddress: null, walletType: null, walletProvider: null };
}

function renderWalletTopbarPill() {
  const pill = document.getElementById('btn-wallet-modal');
  const dot = document.getElementById('wallet-pill-dot');
  const label = document.getElementById('wallet-pill-label');
  const info = getDisplayWalletInfo();
  if (info.connected) {
    pill.classList.add('connected');
    dot.className = 'status-dot dot-healthy';
    if (info.evmAddress) {
      label.textContent = `${info.walletProvider || 'MetaMask'} · ${shortId(info.evmAddress, 6, 4)}`;
    } else {
      label.textContent = `${info.walletProvider || 'CKB'} · ${shortId(info.ckbAddress, 7, 5)}`;
    }
  } else {
    pill.classList.remove('connected');
    dot.className = 'status-dot dot-pending';
    label.textContent = 'Connect Wallet';
  }
}

function setActiveMerchant(id) {
  state.activeMerchantId = id || '';
  if (state.activeMerchantId) {
    localStorage.setItem('fiberpay.activeMerchantId', state.activeMerchantId);
  } else {
    localStorage.removeItem('fiberpay.activeMerchantId');
  }
  renderActiveMerchant();
  renderLinksGuard();
  renderPosGuard();
  renderLedgerView();
  if (state.screen === 'links' && state.activeMerchantId) {
    refreshPaymentLinks();
  }
  if (state.screen === 'ledger' && state.activeMerchantId) {
    refreshLedgerAndBalances();
  }
}

function setViewRole(role) {
  state.viewRole = role === 'CUSTOMER' ? 'CUSTOMER' : 'MERCHANT';
  localStorage.setItem('fiberpay.viewRole', state.viewRole);
  document.querySelectorAll('#role-switcher .seg-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.viewRole === state.viewRole);
  });
}

function switchScreen(screen, opts = {}) {
  state.screen = screen;
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.screen === screen);
  });
  document.querySelectorAll('.screen').forEach((el) => {
    el.classList.toggle('active', el.id === `screen-${screen}`);
  });

  if (screen === 'links' && state.activeMerchantId) {
    refreshPaymentLinks();
  } else if (screen === 'checkout') {
    if (opts.slug) {
      loadHostedPaymentLink(opts.slug);
    } else if (opts.orderId) {
      document.getElementById('link-checkout-card').classList.add('hidden');
      loadCheckoutOrder(opts.orderId);
    } else if (state.checkout.orderId) {
      refreshCustomerWalletStatus();
    }
    renderCustomerHistory();
  } else if (screen === 'ledger' && state.activeMerchantId) {
    refreshLedgerAndBalances();
  }
}

// ============================================================================
// Email Auth & External Wallet (MetaMask OmniLock / CKB)
// ============================================================================

function saveAuthToken(token) {
  state.auth.token = token || '';
  if (state.auth.token) {
    localStorage.setItem('fiberpay.authToken', state.auth.token);
  } else {
    localStorage.removeItem('fiberpay.authToken');
  }
}

async function applyGuestWalletIfSignedIn() {
  if (!state.auth.user || state.auth.user.walletConnected || !state.auth.guestWallet) {
    return;
  }
  try {
    const gw = state.auth.guestWallet;
    const res = await apiJson('/api/auth/connect-wallet', {
      method: 'POST',
      body: JSON.stringify({
        evmAddress: gw.evmAddress || undefined,
        walletAddress: gw.evmAddress ? undefined : gw.ckbAddress,
        walletProvider: gw.walletProvider || undefined,
        message: gw.message || undefined,
        signature: gw.signature || undefined,
      }),
    });
    state.auth.user = res.user;
  } catch {
    // Keep UI functional even if another user owns that guest wallet
  }
}

async function refreshAuthSession() {
  if (!state.auth.token) {
    state.auth.user = null;
    state.auth.ownedMerchants = [];
    state.auth.recentCustomerOrders = [];
    renderAuthCard();
    renderCustomerHistory();
    renderWithdrawalWalletGuard();
    renderWalletTopbarPill();
    return;
  }
  try {
    const me = await apiJson('/api/auth/me');
    state.auth.user = me.user;
    state.auth.ownedMerchants = me.merchants || [];
    state.auth.recentCustomerOrders = me.recentCustomerOrders || [];
    if (Array.isArray(me.merchants) && me.merchants.length > 0 && !state.activeMerchantId) {
      state.activeMerchantId = me.merchants[0].id;
      localStorage.setItem('fiberpay.activeMerchantId', state.activeMerchantId);
    }
    await applyGuestWalletIfSignedIn();
  } catch {
    saveAuthToken('');
    state.auth.user = null;
    state.auth.ownedMerchants = [];
    state.auth.recentCustomerOrders = [];
  }
  renderAuthCard();
  renderCustomerHistory();
  renderWithdrawalWalletGuard();
  renderWalletTopbarPill();
}

function renderAuthCard() {
  const loggedOutCard = document.getElementById('auth-logged-out-card');
  const accountCard = document.getElementById('auth-account-card');
  const user = state.auth.user;

  if (!user) {
    loggedOutCard.classList.remove('hidden');
    accountCard.classList.add('hidden');
    return;
  }

  loggedOutCard.classList.add('hidden');
  accountCard.classList.remove('hidden');

  const titleText =
    user.displayName ||
    user.email ||
    (user.evmAddress ? shortId(user.evmAddress, 8, 6) : null) ||
    (user.walletAddress ? shortId(user.walletAddress, 10, 8) : null) ||
    'Connected Account';
  document.getElementById('account-email-title').textContent = titleText;
  document.getElementById('account-role-subtitle').textContent = `${
    user.email || 'Wallet Sign-In (No Email)'
  } · ${user.role}`;

  const statusBadge = user.walletConnected
    ? '<span class="badge badge-paid">Connected</span>'
    : '<span class="badge badge-review">Not Connected Yet</span>';

  const sourceLabel =
    user.walletType === 'EVM_OMNILOCK'
      ? `${user.walletProvider || 'MetaMask'} (CKB OmniLock)`
      : user.walletConnected
        ? `${user.walletProvider || 'CKB Wallet'} (Native)`
        : 'None — Connect MetaMask or CKB wallet';

  document.getElementById('account-wallet-box').innerHTML = `
    <div class="kv-row"><span>CKB Wallet Address</span><strong class="mono">${escapeHtml(user.walletAddress ? shortId(user.walletAddress, 14, 10) : 'Not connected')}</strong></div>
    ${user.evmAddress ? `<div class="kv-row"><span>EVM Address</span><strong class="mono">${escapeHtml(shortId(user.evmAddress, 10, 8))}</strong></div>` : ''}
    <div class="kv-row"><span>Wallet Source</span><strong>${escapeHtml(sourceLabel)}</strong></div>
    <div class="kv-row"><span>Withdrawal Wallet Status</span>${statusBadge}</div>
  `;

  const connectBtn = document.getElementById('btn-account-connect-wallet');
  const copyBtn = document.getElementById('btn-copy-user-wallet');
  const disconnectBtn = document.getElementById('btn-account-disconnect-wallet');
  connectBtn.textContent = user.walletConnected
    ? 'Switch Connected Wallet'
    : 'Connect Wallet (MetaMask / CKB)';
  copyBtn.disabled = !user.walletAddress;
  disconnectBtn.classList.toggle('hidden', !user.walletConnected);
}

function setupWalletDiscovery() {
  if (state.walletDiscovery.initialized) return;
  state.walletDiscovery.initialized = true;

  const upsertProvider = (info, provider) => {
    if (!provider || typeof provider.request !== 'function') return;
    const key = info.uuid || info.rdns || info.name || 'browser-evm';
    const existing = state.walletDiscovery.evmProviders.find((p) => p.key === key);
    if (!existing) {
      state.walletDiscovery.evmProviders.push({
        key,
        name: info.name || 'Browser EVM Wallet',
        rdns: info.rdns || '',
        icon: info.icon || '',
        provider,
      });
    }
  };

  window.addEventListener('eip6963:announceProvider', (event) => {
    const detail = event?.detail;
    if (detail?.info && detail?.provider) {
      upsertProvider(detail.info, detail.provider);
      renderWalletModalBody();
    }
  });
  try {
    window.dispatchEvent(new Event('eip6963:requestProvider'));
  } catch {
    // Ignore environments without CustomEvent support
  }
}

function getDiscoveredEvmProviders() {
  const list = [...state.walletDiscovery.evmProviders];
  if (list.length === 0 && window.ethereum) {
    const rawList = Array.isArray(window.ethereum.providers)
      ? window.ethereum.providers
      : [window.ethereum];
    for (let i = 0; i < rawList.length; i += 1) {
      const p = rawList[i];
      if (!p || typeof p.request !== 'function') continue;
      let name = 'Browser EVM Wallet';
      if (p.isMetaMask) name = 'MetaMask';
      else if (p.isRabby) name = 'Rabby Wallet';
      else if (p.isCoinbaseWallet) name = 'Coinbase Wallet';
      else if (p.isOkxWallet || p.isOKExWallet) name = 'OKX Wallet';
      else if (p.isBraveWallet) name = 'Brave Wallet';
      list.push({ key: `injected-${i}-${name}`, name, rdns: '', icon: '', provider: p });
    }
  }
  return list;
}

function getDetectedCkbProviders() {
  const list = [];
  if (window.joyid?.ckb) list.push({ key: 'joyid', name: 'JoyID CKB Wallet', adapter: window.joyid.ckb });
  if (window.okxwallet?.ckb) list.push({ key: 'okx-ckb', name: 'OKX CKB Wallet', adapter: window.okxwallet.ckb });
  if (window.utxoglobal?.ckb) list.push({ key: 'utxo-global', name: 'UTXO Global Wallet', adapter: window.utxoglobal.ckb });
  if (window.rei?.ckb) list.push({ key: 'rei', name: 'Rei Wallet', adapter: window.rei.ckb });
  return list;
}

function utf8ToHex(str) {
  const bytes = new TextEncoder().encode(str);
  return '0x' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

async function persistConnectedWallet(payload) {
  if (state.auth.user) {
    const res = await apiJson('/api/auth/connect-wallet', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    state.auth.user = res.user;
    saveGuestWallet(null);
    await refreshMerchants();
    renderAuthCard();
    renderWithdrawalWalletGuard();
    renderWalletTopbarPill();
    renderWalletModalBody();
    return res.user.walletAddress;
  }

  const shopNameEl = document.getElementById('wallet-signin-shop-name');
  const categoryEl = document.getElementById('wallet-signin-category');
  const shopName = shopNameEl ? shopNameEl.value.trim() || null : null;
  const category = categoryEl ? categoryEl.value : null;

  const res = await apiJson('/api/auth/wallet-login', {
    method: 'POST',
    body: JSON.stringify({
      ...payload,
      role: 'BOTH',
      shopName,
      category: shopName ? category : null,
    }),
  });
  saveAuthToken(res.token);
  saveGuestWallet(null);
  state.auth.user = res.user;
  state.auth.ownedMerchants = res.merchants || [];
  if (shopNameEl) shopNameEl.value = '';
  await refreshMerchants();
  if (res.merchant) {
    setActiveMerchant(res.merchant.id);
  }
  renderAuthCard();
  renderCustomerHistory();
  renderWithdrawalWalletGuard();
  renderWalletTopbarPill();
  renderWalletModalBody();
  return res.user.walletAddress;
}

async function disconnectConnectedWallet() {
  if (state.auth.user) {
    const res = await apiJson('/api/auth/disconnect-wallet', { method: 'POST' });
    state.auth.user = res.user;
  } else {
    const active = getActiveMerchant();
    if (active?.walletAddress) {
      await apiJson(`/api/merchants/${encodeURIComponent(active.id)}/payout-profile`, {
        method: 'PATCH',
        body: JSON.stringify({ walletAddress: null }),
      });
    }
  }
  saveGuestWallet(null);
  await refreshMerchants();
  renderAuthCard();
  renderWithdrawalWalletGuard();
  renderWalletTopbarPill();
  renderWalletModalBody();
}

async function connectEvmWalletEntry(entry) {
  setFeedback('wallet-modal-feedback', `Connecting ${entry.name}...`);
  const accounts = await entry.provider.request({ method: 'eth_requestAccounts' });
  const evmAddress = Array.isArray(accounts) ? accounts[0] : null;
  if (!evmAddress) {
    throw new Error(`No account returned by ${entry.name}`);
  }
  let message = undefined;
  let signature = undefined;
  const shouldSign = document.getElementById('wallet-modal-sign-checkbox').checked;
  if (shouldSign) {
    message = `Connect wallet to FiberPay\nAddress: ${evmAddress}\nTimestamp: ${new Date().toISOString()}`;
    signature = await entry.provider.request({
      method: 'personal_sign',
      params: [utf8ToHex(message), evmAddress],
    });
  }
  const ckbAddress = await persistConnectedWallet({
    evmAddress,
    walletProvider: entry.name,
    message,
    signature,
  });
  setFeedback(
    'wallet-modal-feedback',
    `Connected ${entry.name} (${shortId(evmAddress, 8, 6)} → ${shortId(ckbAddress, 12, 8)})`,
  );
  setFeedback('account-wallet-feedback', `Connected ${shortId(ckbAddress, 14, 10)}`);
  setFeedback('wd-connect-feedback', `Connected ${shortId(ckbAddress, 14, 10)}`);
}

async function connectInjectedCkbEntry(entry) {
  setFeedback('wallet-modal-feedback', `Connecting ${entry.name}...`);
  let addr = null;
  if (typeof entry.adapter.connect === 'function') {
    const res = await entry.adapter.connect();
    addr = res?.address || res?.[0]?.address || res?.[0];
  } else if (typeof entry.adapter.request === 'function') {
    const res = await entry.adapter.request({ method: 'ckb_requestAccounts' });
    addr = Array.isArray(res) ? res[0]?.address || res[0] : res?.address;
  }
  if (!addr || typeof addr !== 'string') {
    throw new Error(`Could not read CKB address from ${entry.name}`);
  }
  const ckbAddress = await persistConnectedWallet({
    walletAddress: addr,
    walletProvider: entry.name,
  });
  setFeedback('wallet-modal-feedback', `Connected ${entry.name} (${shortId(ckbAddress, 12, 8)})`);
}

function renderWalletModalBody() {
  const modalCurrent = document.getElementById('wallet-modal-current');
  const disconnectBtn = document.getElementById('btn-modal-disconnect-wallet');
  const info = getDisplayWalletInfo();
  if (info.connected) {
    modalCurrent.innerHTML = `
      <div class="kv-row"><span>Provider</span><strong>${escapeHtml(info.walletProvider || 'Connected')}</strong></div>
      ${info.evmAddress ? `<div class="kv-row"><span>EVM Address</span><strong class="mono">${escapeHtml(shortId(info.evmAddress, 10, 8))}</strong></div>` : ''}
      <div class="kv-row"><span>CKB Address</span><strong class="mono">${escapeHtml(shortId(info.ckbAddress, 14, 10))}</strong></div>
    `;
    modalCurrent.classList.remove('hidden');
    disconnectBtn.classList.remove('hidden');
  } else {
    modalCurrent.classList.add('hidden');
    disconnectBtn.classList.add('hidden');
  }

  const evmContainer = document.getElementById('wallet-modal-evm-list');
  const evmProviders = getDiscoveredEvmProviders();
  if (evmProviders.length === 0) {
    evmContainer.innerHTML = `
      <div class="hint">
        No MetaMask / browser EVM extension detected in this browser. Install MetaMask or paste a CKB address below.
      </div>
    `;
  } else {
    evmContainer.innerHTML = evmProviders
      .map(
        (p) => `
        <button type="button" class="wallet-provider-btn" data-evm-key="${escapeHtml(p.key)}">
          <span>${escapeHtml(p.name)}</span>
          <span class="badge badge-paid">OmniLock</span>
        </button>`,
      )
      .join('');
  }

  const ckbSection = document.getElementById('wallet-modal-ckb-section');
  const ckbContainer = document.getElementById('wallet-modal-ckb-list');
  const ckbProviders = getDetectedCkbProviders();
  if (ckbProviders.length === 0) {
    ckbSection.classList.add('hidden');
    ckbContainer.innerHTML = '';
  } else {
    ckbSection.classList.remove('hidden');
    ckbContainer.innerHTML = ckbProviders
      .map(
        (p) => `
        <button type="button" class="wallet-provider-btn" data-ckb-key="${escapeHtml(p.key)}">
          <span>${escapeHtml(p.name)}</span>
          <span class="badge badge-neutral">CKB Native</span>
        </button>`,
      )
      .join('');
  }
}

function openWalletModal() {
  setupWalletDiscovery();
  setFeedback('wallet-modal-feedback', '');
  renderWalletModalBody();
  document.getElementById('wallet-modal').classList.remove('hidden');
}

function closeWalletModal() {
  document.getElementById('wallet-modal').classList.add('hidden');
}

function renderCustomerHistory() {
  const card = document.getElementById('customer-history-card');
  const list = document.getElementById('customer-orders-list');
  if (!state.auth.user) {
    card.classList.add('hidden');
    return;
  }
  card.classList.remove('hidden');
  const orders = state.auth.recentCustomerOrders || [];
  if (!orders.length) {
    list.innerHTML = '<div class="hint">No customer orders paid while signed in yet.</div>';
    return;
  }
  list.innerHTML = orders
    .map((o) => {
      const assetObj = state.assets.find((a) => a.symbol === o.assetSymbol);
      const qty = formatAssetBaseUnits(o.expectedAmount, assetObj?.decimals ?? 8);
      return `
        <div class="feed-item">
          <div class="feed-item-top">
            <strong>${escapeHtml(formatKobo(o.amountNgnKobo))} (${escapeHtml(qty)} ${escapeHtml(o.assetSymbol)})</strong>
            <span class="badge ${statusBadgeClass(o.status)}">${escapeHtml(o.status)}</span>
          </div>
          <div class="feed-item-meta">
            <span>${escapeHtml(o.rail)} · ${escapeHtml(new Date(o.createdAt).toLocaleString())}</span>
            <button type="button" class="btn btn-xs btn-secondary btn-open-customer-order" data-order-id="${escapeHtml(o.id)}">
              View Receipt
            </button>
          </div>
        </div>`;
    })
    .join('');
}

// ============================================================================
// Health & Network Drawer
// ============================================================================

function applyCapabilitiesFromHealth(health) {
  const caps = health?.capabilities || {};
  const lightningEnabled = caps.lightning !== false;
  const devnetWalletEnabled = caps.devnetCustomerWallet !== false;

  document.querySelectorAll('#pos-rail-toggle button[data-rail="LIGHTNING"]').forEach((b) => {
    b.classList.toggle('hidden', !lightningEnabled);
  });
  document
    .querySelectorAll('#hosted-link-rail-toggle button[data-link-rail="LIGHTNING"]')
    .forEach((b) => {
      b.classList.toggle('hidden', !lightningEnabled);
    });
  const linkRailSelect = document.getElementById('link-rail');
  const lnOption = linkRailSelect.querySelector('option[value="LIGHTNING"]');
  if (lnOption) {
    lnOption.hidden = !lightningEnabled;
    lnOption.disabled = !lightningEnabled;
  }
  if (!lightningEnabled) {
    state.pos.rail = 'FIBER';
    state.hostedLink.rail = 'FIBER';
    if (linkRailSelect.value === 'LIGHTNING') linkRailSelect.value = 'FIBER';
  }
  const devnetCard = document.getElementById('devnet-customer-wallet-card');
  if (devnetCard) {
    devnetCard.classList.toggle('hidden', !devnetWalletEnabled);
  }
}

async function refreshHealthAndNetwork() {
  const dot = document.getElementById('health-dot');
  const modesBadge = document.getElementById('network-modes-badge');
  try {
    const health = await apiJson('/api/health');
    state.health = health;
    dot.className = `status-dot ${health.ok ? 'dot-healthy' : 'dot-degraded'}`;
    modesBadge.textContent = `${health.modes.network} · ${health.modes.fiberCurrency} · Bank:${health.modes.offRampMode}`;
    modesBadge.className = `badge ${health.ok ? 'badge-paid' : 'badge-review'}`;
    applyCapabilitiesFromHealth(health);

    const status = await apiJson('/api/fiber/status').catch(() => null);
    state.networkStatus = status;
    renderNetworkNodes(health, status);
  } catch (err) {
    dot.className = 'status-dot dot-degraded';
    modesBadge.textContent = 'Offline';
    modesBadge.className = 'badge badge-failed';
    const grid = document.getElementById('network-nodes-grid');
    grid.innerHTML = `<div class="node-card">Health check error: ${escapeHtml(err.message)}</div>`;
  }
}

function renderNetworkNodes(health, status) {
  const grid = document.getElementById('network-nodes-grid');
  const optionalStatus = (name, check, onlineMeta) => {
    if (check?.enabled === false) {
      return {
        name,
        badge: 'OFF',
        badgeClass: 'badge-neutral',
        meta: 'Disabled on this deployment',
      };
    }
    return {
      name,
      badge: check?.ok ? 'OK' : 'DOWN',
      badgeClass: check?.ok ? 'badge-paid' : 'badge-failed',
      meta: check?.ok ? onlineMeta : check?.error || 'Unavailable',
    };
  };

  const cards = [
    optionalStatus(
      'Postgres 17',
      health.checks.postgres,
      'Append-only ledger active',
    ),
    optionalStatus(
      `CKB (${health.modes.network})`,
      health.checks.ckb,
      `Tip block #${health.checks.ckb.tipBlock} · Mode: ${health.modes.ckbL1Mode}`,
    ),
    optionalStatus(
      'Fiber Hub (fnn)',
      health.checks.fiberHub,
      status?.fiberHub
        ? `${shortId(status.fiberHub.pubkey, 8, 6)} · ${status.fiberHub.channels.length} ch`
        : 'Connected',
    ),
    optionalStatus(
      'Fiber Payer (fnn)',
      health.checks.fiberPayer,
      status?.fiberPayer
        ? `${shortId(status.fiberPayer.pubkey, 8, 6)} · ${status.fiberPayer.channels.length} ch`
        : 'Connected',
    ),
    optionalStatus(
      'LND Hub',
      health.checks.lndHub,
      status?.lndHub ? `${status.lndHub.alias} · blk ${status.lndHub.blockHeight}` : 'Connected',
    ),
    optionalStatus(
      'LND Customer',
      health.checks.lndCustomer,
      status?.lndCustomer
        ? `${status.lndCustomer.alias} · blk ${status.lndCustomer.blockHeight}`
        : 'Connected',
    ),
  ];

  grid.innerHTML = cards
    .map(
      (c) => `
      <div class="node-card">
        <div class="node-card-head">
          <span>${escapeHtml(c.name)}</span>
          <span class="badge ${c.badgeClass}">${escapeHtml(c.badge)}</span>
        </div>
        <div class="node-card-meta mono">${escapeHtml(c.meta)}</div>
      </div>`,
    )
    .join('');
}

// ============================================================================
// Assets & Banks
// ============================================================================

async function refreshAssets() {
  const res = await apiJson('/api/assets?enabledOnly=true');
  state.assets = res.assets || [];

  const chipsEl = document.getElementById('whitelisted-assets-list');
  chipsEl.innerHTML = state.assets
    .map(
      (a) =>
        `<span class="chip" title="${escapeHtml(a.typeScriptMoleculeHex || 'Native CKB')}">${escapeHtml(a.symbol)} · ${escapeHtml(a.name)}</span>`,
    )
    .join('');

  if (!state.assets.some((a) => a.symbol === state.pos.assetSymbol) && state.assets[0]) {
    state.pos.assetSymbol = state.assets[0].symbol;
  }

  const posToggle = document.getElementById('pos-asset-toggle');
  posToggle.innerHTML = state.assets
    .map(
      (a) =>
        `<button type="button" class="seg-btn ${a.symbol === state.pos.assetSymbol ? 'active' : ''}" data-asset="${escapeHtml(a.symbol)}">${escapeHtml(a.symbol)}</button>`,
    )
    .join('');

  const wdSelect = document.getElementById('wd-asset-select');
  const prevWd = wdSelect.value;
  wdSelect.innerHTML = state.assets
    .map((a) => `<option value="${escapeHtml(a.symbol)}">${escapeHtml(a.symbol)} — ${escapeHtml(a.name)}</option>`)
    .join('');
  if (prevWd && state.assets.some((a) => a.symbol === prevWd)) {
    wdSelect.value = prevWd;
  }

  const linkAsset = document.getElementById('link-asset');
  const prevLink = linkAsset.value;
  linkAsset.innerHTML = state.assets
    .map((a) => `<option value="${escapeHtml(a.symbol)}">${escapeHtml(a.symbol)} — ${escapeHtml(a.name)}</option>`)
    .join('');
  if (prevLink && state.assets.some((a) => a.symbol === prevLink)) {
    linkAsset.value = prevLink;
  } else if (state.assets.some((a) => a.symbol === 'RUSD')) {
    linkAsset.value = 'RUSD';
  }
}

async function refreshBanks() {
  const res = await apiJson('/api/banks');
  state.banks = res.banks || [];
  const optionsHtml = state.banks
    .map((b) => `<option value="${escapeHtml(b.code)}">${escapeHtml(b.name)} (${escapeHtml(b.code)})</option>`)
    .join('');
  document.getElementById('edit-bank-code').innerHTML =
    `<option value="">-- Optional: Select Bank --</option>${optionsHtml}`;
  document.getElementById('wd-bank-code').innerHTML =
    `<option value="">-- Select Bank --</option>${optionsHtml}`;
}

// ============================================================================
// Screen 1: Merchants & Onboarding
// ============================================================================

async function refreshMerchants() {
  const res = await apiJson('/api/merchants');
  state.merchants = res.merchants || [];
  if (state.activeMerchantId && !state.merchants.some((m) => m.id === state.activeMerchantId)) {
    state.activeMerchantId = '';
  }
  if (!state.activeMerchantId && state.merchants[0]) {
    state.activeMerchantId = state.merchants[0].id;
    localStorage.setItem('fiberpay.activeMerchantId', state.activeMerchantId);
  }
  renderActiveMerchant();
  renderLinksGuard();
  renderPosGuard();
  renderLedgerView();
}

function renderActiveMerchant() {
  const select = document.getElementById('merchant-select');
  const currentUserId = state.auth.user?.id || null;
  const sortedMerchants = [...state.merchants].sort((a, b) => {
    const aOwned = currentUserId && a.ownerUserId === currentUserId ? 0 : 1;
    const bOwned = currentUserId && b.ownerUserId === currentUserId ? 0 : 1;
    if (aOwned !== bOwned) return aOwned - bOwned;
    return 0;
  });

  if (sortedMerchants.length === 0) {
    select.innerHTML = '<option value="">-- No shops registered yet --</option>';
  } else {
    select.innerHTML = sortedMerchants
      .map((m) => {
        const prefix = currentUserId && m.ownerUserId === currentUserId ? '★ ' : '';
        return `<option value="${escapeHtml(m.id)}" ${m.id === state.activeMerchantId ? 'selected' : ''}>${escapeHtml(prefix)}${escapeHtml(m.businessName)} (${escapeHtml(m.category)})</option>`;
      })
      .join('');
  }

  const active = getActiveMerchant();
  const pill = document.getElementById('active-shop-pill');
  const summary = document.getElementById('active-merchant-summary');
  const actions = document.getElementById('active-merchant-actions');
  const editCard = document.getElementById('edit-profile-card');
  const sdkKeyBadge = document.getElementById('store-key-prefix-badge');

  if (!active) {
    pill.textContent = 'No Shop Selected';
    summary.classList.add('hidden');
    actions.classList.add('hidden');
    editCard.classList.add('hidden');
    sdkKeyBadge.textContent = 'No Key';
    return;
  }

  pill.textContent = active.businessName;
  const connectedWallet = getResolvedConnectedWallet(active);
  const bankLabel = active.bankCode
    ? `${active.bankCode} · ${active.bankAccountNumber}${active.bankAccountName ? ` (${active.bankAccountName})` : ''}`
    : 'Entered at bank withdrawal';
  summary.innerHTML = `
    <div class="kv-row"><span>Shop</span><strong>${escapeHtml(active.businessName)}</strong></div>
    <div class="kv-row"><span>Category</span><strong>${escapeHtml(active.category)}</strong></div>
    <div class="kv-row"><span>CKB Wallet</span><strong class="mono">${escapeHtml(connectedWallet ? shortId(connectedWallet, 14, 10) : 'Not connected (required before withdrawal)')}</strong></div>
    <div class="kv-row"><span>Default Bank Info</span><strong>${escapeHtml(bankLabel)}</strong></div>
    <div class="kv-row"><span>Store SDK Key</span><strong>${escapeHtml(active.storeKeyPrefix ? `${active.storeKeyPrefix}...` : 'Not generated')}</strong></div>
  `;
  summary.classList.remove('hidden');
  actions.classList.remove('hidden');
  editCard.classList.remove('hidden');

  sdkKeyBadge.textContent = active.storeKeyPrefix ? `${active.storeKeyPrefix}...` : 'No Key';

  document.getElementById('edit-bank-code').value = active.bankCode || '';
  document.getElementById('edit-bank-account').value = active.bankAccountNumber || '';
  document.getElementById('edit-bank-name').value = active.bankAccountName || '';
  document.getElementById('edit-wallet-address').value = connectedWallet;
}

// ============================================================================
// Screen 2: Payment Links, Printable QR & Website Checkout SDK
// ============================================================================

function renderLinksGuard() {
  const hasMerchant = Boolean(getActiveMerchant());
  document.getElementById('links-no-merchant').classList.toggle('hidden', hasMerchant);
  document.getElementById('links-content').classList.toggle('hidden', !hasMerchant);
}

function findOpenStoreQrLink() {
  const merchant = getActiveMerchant();
  if (!merchant || !state.paymentLinks.length) return null;
  return (
    state.paymentLinks.find((l) => l.amountNgnKobo === null && l.slug === merchant.slug) ||
    state.paymentLinks.find((l) => l.amountNgnKobo === null && l.active) ||
    state.paymentLinks.find((l) => l.amountNgnKobo === null) ||
    null
  );
}

function renderStoreQrHero() {
  const box = document.getElementById('store-qr-preview-box');
  const createBtn = document.getElementById('btn-create-store-qr');
  const storeLink = findOpenStoreQrLink();

  if (!storeLink) {
    box.innerHTML =
      '<div class="summary-box">No open-amount Store Counter QR found yet for this shop. Click below to generate one immediately (zero balance needed).</div>';
    createBtn.classList.remove('hidden');
    return;
  }

  createBtn.classList.add('hidden');
  box.innerHTML = `
    <div class="store-qr-hero">
      <div class="store-qr-hero-meta stack">
        <div>
          <strong>${escapeHtml(storeLink.title)}</strong>
          <div class="hint">Customer enters price · ${escapeHtml(storeLink.assetSymbol)} · ${escapeHtml(storeLink.defaultRail)}</div>
        </div>
        <div class="mono" style="font-size:0.78rem;word-break:break-all;">${escapeHtml(storeLink.shareUrl)}</div>
        <div class="link-actions">
          <button type="button" class="btn btn-xs btn-primary btn-store-hero-open" data-slug="${escapeHtml(storeLink.slug)}">
            Open Customer Pay
          </button>
          <a class="btn btn-xs btn-secondary" href="${escapeHtml(storeLink.printQrPath)}" target="_blank" rel="noopener noreferrer">
            Print Counter Stand
          </a>
          <button type="button" class="btn btn-xs btn-ghost btn-store-hero-copy" data-url="${escapeHtml(storeLink.shareUrl)}">
            Copy Store Link
          </button>
          <button type="button" class="btn btn-xs btn-ghost btn-store-hero-embed" data-slug="${escapeHtml(storeLink.slug)}">
            Copy Website Button
          </button>
        </div>
      </div>
      ${storeLink.qrDataUrl ? `<img src="${storeLink.qrDataUrl}" alt="Store Counter QR" class="store-qr-hero-img" />` : ''}
    </div>
  `;
}

async function refreshPaymentLinks() {
  const merchant = getActiveMerchant();
  if (!merchant) return;
  const res = await apiJson(`/api/payment-links?merchantId=${encodeURIComponent(merchant.id)}`);
  state.paymentLinks = res.paymentLinks || [];
  renderStoreQrHero();
  renderPaymentLinksList();
}

function renderPaymentLinksList() {
  const container = document.getElementById('payment-links-list');
  if (!state.paymentLinks.length) {
    container.innerHTML =
      '<div class="hint">No payment links created yet for this shop. Create one above.</div>';
    return;
  }

  container.innerHTML = state.paymentLinks
    .map((link) => {
      const priceLabel =
        link.amountNgnKobo !== null
          ? formatKobo(link.amountNgnKobo)
          : 'Open Amount (Customer Enters Price)';
      const statusBadge = link.active
        ? '<span class="badge badge-paid">ACTIVE</span>'
        : '<span class="badge badge-failed">PAUSED</span>';
      return `
        <div class="link-card">
          <div class="link-card-body">
            <div class="feed-item-top">
              <strong>${escapeHtml(link.title)}</strong>
              ${statusBadge}
            </div>
            <div class="hint">${escapeHtml(priceLabel)} · ${escapeHtml(link.assetSymbol)} · ${escapeHtml(link.defaultRail)}</div>
            <div class="mono" style="font-size:0.74rem;word-break:break-all;">${escapeHtml(link.shareUrl)}</div>
            <div class="link-actions">
              <button type="button" class="btn btn-xs btn-primary btn-open-payment-link" data-slug="${escapeHtml(link.slug)}">
                Open Checkout
              </button>
              <a class="btn btn-xs btn-secondary" href="${escapeHtml(link.printQrPath)}" target="_blank" rel="noopener noreferrer">
                Print Counter QR
              </a>
              <button type="button" class="btn btn-xs btn-ghost btn-copy-share-url" data-url="${escapeHtml(link.shareUrl)}">
                Copy Link
              </button>
              <button type="button" class="btn btn-xs btn-ghost btn-copy-embed-html" data-slug="${escapeHtml(link.slug)}">
                Copy Website Button
              </button>
              <button type="button" class="btn btn-xs btn-ghost btn-toggle-link-active" data-slug="${escapeHtml(link.slug)}" data-active="${link.active ? '1' : '0'}">
                ${link.active ? 'Pause' : 'Activate'}
              </button>
            </div>
          </div>
          ${link.qrDataUrl ? `<img src="${link.qrDataUrl}" alt="QR for ${escapeHtml(link.title)}" class="link-card-qr" />` : ''}
        </div>`;
    })
    .join('');
}

// ============================================================================
// Screen 3: Counter POS & Live Payment Sheet
// ============================================================================

function renderPosGuard() {
  const hasMerchant = Boolean(getActiveMerchant());
  document.getElementById('pos-no-merchant').classList.toggle('hidden', hasMerchant);
  document.getElementById('pos-composer').classList.toggle('hidden', !hasMerchant || Boolean(state.pos.activeOrder));
  document.getElementById('pos-active-order').classList.toggle('hidden', !hasMerchant || !state.pos.activeOrder);
}

function updatePosAmountReadout() {
  const formatted = formatNgnDisplay(state.pos.amountStr);
  document.getElementById('pos-amount-readout').textContent = formatted;
  document.getElementById('btn-pos-charge').textContent = `Charge ${formatted}`;
}

function handleKeypadPress(key) {
  let cur = state.pos.amountStr;
  if (key === 'BACK') {
    cur = cur.length > 1 ? cur.slice(0, -1) : '0';
  } else if (key === '.') {
    if (!cur.includes('.')) {
      cur = `${cur || '0'}.`;
    }
  } else if (/^\d$/.test(key)) {
    if (cur === '0') {
      cur = key;
    } else if (cur.includes('.')) {
      const [, frac = ''] = cur.split('.');
      if (frac.length < 2) {
        cur += key;
      }
    } else if (cur.length < 8) {
      cur += key;
    }
  }
  state.pos.amountStr = cur;
  updatePosAmountReadout();
}

function renderPosActiveOrder(payload) {
  const order = payload.order;
  const meta = payload;
  state.pos.activeOrder = order;
  state.pos.activeOrderMeta = meta;
  renderPosGuard();

  const banner = document.getElementById('pos-status-banner');
  const titleEl = document.getElementById('pos-status-title');
  const subEl = document.getElementById('pos-status-subtitle');
  const qrImg = document.getElementById('pos-qr-img');
  const quoteBox = document.getElementById('pos-quote-summary');
  const linkInput = document.getElementById('pos-checkout-url');
  const verifyBtn = document.getElementById('btn-pos-verify');
  const cancelBtn = document.getElementById('btn-pos-cancel');

  if (meta.qrDataUrl) {
    qrImg.src = meta.qrDataUrl;
  }
  linkInput.value = `${window.location.origin}/pay/${order.id}`;

  const assetObj = state.assets.find((a) => a.symbol === order.assetSymbol);
  const decimals = assetObj?.decimals ?? 8;
  const assetQty = formatAssetBaseUnits(order.expectedAmount, decimals);
  const swap = meta.swapOrder;
  const feeText =
    order.rail === 'FIBER'
      ? '0% Collection Fee (Native Fiber)'
      : `${(Number(order.swapSpreadBps || 40) / 100).toFixed(2)}% Cross-Chain Swap Spread`;

  quoteBox.innerHTML = `
    <div class="kv-row"><span>Naira Total</span><strong>${escapeHtml(formatKobo(order.amountNgnKobo))}</strong></div>
    <div class="kv-row"><span>Locked Crypto Quote</span><strong>${escapeHtml(assetQty)} ${escapeHtml(order.assetSymbol)}</strong></div>
    ${swap ? `<div class="kv-row"><span>Lightning Amount</span><strong>${escapeHtml(swap.amountSats)} sats (fee ${escapeHtml(swap.feeSats)} sats)</strong></div>` : ''}
    <div class="kv-row"><span>Fee Policy</span><strong>${escapeHtml(feeText)}</strong></div>
    <div class="kv-row"><span>Channel / Rail</span><strong>${escapeHtml(order.channel)} · ${escapeHtml(order.rail)}</strong></div>
    <div class="kv-row"><span>Receipt ID</span><strong class="mono">${escapeHtml(shortId(order.id, 10, 8))}</strong></div>
  `;

  banner.className = 'status-banner';
  if (order.status === 'PAID') {
    banner.classList.add('status-paid');
    titleEl.textContent = 'PAID — Verified in SQL Ledger';
    subEl.textContent = `Settled at ${new Date(order.settledAt || Date.now()).toLocaleTimeString()}`;
    verifyBtn.classList.add('hidden');
    cancelBtn.classList.add('hidden');
  } else if (order.status === 'UNDER_REVIEW') {
    banner.classList.add('status-review');
    titleEl.textContent = 'UNDER REVIEW';
    subEl.textContent = order.anomalyReason || 'Verification anomaly detected';
    verifyBtn.classList.add('hidden');
    cancelBtn.classList.add('hidden');
  } else if (order.status === 'EXPIRED' || order.status === 'CANCELLED') {
    banner.classList.add('status-failed');
    titleEl.textContent = order.status;
    subEl.textContent = 'Order is closed and can no longer be paid';
    verifyBtn.classList.add('hidden');
    cancelBtn.classList.add('hidden');
  } else {
    banner.classList.add('status-pending');
    titleEl.textContent = 'Waiting for Payment';
    subEl.textContent = 'Real-time SSE active · Waiting for cryptographic settlement';
    verifyBtn.classList.remove('hidden');
    cancelBtn.classList.remove('hidden');
  }

  updateCountdowns();
}

// ============================================================================
// Screen 4: Customer Checkout (/pay/:orderId & /link/:slug)
// ============================================================================

async function loadHostedPaymentLink(slug) {
  const cleanSlug = String(slug || '').trim().toLowerCase();
  if (!cleanSlug) return;
  setFeedback('hosted-link-feedback', '');
  try {
    const res = await apiJson(`/api/payment-links/${encodeURIComponent(cleanSlug)}`);
    state.hostedLink.slug = res.paymentLink.slug;
    state.hostedLink.data = res;
    state.hostedLink.rail = res.paymentLink.defaultRail || 'FIBER';

    const card = document.getElementById('link-checkout-card');
    card.classList.remove('hidden');
    document.getElementById('hosted-link-merchant').textContent =
      res.merchant?.businessName || 'Merchant Shop';
    document.getElementById('hosted-link-title').textContent = res.paymentLink.title;
    const descEl = document.getElementById('hosted-link-desc');
    if (res.paymentLink.description) {
      descEl.textContent = res.paymentLink.description;
      descEl.classList.remove('hidden');
    } else {
      descEl.classList.add('hidden');
    }

    const statusBadge = document.getElementById('hosted-link-status-badge');
    statusBadge.textContent = res.paymentLink.active ? 'ACTIVE' : 'PAUSED';
    statusBadge.className = `badge ${res.paymentLink.active ? 'badge-paid' : 'badge-failed'}`;

    const fixedBox = document.getElementById('hosted-fixed-price-box');
    const openField = document.getElementById('hosted-open-amount-field');
    if (res.paymentLink.amountNgnKobo !== null) {
      fixedBox.classList.remove('hidden');
      openField.classList.add('hidden');
      document.getElementById('hosted-fixed-ngn').textContent = formatKobo(
        res.paymentLink.amountNgnKobo,
      );
      document.getElementById('hosted-fixed-asset').textContent =
        `Settled in ${res.paymentLink.assetSymbol}`;
    } else {
      fixedBox.classList.add('hidden');
      openField.classList.remove('hidden');
      document.getElementById('hosted-link-amount-input').value = '';
    }

    document.querySelectorAll('#hosted-link-rail-toggle .seg-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.linkRail === state.hostedLink.rail);
    });
    document.getElementById('btn-hosted-link-pay').disabled = !res.paymentLink.active;
    document.getElementById('checkout-order-input').value = res.paymentLink.slug;
    await refreshCustomerWalletStatus();
  } catch (err) {
    setFeedback('checkout-lookup-feedback', err.message, true);
  }
}

async function loadCheckoutOrder(orderId) {
  const cleanId = String(orderId || '').trim();
  if (!cleanId) return;
  setFeedback('checkout-lookup-feedback', '');
  try {
    const data = await apiJson(`/api/orders/${encodeURIComponent(cleanId)}`);
    state.checkout.orderId = data.order.id;
    state.checkout.data = data;
    document.getElementById('checkout-order-input').value = data.order.id;
    renderCheckoutSheet(data);
    subscribeOrderSse(data.order.id);
    await refreshCustomerWalletStatus();
  } catch (err) {
    setFeedback('checkout-lookup-feedback', err.message, true);
  }
}

function renderCheckoutSheet(data) {
  const order = data.order;
  const merchant = data.merchant;
  const swap = data.swapOrder;
  const sheet = document.getElementById('checkout-sheet');
  const empty = document.getElementById('checkout-empty');

  empty.classList.add('hidden');
  sheet.classList.remove('hidden');

  document.getElementById('chk-merchant-name').textContent = merchant?.businessName || 'Merchant Shop';
  document.getElementById('chk-merchant-cat').textContent = merchant?.category || 'Retail';

  const statusBadge = document.getElementById('chk-status-badge');
  statusBadge.textContent = order.status;
  statusBadge.className = `badge ${statusBadgeClass(order.status)}`;

  const assetObj = state.assets.find((a) => a.symbol === order.assetSymbol);
  const decimals = assetObj?.decimals ?? 8;
  const assetQty = formatAssetBaseUnits(order.expectedAmount, decimals);

  document.getElementById('chk-ngn-amount').textContent = formatKobo(order.amountNgnKobo);
  document.getElementById('chk-asset-amount').textContent = `${assetQty} ${order.assetSymbol}`;

  const satsEl = document.getElementById('chk-sats-amount');
  const feeEl = document.getElementById('chk-fee-notice');
  const lnBox = document.getElementById('chk-lightning-box');

  if (order.rail === 'LIGHTNING' && swap) {
    satsEl.textContent = `${swap.amountSats} sats (includes ${swap.feeSats} sats swap fee)`;
    satsEl.classList.remove('hidden');
    feeEl.textContent = `Bitcoin Lightning Cross-Chain Swap · ${(Number(order.swapSpreadBps || 40) / 100).toFixed(2)}% routing spread`;
    lnBox.classList.remove('hidden');
    document.getElementById('chk-ln-invoice').value = order.lightningInvoice || '';
  } else {
    satsEl.classList.add('hidden');
    feeEl.textContent = 'Native Fiber Checkout · 0% Collection Fee · Instant Finality';
    lnBox.classList.add('hidden');
  }

  if (data.qrDataUrl) {
    document.getElementById('chk-qr-img').src = data.qrDataUrl;
  }
  document.getElementById('chk-fiber-invoice').value = order.invoiceAddress || '';

  const receiptBox = document.getElementById('chk-paid-receipt');
  const btnFiber = document.getElementById('btn-pay-fiber');
  const btnLn = document.getElementById('btn-pay-lightning');

  if (order.status === 'PAID') {
    receiptBox.innerHTML = `
      <div><strong>Payment Verified &amp; Credited in SQL Ledger</strong></div>
      <div class="mt-sm">Receipt ID: <span class="mono">${escapeHtml(order.id)}</span></div>
      <div>Payment Hash: <span class="mono">${escapeHtml(shortId(order.paymentHash, 12, 10))}</span></div>
      <div>Settled: ${escapeHtml(new Date(order.settledAt || Date.now()).toLocaleString())}</div>
    `;
    receiptBox.classList.remove('hidden');
    btnFiber.classList.add('hidden');
    btnLn.classList.add('hidden');
  } else {
    receiptBox.classList.add('hidden');
    const isPending = order.status === 'PENDING';
    btnFiber.classList.toggle('hidden', !(isPending && order.rail === 'FIBER'));
    btnLn.classList.toggle('hidden', !(isPending && order.rail === 'LIGHTNING'));
  }

  updateCountdowns();
}

async function refreshCustomerWalletStatus() {
  const container = document.getElementById('customer-wallet-balances');
  try {
    const status = await apiJson('/api/customer-wallet/status');
    state.checkout.walletStatus = status;

    const cards = [];
    if (status.fiberPayer) {
      for (const b of status.fiberPayer.balances || []) {
        cards.push(`
          <div class="balance-card">
            <div class="balance-card-title">Fiber Wallet · ${escapeHtml(b.assetSymbol)}</div>
            <div class="balance-card-value">${escapeHtml(b.localBalanceFormatted)} ${escapeHtml(b.assetSymbol)}</div>
            <div class="balance-card-sub mono">${escapeHtml(shortId(status.fiberPayer.pubkey, 10, 6))}</div>
          </div>`);
      }
    }
    if (status.lndCustomer) {
      cards.push(`
        <div class="balance-card">
          <div class="balance-card-title">Bitcoin Lightning Wallet</div>
          <div class="balance-card-value">${escapeHtml(Number(status.lndCustomer.totalLocalBalanceSats || 0).toLocaleString('en-US'))} sats</div>
          <div class="balance-card-sub mono">${escapeHtml(shortId(status.lndCustomer.pubkey, 10, 6))}</div>
        </div>`);
    }

    if (cards.length === 0) {
      container.innerHTML =
        '<div class="balance-card"><div class="hint">Pay directly with any Fiber or Lightning wallet using the invoice above.</div></div>';
    } else {
      container.innerHTML = cards.join('');
    }
  } catch (err) {
    container.innerHTML = `<div class="balance-card"><div class="feedback-err">${escapeHtml(err.message)}</div></div>`;
  }
}

// ============================================================================
// Browser WASM Node (@nervosnetwork/fiber-js@0.11.0-rc2)
// ============================================================================

function updateIsolationBadge() {
  const badge = document.getElementById('wasm-isolation-badge');
  const isolated = Boolean(window.crossOriginIsolated);
  const hasSab = typeof SharedArrayBuffer !== 'undefined';
  if (isolated && hasSab) {
    badge.textContent = 'COOP/COEP · SharedArrayBuffer OK';
    badge.className = 'badge badge-paid';
  } else {
    badge.textContent = 'Missing COOP/COEP Isolation';
    badge.className = 'badge badge-failed';
  }
}

async function runBrowserWasmInspect() {
  const invoice = state.checkout.data?.order?.invoiceAddress;
  if (!invoice) {
    setFeedback('wasm-status-line', 'Load a Fiber/Swap order first to decode its invoice', true);
    return;
  }

  const btn = document.getElementById('btn-wasm-inspect');
  const outEl = document.getElementById('wasm-output');
  btn.disabled = true;
  setFeedback('wasm-status-line', 'Loading /vendor/fiber-js/index.js WASM workers...');

  try {
    if (!window.crossOriginIsolated || typeof SharedArrayBuffer === 'undefined') {
      throw new Error('Browser SharedArrayBuffer unavailable (COOP/COEP headers required)');
    }

    const fiberJs = await import('/vendor/fiber-js/index.js');
    if (!state.wasm.instance) {
      if (!state.wasm.bootPromise) {
        state.wasm.bootPromise = (async () => {
          const instance = new fiberJs.Fiber(4 * 1024 * 1024, 4 * 1024 * 1024);
          const defaultCfg = instance.getDefaultConfig('testnet', 'https://testnet.ckbapp.dev/');
          const minimalCfg = defaultCfg.replace(
            /bootnode_addrs:[\s\S]*?announce_listening_addr:/m,
            'bootnode_addrs: []\n  announce_listening_addr:',
          );
          const keyPair = fiberJs.randomSecretKey();
          await instance.start(minimalCfg, keyPair, undefined, undefined, 'warn', `/fiberpay-wasm-${Date.now()}`);
          state.wasm.instance = instance;
          return instance;
        })();
      }
      await state.wasm.bootPromise;
    }

    setFeedback('wasm-status-line', 'Decoding invoice via WASM parseInvoice()...');
    const parsed = await state.wasm.instance.parseInvoice({ invoice });
    outEl.textContent = JSON.stringify(parsed, null, 2);
    outEl.classList.remove('hidden');
    setFeedback('wasm-status-line', 'WASM Fiber node ready · Invoice decoded locally in browser');
  } catch (err) {
    state.wasm.bootPromise = null;
    setFeedback('wasm-status-line', `WASM error: ${err.message}`, true);
  } finally {
    btn.disabled = false;
  }
}

// ============================================================================
// Screen 5: Unified Ledger & Wallet-Gated Withdrawals
// ============================================================================

function renderWithdrawalWalletGuard() {
  const merchant = getActiveMerchant();
  const guard = document.getElementById('wd-wallet-guard');
  const walletInput = document.getElementById('wd-wallet-address');
  const submitBtn = document.getElementById('btn-wd-submit');
  const bankFields = document.getElementById('wd-bank-fields');

  bankFields.classList.toggle('hidden', state.withdrawal.destinationType !== 'BANK');

  if (!merchant) {
    guard.classList.add('hidden');
    return;
  }

  const connectedWallet = getResolvedConnectedWallet(merchant);
  const needsWallet = !connectedWallet;
  guard.classList.toggle('hidden', !needsWallet);
  if (connectedWallet) {
    walletInput.value = connectedWallet;
  } else {
    walletInput.value = '';
  }

  if (merchant.bankCode && !document.getElementById('wd-bank-code').value) {
    document.getElementById('wd-bank-code').value = merchant.bankCode;
  }
  if (merchant.bankAccountNumber && !document.getElementById('wd-bank-account').value) {
    document.getElementById('wd-bank-account').value = merchant.bankAccountNumber;
  }
  if (merchant.bankAccountName && !document.getElementById('wd-bank-name').value) {
    document.getElementById('wd-bank-name').value = merchant.bankAccountName;
  }

  submitBtn.disabled = false;
}

function renderLedgerView() {
  const hasMerchant = Boolean(getActiveMerchant());
  document.getElementById('ledger-no-merchant').classList.toggle('hidden', hasMerchant);
  document.getElementById('ledger-content').classList.toggle('hidden', !hasMerchant);
  renderWithdrawalWalletGuard();
}

async function refreshLedgerAndBalances() {
  const merchant = getActiveMerchant();
  if (!merchant) return;

  const statusFilter = document.getElementById('orders-status-filter').value;
  const ordersUrl = `/api/orders?merchantId=${encodeURIComponent(merchant.id)}${statusFilter ? `&status=${encodeURIComponent(statusFilter)}` : ''}`;

  const [balRes, wdRes, ordRes] = await Promise.all([
    apiJson(`/api/merchants/${encodeURIComponent(merchant.id)}/balance`),
    apiJson(`/api/withdrawals?merchantId=${encodeURIComponent(merchant.id)}`),
    apiJson(ordersUrl),
  ]);

  state.withdrawal.balances = balRes.balances || [];
  renderBalances(state.withdrawal.balances);
  const wdSelect = document.getElementById('wd-asset-select');
  const currentBal = state.withdrawal.balances.find((b) => b.assetSymbol === wdSelect.value);
  if (!currentBal || BigInt(currentBal.availableBalance || '0') === 0n) {
    const firstFunded = state.withdrawal.balances.find((b) => BigInt(b.availableBalance || '0') > 0n);
    if (firstFunded) {
      wdSelect.value = firstFunded.assetSymbol;
    }
  }
  renderWithdrawalsList(wdRes.withdrawals || []);
  renderOrdersFeed(ordRes.orders || []);
  renderWithdrawalWalletGuard();
}

function renderBalances(balances) {
  const grid = document.getElementById('balances-grid');
  if (!balances.length) {
    grid.innerHTML = '<div class="balance-card"><div class="balance-card-title">No balances yet</div></div>';
    return;
  }
  grid.innerHTML = balances
    .map(
      (b) => `
      <div class="balance-card">
        <div class="balance-card-title">${escapeHtml(b.assetSymbol)} Available</div>
        <div class="balance-card-value">${escapeHtml(b.availableBalanceFormatted)} ${escapeHtml(b.assetSymbol)}</div>
        <div class="balance-card-sub">
          ≈ ${escapeHtml(formatKobo(b.estimatedNgnKobo))} · Credited ${escapeHtml(b.creditedTotalFormatted)} · Withdrawn ${escapeHtml(b.withdrawnTotalFormatted)}
        </div>
      </div>`,
    )
    .join('');
}

function renderWithdrawalsList(withdrawals) {
  const list = document.getElementById('withdrawals-list');
  if (!withdrawals.length) {
    list.innerHTML = '<div class="hint">No withdrawals requested yet.</div>';
    return;
  }
  list.innerHTML = withdrawals
    .map((w) => {
      const assetObj = state.assets.find((a) => a.symbol === w.assetSymbol);
      const decimals = assetObj?.decimals ?? 8;
      const qty = formatAssetBaseUnits(w.amountAsset, decimals);
      const refLine =
        w.destinationType === 'WALLET'
          ? `L1 Tx: ${w.l1TxHash ? shortId(w.l1TxHash, 12, 10) : 'pending'}`
          : `Net ${formatKobo(w.netAmountNgnKobo || '0')} (Stamp Duty ${formatKobo(w.stampDutyNgnKobo)} · VAT ${formatKobo(w.vatNgnKobo)}) · Ref ${w.providerRef || '-'}`;
      return `
        <div class="feed-item">
          <div class="feed-item-top">
            <strong>${escapeHtml(qty)} ${escapeHtml(w.assetSymbol)} → ${escapeHtml(w.destinationType)}</strong>
            <span class="badge ${statusBadgeClass(w.status)}">${escapeHtml(w.status)} · ${escapeHtml(w.executionMode)}</span>
          </div>
          <div class="feed-item-meta">
            <span class="mono">${escapeHtml(refLine)}</span>
            <span>${escapeHtml(new Date(w.createdAt).toLocaleString())}</span>
          </div>
        </div>`;
    })
    .join('');
}

function renderOrdersFeed(orders) {
  const feed = document.getElementById('orders-feed');
  if (!orders.length) {
    feed.innerHTML = '<div class="hint">No orders recorded for this shop yet.</div>';
    return;
  }
  feed.innerHTML = orders
    .map((o) => {
      const assetObj = state.assets.find((a) => a.symbol === o.assetSymbol);
      const decimals = assetObj?.decimals ?? 8;
      const qty = formatAssetBaseUnits(o.expectedAmount, decimals);
      const feeNote = o.rail === 'FIBER' ? '0% fee' : `${(o.swapSpreadBps / 100).toFixed(2)}% swap`;
      return `
        <div class="feed-item">
          <div class="feed-item-top">
            <strong>${escapeHtml(formatKobo(o.amountNgnKobo))} (${escapeHtml(qty)} ${escapeHtml(o.assetSymbol)})</strong>
            <span class="badge ${statusBadgeClass(o.status)}">${escapeHtml(o.status)}</span>
          </div>
          <div class="feed-item-meta">
            <span>${escapeHtml(o.channel)} · ${escapeHtml(o.rail)} · ${escapeHtml(feeNote)}</span>
            <button type="button" class="btn btn-xs btn-secondary btn-open-order" data-order-id="${escapeHtml(o.id)}">
              Checkout →
            </button>
          </div>
        </div>`;
    })
    .join('');
}

async function previewWithdrawalQuote() {
  const merchant = getActiveMerchant();
  if (!merchant) return null;
  const previewBox = document.getElementById('wd-quote-preview');
  const symbol = document.getElementById('wd-asset-select').value;
  const assetObj = state.assets.find((a) => a.symbol === symbol);
  const decimals = assetObj?.decimals ?? 8;
  const humanVal = document.getElementById('wd-amount-input').value;
  const walletInputVal = document.getElementById('wd-wallet-address').value.trim();

  setFeedback('wd-feedback', '');
  try {
    const amountAsset = parseHumanAssetToBaseUnits(humanVal, decimals);
    const quote = await apiJson('/api/withdrawals/quote', {
      method: 'POST',
      body: JSON.stringify({
        merchantId: merchant.id,
        destinationType: state.withdrawal.destinationType,
        assetSymbol: symbol,
        amountAsset,
      }),
    });

    if (quote.destinationType === 'BANK') {
      previewBox.innerHTML = `
        <div class="kv-row"><span>Gross Naira Value</span><strong>${escapeHtml(formatKobo(quote.grossAmountNgnKobo))}</strong></div>
        <div class="kv-row"><span>NRS Circular 2026/21 Stamp Duty (1.5%)</span><strong>-${escapeHtml(formatKobo(quote.stampDutyNgnKobo))}</strong></div>
        <div class="kv-row"><span>VAT (0%)</span><strong>₦0.00</strong></div>
        <div class="kv-row"><span>Net Bank Payout</span><strong>${escapeHtml(formatKobo(quote.netAmountNgnKobo))}</strong></div>
        <div class="kv-row"><span>Off-Ramp Provider</span><strong>${escapeHtml(quote.providerName)} (${escapeHtml(quote.executionMode)})</strong></div>
      `;
    } else {
      previewBox.innerHTML = `
        <div class="kv-row"><span>On-Chain Asset Amount</span><strong>${escapeHtml(quote.amountAssetFormatted)} ${escapeHtml(quote.assetSymbol)}</strong></div>
        <div class="kv-row"><span>Destination Wallet</span><strong class="mono">${escapeHtml(shortId(walletInputVal || getResolvedConnectedWallet(merchant) || 'Not configured', 14, 10))}</strong></div>
        <div class="kv-row"><span>CKB Network / Mode</span><strong>${escapeHtml(quote.network)} · ${escapeHtml(quote.executionMode)}</strong></div>
      `;
    }
    previewBox.classList.remove('hidden');
    return { quote, amountAsset, symbol };
  } catch (err) {
    previewBox.classList.add('hidden');
    setFeedback('wd-feedback', err.message, true);
    return null;
  }
}

// ============================================================================
// Real-time SSE Subscription & Countdown Loop
// ============================================================================

function closeOrderSse() {
  if (state.sseSource) {
    state.sseSource.close();
    state.sseSource = null;
    state.sseOrderId = null;
  }
}

function subscribeOrderSse(orderId) {
  if (!orderId) return;
  if (state.sseSource && state.sseOrderId === orderId) {
    return;
  }
  closeOrderSse();
  const es = new EventSource(`/api/orders/${encodeURIComponent(orderId)}/events`);
  state.sseSource = es;
  state.sseOrderId = orderId;

  es.onmessage = (evt) => {
    try {
      const msg = JSON.parse(evt.data);
      if (msg.type !== 'order_update' || !msg.order) return;
      const incoming = msg.order;

      const prevPosStatus = state.pos.activeOrder?.id === incoming.id ? state.pos.activeOrder.status : null;
      const prevChkStatus =
        state.checkout.data?.order?.id === incoming.id ? state.checkout.data.order.status : null;

      if (state.pos.activeOrder?.id === incoming.id) {
        renderPosActiveOrder({
          ...state.pos.activeOrderMeta,
          order: incoming,
          swapOrder: msg.swapOrder ?? state.pos.activeOrderMeta?.swapOrder ?? null,
        });
      }

      if (state.checkout.data?.order?.id === incoming.id) {
        state.checkout.data = {
          ...state.checkout.data,
          order: incoming,
          swapOrder: msg.swapOrder ?? state.checkout.data.swapOrder ?? null,
        };
        renderCheckoutSheet(state.checkout.data);
      }

      if (
        incoming.status === 'PAID' &&
        ((prevPosStatus && prevPosStatus !== 'PAID') || (prevChkStatus && prevChkStatus !== 'PAID'))
      ) {
        playPaidChime();
        refreshCustomerWalletStatus();
        if (state.auth.user) {
          refreshAuthSession();
        }
        if (state.activeMerchantId === incoming.merchantId) {
          refreshLedgerAndBalances();
        }
      }
    } catch {
      // Ignore malformed SSE frame.
    }
  };
}

function updateCountdowns() {
  const posOrder = state.pos.activeOrder;
  const posEl = document.getElementById('pos-countdown');
  if (posOrder && posEl) {
    posEl.textContent = posOrder.status === 'PENDING' ? formatCountdown(posOrder.expiresAt) : posOrder.status;
  }

  const chkOrder = state.checkout.data?.order;
  const chkEl = document.getElementById('chk-countdown');
  if (chkOrder && chkEl) {
    chkEl.textContent = chkOrder.status === 'PENDING' ? formatCountdown(chkOrder.expiresAt) : chkOrder.status;
  }
}

// ============================================================================
// Event Listeners & Boot
// ============================================================================

function bindEvents() {
  // Tabs & Workspace Switcher
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      switchScreen(btn.dataset.screen);
    });
  });

  document.getElementById('role-switcher').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-view-role]');
    if (!btn) return;
    setViewRole(btn.dataset.viewRole);
    if (btn.dataset.viewRole === 'CUSTOMER') {
      switchScreen('checkout');
    } else if (state.activeMerchantId) {
      switchScreen('links');
    } else {
      switchScreen('onboarding');
    }
  });

  // Network Drawer
  const drawer = document.getElementById('network-drawer');
  const toggleBtn = document.getElementById('btn-network-drawer');
  toggleBtn.addEventListener('click', () => {
    const opening = drawer.classList.contains('hidden');
    drawer.classList.toggle('hidden');
    toggleBtn.setAttribute('aria-expanded', String(opening));
    if (opening) refreshHealthAndNetwork();
  });
  document.getElementById('btn-close-network').addEventListener('click', () => {
    drawer.classList.add('hidden');
    toggleBtn.setAttribute('aria-expanded', 'false');
  });
  document.getElementById('btn-refresh-network').addEventListener('click', refreshHealthAndNetwork);

  document.getElementById('btn-toggle-asset-form').addEventListener('click', () => {
    document.getElementById('whitelist-asset-form').classList.toggle('hidden');
  });

  document.getElementById('whitelist-asset-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    setFeedback('asset-form-feedback', '');
    try {
      const payload = {
        symbol: document.getElementById('asset-symbol').value,
        name: document.getElementById('asset-name').value,
        decimals: Number(document.getElementById('asset-decimals').value),
        typeScript: {
          code_hash: document.getElementById('asset-code-hash').value.trim(),
          hash_type: document.getElementById('asset-hash-type').value,
          args: document.getElementById('asset-args').value.trim(),
        },
      };
      const res = await apiJson('/api/assets', { method: 'POST', body: JSON.stringify(payload) });
      await refreshAssets();
      setFeedback('asset-form-feedback', `Whitelisted ${res.asset.symbol} cleanly`);
      e.target.reset();
    } catch (err) {
      setFeedback('asset-form-feedback', err.message, true);
    }
  });

  // Screen 1: Wallet-First Sign In & Optional Email Auth
  document.getElementById('auth-mode-toggle').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-auth-mode]');
    if (!btn) return;
    const mode = btn.dataset.authMode;
    document.querySelectorAll('#auth-mode-toggle .seg-btn').forEach((b) => {
      b.classList.toggle('active', b === btn);
    });
    document.getElementById('auth-wallet-panel').classList.toggle('hidden', mode !== 'wallet');
    document.getElementById('auth-signup-form').classList.toggle('hidden', mode !== 'signup');
    document.getElementById('auth-login-form').classList.toggle('hidden', mode !== 'login');
  });

  document.getElementById('btn-wallet-signin-open').addEventListener('click', openWalletModal);

  document.getElementById('auth-signup-role').addEventListener('change', (e) => {
    document
      .getElementById('auth-signup-shop-fields')
      .classList.toggle('hidden', e.target.value === 'CUSTOMER');
  });

  document.getElementById('auth-signup-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    setFeedback('auth-signup-feedback', 'Creating account and Store Counter QR...');
    try {
      const role = document.getElementById('auth-signup-role').value;
      const res = await apiJson('/api/auth/signup', {
        method: 'POST',
        body: JSON.stringify({
          email: document.getElementById('auth-signup-email').value.trim(),
          password: document.getElementById('auth-signup-password').value,
          role,
          displayName: document.getElementById('auth-signup-name').value.trim() || null,
          shopName:
            role === 'CUSTOMER'
              ? null
              : document.getElementById('auth-signup-shop-name').value.trim() || null,
          category:
            role === 'CUSTOMER'
              ? null
              : document.getElementById('auth-signup-category').value,
        }),
      });
      saveAuthToken(res.token);
      state.auth.user = res.user;
      await applyGuestWalletIfSignedIn();
      await refreshAuthSession();
      await refreshMerchants();
      if (res.merchant) {
        setActiveMerchant(res.merchant.id);
      }
      renderAuthCard();
      renderWithdrawalWalletGuard();
      renderWalletTopbarPill();
      e.target.reset();
      setFeedback(
        'auth-signup-feedback',
        res.storeQrLink
          ? `Account and open-amount Store QR (${res.storeQrLink.sharePath}) ready`
          : 'Account created cleanly',
      );
    } catch (err) {
      setFeedback('auth-signup-feedback', err.message, true);
    }
  });

  document.getElementById('auth-login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    setFeedback('auth-login-feedback', '');
    try {
      const res = await apiJson('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({
          email: document.getElementById('auth-login-email').value.trim(),
          password: document.getElementById('auth-login-password').value,
        }),
      });
      saveAuthToken(res.token);
      await refreshAuthSession();
      await refreshMerchants();
      if (res.merchants && res.merchants[0]) {
        setActiveMerchant(res.merchants[0].id);
      }
      renderWalletTopbarPill();
      e.target.reset();
    } catch (err) {
      setFeedback('auth-login-feedback', err.message, true);
    }
  });

  document.getElementById('btn-auth-logout').addEventListener('click', async () => {
    await apiJson('/api/auth/logout', { method: 'POST' }).catch(() => {});
    saveAuthToken('');
    state.auth.user = null;
    state.auth.ownedMerchants = [];
    state.auth.recentCustomerOrders = [];
    renderAuthCard();
    renderCustomerHistory();
    renderWithdrawalWalletGuard();
    renderWalletTopbarPill();
  });

  document.getElementById('btn-wallet-modal').addEventListener('click', openWalletModal);
  document.getElementById('btn-close-wallet-modal').addEventListener('click', closeWalletModal);
  document.getElementById('wallet-modal').addEventListener('click', (e) => {
    if (e.target === e.currentTarget) {
      closeWalletModal();
    }
  });

  document.getElementById('wallet-modal-evm-list').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-evm-key]');
    if (!btn) return;
    const providers = getDiscoveredEvmProviders();
    const entry = providers.find((p) => p.key === btn.dataset.evmKey);
    if (!entry) return;
    try {
      await connectEvmWalletEntry(entry);
    } catch (err) {
      setFeedback('wallet-modal-feedback', err.message, true);
    }
  });

  document.getElementById('wallet-modal-ckb-list').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-ckb-key]');
    if (!btn) return;
    const providers = getDetectedCkbProviders();
    const entry = providers.find((p) => p.key === btn.dataset.ckbKey);
    if (!entry) return;
    try {
      await connectInjectedCkbEntry(entry);
    } catch (err) {
      setFeedback('wallet-modal-feedback', err.message, true);
    }
  });

  document.getElementById('wallet-modal-manual-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const addr = document.getElementById('wallet-modal-ckb-input').value.trim();
    if (!addr) return;
    const provider = document.getElementById('wallet-modal-provider-input').value.trim() || 'CKB Wallet';
    setFeedback('wallet-modal-feedback', 'Validating CKB address...');
    try {
      const ckbAddress = await persistConnectedWallet({
        walletAddress: addr,
        walletProvider: provider,
      });
      document.getElementById('wallet-modal-ckb-input').value = '';
      setFeedback('wallet-modal-feedback', `Connected ${shortId(ckbAddress, 14, 10)}`);
      setFeedback('account-wallet-feedback', `Connected ${shortId(ckbAddress, 14, 10)}`);
    } catch (err) {
      setFeedback('wallet-modal-feedback', err.message, true);
    }
  });

  document.getElementById('btn-modal-disconnect-wallet').addEventListener('click', async () => {
    setFeedback('wallet-modal-feedback', 'Disconnecting wallet...');
    try {
      await disconnectConnectedWallet();
      setFeedback('wallet-modal-feedback', 'Wallet disconnected cleanly');
    } catch (err) {
      setFeedback('wallet-modal-feedback', err.message, true);
    }
  });

  document.getElementById('btn-account-connect-wallet').addEventListener('click', openWalletModal);

  document.getElementById('btn-account-disconnect-wallet').addEventListener('click', async () => {
    setFeedback('account-wallet-feedback', 'Disconnecting wallet...');
    try {
      await disconnectConnectedWallet();
      setFeedback('account-wallet-feedback', 'Wallet disconnected cleanly');
    } catch (err) {
      setFeedback('account-wallet-feedback', err.message, true);
    }
  });

  document.getElementById('btn-copy-user-wallet').addEventListener('click', () => {
    if (state.auth.user?.walletAddress) {
      copyText(state.auth.user.walletAddress, 'account-wallet-feedback');
    }
  });

  document.getElementById('connect-external-wallet-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const addr = document.getElementById('external-wallet-input').value.trim();
    if (!addr) return;
    setFeedback('account-wallet-feedback', 'Connecting CKB wallet...');
    try {
      const ckbAddress = await persistConnectedWallet({ walletAddress: addr });
      document.getElementById('external-wallet-input').value = '';
      setFeedback('account-wallet-feedback', `Connected ${shortId(ckbAddress, 14, 10)}`);
    } catch (err) {
      setFeedback('account-wallet-feedback', err.message, true);
    }
  });

  // Screen 1: Shops
  document.getElementById('btn-refresh-merchants').addEventListener('click', refreshMerchants);
  document.getElementById('merchant-select').addEventListener('change', (e) => {
    setActiveMerchant(e.target.value);
  });
  document.getElementById('btn-goto-links').addEventListener('click', () => switchScreen('links'));
  document.getElementById('btn-goto-pos').addEventListener('click', () => switchScreen('pos'));
  document.getElementById('btn-goto-ledger').addEventListener('click', () => switchScreen('ledger'));
  document.getElementById('btn-links-goto-setup').addEventListener('click', () => switchScreen('onboarding'));
  document.getElementById('btn-pos-goto-setup').addEventListener('click', () => switchScreen('onboarding'));
  document.getElementById('btn-ledger-goto-setup').addEventListener('click', () => switchScreen('onboarding'));

  document.getElementById('register-merchant-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    setFeedback('register-merchant-feedback', '');
    try {
      const walletAddress = document.getElementById('reg-wallet-address').value.trim() || null;
      const res = await apiJson('/api/merchants', {
        method: 'POST',
        body: JSON.stringify({
          businessName: document.getElementById('reg-business-name').value.trim(),
          category: document.getElementById('reg-category').value,
          walletAddress,
        }),
      });
      await refreshMerchants();
      setActiveMerchant(res.merchant.id);
      renderWalletTopbarPill();
      e.target.reset();
      setFeedback('register-merchant-feedback', `Created shop ${res.merchant.businessName}`);
    } catch (err) {
      setFeedback('register-merchant-feedback', err.message, true);
    }
  });

  document.getElementById('update-profile-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const active = getActiveMerchant();
    if (!active) return;
    setFeedback('update-profile-feedback', '');
    try {
      const bankCode = document.getElementById('edit-bank-code').value.trim() || null;
      const bankAccountNumber = document.getElementById('edit-bank-account').value.trim() || null;
      const bankAccountName = document.getElementById('edit-bank-name').value.trim() || null;
      const walletAddress = document.getElementById('edit-wallet-address').value.trim() || null;
      const res = await apiJson(`/api/merchants/${encodeURIComponent(active.id)}/payout-profile`, {
        method: 'PATCH',
        body: JSON.stringify({ bankCode, bankAccountNumber, bankAccountName, walletAddress }),
      });
      await refreshMerchants();
      setActiveMerchant(res.merchant.id);
      renderWalletTopbarPill();
      setFeedback('update-profile-feedback', 'Shop payout profile updated');
    } catch (err) {
      setFeedback('update-profile-feedback', err.message, true);
    }
  });

  // Screen 2: Payment Links, Store Counter QR & Store Key
  document.getElementById('btn-refresh-links').addEventListener('click', refreshPaymentLinks);

  document.getElementById('link-amount-mode-toggle').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-amount-mode]');
    if (!btn) return;
    state.linksUi.amountMode = btn.dataset.amountMode === 'FIXED' ? 'FIXED' : 'OPEN';
    document.querySelectorAll('#link-amount-mode-toggle .seg-btn').forEach((b) => {
      b.classList.toggle('active', b === btn);
    });
    document
      .getElementById('link-fixed-amount-field')
      .classList.toggle('hidden', state.linksUi.amountMode !== 'FIXED');
  });

  document.getElementById('btn-create-store-qr').addEventListener('click', async () => {
    const merchant = getActiveMerchant();
    if (!merchant) return;
    setFeedback('store-qr-feedback', 'Creating open-amount Store Counter QR...');
    try {
      const preferredAsset = state.assets.some((a) => a.symbol === 'RUSD')
        ? 'RUSD'
        : state.assets[0]?.symbol || 'CKB';
      await apiJson('/api/payment-links', {
        method: 'POST',
        body: JSON.stringify({
          merchantId: merchant.id,
          title: `${merchant.businessName} Store QR`,
          description: 'Scan and enter the total for your purchase',
          amountNgn: null,
          assetSymbol: preferredAsset,
          defaultRail: 'FIBER',
        }),
      });
      await refreshPaymentLinks();
      setFeedback('store-qr-feedback', 'Open-amount Store Counter QR ready');
    } catch (err) {
      setFeedback('store-qr-feedback', err.message, true);
    }
  });

  document.getElementById('store-qr-preview-box').addEventListener('click', async (e) => {
    const openBtn = e.target.closest('.btn-store-hero-open');
    if (openBtn) {
      const slug = openBtn.dataset.slug;
      window.history.pushState({}, '', `/s/${slug}`);
      switchScreen('checkout', { slug });
      return;
    }
    const copyBtn = e.target.closest('.btn-store-hero-copy');
    if (copyBtn) {
      await copyText(copyBtn.dataset.url, 'store-qr-feedback');
      return;
    }
    const embedBtn = e.target.closest('.btn-store-hero-embed');
    if (embedBtn) {
      const link = state.paymentLinks.find((l) => l.slug === embedBtn.dataset.slug);
      if (link?.embedHtml) {
        await copyText(link.embedHtml, 'store-qr-feedback');
      }
    }
  });

  document.getElementById('create-link-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const merchant = getActiveMerchant();
    if (!merchant) return;
    setFeedback('create-link-feedback', 'Creating payment link & QR...');
    try {
      const rawAmount =
        state.linksUi.amountMode === 'FIXED'
          ? document.getElementById('link-amount-ngn').value.trim()
          : '';
      const res = await apiJson('/api/payment-links', {
        method: 'POST',
        body: JSON.stringify({
          merchantId: merchant.id,
          title: document.getElementById('link-title').value.trim(),
          description: document.getElementById('link-description').value.trim() || null,
          amountNgn: rawAmount || null,
          assetSymbol: document.getElementById('link-asset').value,
          defaultRail: document.getElementById('link-rail').value,
        }),
      });
      e.target.reset();
      state.linksUi.amountMode = 'OPEN';
      document.querySelectorAll('#link-amount-mode-toggle .seg-btn').forEach((b) => {
        b.classList.toggle('active', b.dataset.amountMode === 'OPEN');
      });
      document.getElementById('link-fixed-amount-field').classList.add('hidden');
      await refreshPaymentLinks();
      setFeedback('create-link-feedback', `Created link ${res.sharePath}`);
    } catch (err) {
      setFeedback('create-link-feedback', err.message, true);
    }
  });

  document.getElementById('payment-links-list').addEventListener('click', async (e) => {
    const openBtn = e.target.closest('.btn-open-payment-link');
    if (openBtn) {
      const slug = openBtn.dataset.slug;
      window.history.pushState({}, '', `/s/${slug}`);
      switchScreen('checkout', { slug });
      return;
    }

    const copyUrlBtn = e.target.closest('.btn-copy-share-url');
    if (copyUrlBtn) {
      await copyText(copyUrlBtn.dataset.url, 'create-link-feedback');
      return;
    }

    const copyEmbedBtn = e.target.closest('.btn-copy-embed-html');
    if (copyEmbedBtn) {
      const link = state.paymentLinks.find((l) => l.slug === copyEmbedBtn.dataset.slug);
      if (link?.embedHtml) {
        await copyText(link.embedHtml, 'create-link-feedback');
      }
      return;
    }

    const toggleBtn = e.target.closest('.btn-toggle-link-active');
    if (toggleBtn) {
      const slug = toggleBtn.dataset.slug;
      const isActive = toggleBtn.dataset.active === '1';
      await apiJson(`/api/payment-links/${encodeURIComponent(slug)}`, {
        method: 'PATCH',
        body: JSON.stringify({ active: !isActive }),
      });
      await refreshPaymentLinks();
    }
  });

  document.getElementById('btn-issue-store-key').addEventListener('click', async () => {
    const merchant = getActiveMerchant();
    if (!merchant) return;
    setFeedback('store-key-feedback', '');
    try {
      const res = await apiJson(`/api/merchants/${encodeURIComponent(merchant.id)}/store-key`, {
        method: 'POST',
      });
      state.auth.lastIssuedStoreKey = res.storeKey;
      document.getElementById('store-key-value').textContent = res.storeKey;
      document.getElementById('store-key-display').classList.remove('hidden');
      document.getElementById('btn-copy-store-key').classList.remove('hidden');
      await refreshMerchants();
      setFeedback('store-key-feedback', `Issued new Store API key (${res.storeKeyPrefix}...)`);
    } catch (err) {
      setFeedback('store-key-feedback', err.message, true);
    }
  });

  document.getElementById('btn-copy-store-key').addEventListener('click', () => {
    if (state.auth.lastIssuedStoreKey) {
      copyText(state.auth.lastIssuedStoreKey, 'store-key-feedback');
    }
  });

  // Screen 3: POS
  document.getElementById('btn-pos-open-store-qr').addEventListener('click', async () => {
    const merchant = getActiveMerchant();
    if (!merchant) return;
    if (!state.paymentLinks.some((l) => l.merchantId === merchant.id)) {
      await refreshPaymentLinks().catch(() => {});
    }
    const storeLink = findOpenStoreQrLink();
    const targetSlug = storeLink?.slug || merchant.slug;
    if (targetSlug) {
      window.history.pushState({}, '', `/s/${targetSlug}`);
      switchScreen('checkout', { slug: targetSlug });
    } else {
      switchScreen('links');
    }
  });

  document.getElementById('pos-channel-toggle').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-channel]');
    if (!btn) return;
    state.pos.channel = btn.dataset.channel;
    document.querySelectorAll('#pos-channel-toggle .seg-btn').forEach((b) => {
      b.classList.toggle('active', b === btn);
    });
  });

  document.getElementById('pos-asset-toggle').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-asset]');
    if (!btn) return;
    state.pos.assetSymbol = btn.dataset.asset;
    document.querySelectorAll('#pos-asset-toggle .seg-btn').forEach((b) => {
      b.classList.toggle('active', b === btn);
    });
  });

  document.getElementById('pos-rail-toggle').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-rail]');
    if (!btn) return;
    state.pos.rail = btn.dataset.rail;
    document.querySelectorAll('#pos-rail-toggle .seg-btn').forEach((b) => {
      b.classList.toggle('active', b === btn);
    });
  });

  document.querySelectorAll('#pos-composer .preset-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.pos.amountStr = btn.dataset.preset;
      updatePosAmountReadout();
    });
  });

  document.querySelectorAll('.link-preset-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.getElementById('hosted-link-amount-input').value = btn.dataset.preset;
    });
  });

  document.getElementById('pos-keypad').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-key]');
    if (!btn) return;
    handleKeypadPress(btn.dataset.key);
  });

  document.getElementById('btn-pos-clear').addEventListener('click', () => {
    state.pos.amountStr = '0';
    updatePosAmountReadout();
  });

  document.getElementById('btn-pos-charge').addEventListener('click', async () => {
    const merchant = getActiveMerchant();
    if (!merchant) return;
    setFeedback('pos-feedback', '');
    const btn = document.getElementById('btn-pos-charge');
    btn.disabled = true;
    try {
      const payload = await apiJson('/api/orders', {
        method: 'POST',
        body: JSON.stringify({
          merchantId: merchant.id,
          channel: state.pos.channel,
          amountNgn: state.pos.amountStr,
          assetSymbol: state.pos.assetSymbol,
          rail: state.pos.rail,
        }),
      });
      renderPosActiveOrder(payload);
      subscribeOrderSse(payload.order.id);
    } catch (err) {
      setFeedback('pos-feedback', err.message, true);
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById('btn-copy-pos-link').addEventListener('click', () => {
    copyText(document.getElementById('pos-checkout-url').value, 'pos-feedback');
  });

  document.getElementById('btn-pos-open-checkout').addEventListener('click', () => {
    if (!state.pos.activeOrder) return;
    const orderId = state.pos.activeOrder.id;
    window.history.pushState({}, '', `/pay/${orderId}`);
    switchScreen('checkout', { orderId });
  });

  document.getElementById('btn-pos-verify').addEventListener('click', async () => {
    if (!state.pos.activeOrder) return;
    const res = await apiJson(`/api/orders/${encodeURIComponent(state.pos.activeOrder.id)}/verify`, {
      method: 'POST',
    });
    renderPosActiveOrder({
      ...state.pos.activeOrderMeta,
      order: res.order,
      swapOrder: res.swapOrder ?? state.pos.activeOrderMeta?.swapOrder ?? null,
    });
  });

  document.getElementById('btn-pos-cancel').addEventListener('click', async () => {
    if (!state.pos.activeOrder) return;
    const res = await apiJson(`/api/orders/${encodeURIComponent(state.pos.activeOrder.id)}/cancel`, {
      method: 'POST',
    });
    renderPosActiveOrder({
      ...state.pos.activeOrderMeta,
      order: res.order,
      swapOrder: res.swapOrder ?? state.pos.activeOrderMeta?.swapOrder ?? null,
    });
  });

  document.getElementById('btn-pos-new-charge').addEventListener('click', () => {
    state.pos.activeOrder = null;
    state.pos.activeOrderMeta = null;
    renderPosGuard();
  });

  // Screen 4: Customer Checkout & Hosted Links
  document.getElementById('hosted-link-rail-toggle').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-link-rail]');
    if (!btn) return;
    state.hostedLink.rail = btn.dataset.linkRail;
    document.querySelectorAll('#hosted-link-rail-toggle .seg-btn').forEach((b) => {
      b.classList.toggle('active', b === btn);
    });
  });

  document.getElementById('hosted-link-checkout-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const link = state.hostedLink.data?.paymentLink;
    if (!link) return;
    setFeedback('hosted-link-feedback', 'Generating live payment invoice...');
    const btn = document.getElementById('btn-hosted-link-pay');
    btn.disabled = true;
    try {
      const body = { rail: state.hostedLink.rail };
      if (link.amountNgnKobo === null) {
        body.amountNgn = document.getElementById('hosted-link-amount-input').value.trim();
      }
      const data = await apiJson(`/api/payment-links/${encodeURIComponent(link.slug)}/checkout`, {
        method: 'POST',
        body: JSON.stringify(body),
      });
      state.checkout.orderId = data.order.id;
      state.checkout.data = data;
      renderCheckoutSheet(data);
      subscribeOrderSse(data.order.id);
      await refreshCustomerWalletStatus();
      setFeedback('hosted-link-feedback', 'Invoice ready below — pay with Fiber or Lightning');
    } catch (err) {
      setFeedback('hosted-link-feedback', err.message, true);
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById('checkout-lookup-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const val = document.getElementById('checkout-order-input').value.trim();
    if (!val) return;
    if (/^[0-9a-f-]{36}$/i.test(val)) {
      document.getElementById('link-checkout-card').classList.add('hidden');
      window.history.pushState({}, '', `/pay/${val}`);
      loadCheckoutOrder(val);
    } else {
      window.history.pushState({}, '', `/s/${val.toLowerCase()}`);
      loadHostedPaymentLink(val.toLowerCase());
    }
  });

  document.getElementById('btn-refresh-customer-history').addEventListener('click', refreshAuthSession);
  document.getElementById('customer-orders-list').addEventListener('click', (e) => {
    const btn = e.target.closest('.btn-open-customer-order');
    if (!btn) return;
    const orderId = btn.dataset.orderId;
    if (orderId) {
      window.history.pushState({}, '', `/pay/${orderId}`);
      loadCheckoutOrder(orderId);
    }
  });

  document.getElementById('btn-copy-ln').addEventListener('click', () => {
    copyText(document.getElementById('chk-ln-invoice').value, 'chk-pay-feedback');
  });
  document.getElementById('btn-copy-fiber').addEventListener('click', () => {
    copyText(document.getElementById('chk-fiber-invoice').value, 'chk-pay-feedback');
  });
  document.getElementById('btn-refresh-wallet').addEventListener('click', refreshCustomerWalletStatus);

  document.getElementById('btn-pay-fiber').addEventListener('click', async () => {
    const order = state.checkout.data?.order;
    if (!order) return;
    const btn = document.getElementById('btn-pay-fiber');
    btn.disabled = true;
    setFeedback('chk-pay-feedback', 'Sending real Fiber payment from fiber-payer...');
    try {
      const res = await apiJson('/api/customer-wallet/fiber/pay', {
        method: 'POST',
        body: JSON.stringify({ orderId: order.id }),
      });
      state.checkout.data = { ...state.checkout.data, order: res.order };
      renderCheckoutSheet(state.checkout.data);
      playPaidChime();
      setFeedback('chk-pay-feedback', `Settled (${res.verification.verdict})`);
      await refreshCustomerWalletStatus();
      if (state.auth.user) await refreshAuthSession();
    } catch (err) {
      setFeedback('chk-pay-feedback', err.message, true);
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById('btn-pay-lightning').addEventListener('click', async () => {
    const order = state.checkout.data?.order;
    if (!order) return;
    const btn = document.getElementById('btn-pay-lightning');
    btn.disabled = true;
    setFeedback(
      'chk-pay-feedback',
      'Executing real Lightning hold invoice + atomic Fiber swap settlement...',
    );
    try {
      const res = await apiJson('/api/customer-wallet/lightning/pay', {
        method: 'POST',
        body: JSON.stringify({ orderId: order.id }),
      });
      state.checkout.data = {
        ...state.checkout.data,
        order: res.order,
        swapOrder: res.swapOrder,
      };
      renderCheckoutSheet(state.checkout.data);
      playPaidChime();
      setFeedback('chk-pay-feedback', `Atomic swap settled (${res.verification.verdict})`);
      await refreshCustomerWalletStatus();
      if (state.auth.user) await refreshAuthSession();
    } catch (err) {
      setFeedback('chk-pay-feedback', err.message, true);
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById('btn-wasm-inspect').addEventListener('click', runBrowserWasmInspect);

  // Screen 5: Ledger & Withdrawals
  document.getElementById('btn-refresh-ledger').addEventListener('click', refreshLedgerAndBalances);
  document.getElementById('orders-status-filter').addEventListener('change', refreshLedgerAndBalances);

  document.getElementById('btn-wd-open-wallet-modal').addEventListener('click', openWalletModal);

  document.getElementById('btn-wd-quick-connect').addEventListener('click', async () => {
    const merchant = getActiveMerchant();
    if (!merchant) return;
    const addr = document.getElementById('wd-quick-connect-wallet').value.trim();
    if (!addr) {
      setFeedback('wd-connect-feedback', 'Enter a CKB wallet address', true);
      return;
    }
    setFeedback('wd-connect-feedback', 'Connecting CKB wallet...');
    try {
      await persistConnectedWallet({ walletAddress: addr });
      document.getElementById('wd-quick-connect-wallet').value = '';
      setFeedback('wd-connect-feedback', 'Wallet connected cleanly');
    } catch (err) {
      setFeedback('wd-connect-feedback', err.message, true);
    }
  });

  document.getElementById('wd-dest-toggle').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-dest]');
    if (!btn) return;
    state.withdrawal.destinationType = btn.dataset.dest;
    document.querySelectorAll('#wd-dest-toggle .seg-btn').forEach((b) => {
      b.classList.toggle('active', b === btn);
    });
    document.getElementById('wd-quote-preview').classList.add('hidden');
    renderWithdrawalWalletGuard();
  });

  document.getElementById('btn-wd-max').addEventListener('click', () => {
    const symbol = document.getElementById('wd-asset-select').value;
    const found = state.withdrawal.balances.find((b) => b.assetSymbol === symbol);
    if (found && BigInt(found.availableBalance || '0') > 0n) {
      document.getElementById('wd-amount-input').value = found.availableBalanceFormatted;
      setFeedback('wd-feedback', '');
    } else {
      setFeedback('wd-feedback', `No available ${symbol} balance to withdraw`, true);
    }
  });

  document.getElementById('btn-wd-preview').addEventListener('click', previewWithdrawalQuote);

  document.getElementById('withdrawal-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const merchant = getActiveMerchant();
    if (!merchant) return;
    const submitBtn = document.getElementById('btn-wd-submit');
    submitBtn.disabled = true;
    setFeedback('wd-feedback', 'Processing withdrawal...');
    try {
      const symbol = document.getElementById('wd-asset-select').value;
      const assetObj = state.assets.find((a) => a.symbol === symbol);
      const decimals = assetObj?.decimals ?? 8;
      const amountAsset = parseHumanAssetToBaseUnits(
        document.getElementById('wd-amount-input').value,
        decimals,
      );
      const walletAddress = document.getElementById('wd-wallet-address').value.trim() || null;
      const payload = {
        merchantId: merchant.id,
        destinationType: state.withdrawal.destinationType,
        assetSymbol: symbol,
        amountAsset,
        walletAddress,
      };
      if (state.withdrawal.destinationType === 'BANK') {
        payload.bankCode = document.getElementById('wd-bank-code').value.trim() || null;
        payload.bankAccountNumber = document.getElementById('wd-bank-account').value.trim() || null;
        payload.bankAccountName = document.getElementById('wd-bank-name').value.trim() || null;
      }

      const res = await apiJson('/api/withdrawals', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      const w = res.withdrawal;
      const msg =
        w.destinationType === 'WALLET'
          ? `L1 payout ${w.status} (${w.executionMode}) tx=${w.l1TxHash}`
          : `Bank payout ${w.status} (${w.executionMode}) net=${formatKobo(w.netAmountNgnKobo)} ref=${w.providerRef}`;
      setFeedback('wd-feedback', msg);
      await refreshLedgerAndBalances();
    } catch (err) {
      setFeedback('wd-feedback', err.message, true);
    } finally {
      submitBtn.disabled = false;
    }
  });

  document.getElementById('orders-feed').addEventListener('click', (e) => {
    const btn = e.target.closest('.btn-open-order');
    if (!btn) return;
    const orderId = btn.dataset.orderId;
    if (orderId) {
      window.history.pushState({}, '', `/pay/${orderId}`);
      switchScreen('checkout', { orderId });
    }
  });
}

async function boot() {
  if (window.location.protocol === 'file:') {
    document.getElementById('file-protocol-warning').classList.remove('hidden');
  }

  setupWalletDiscovery();
  bindEvents();
  setViewRole(state.viewRole);
  updateIsolationBadge();
  updatePosAmountReadout();
  renderWalletTopbarPill();

  await Promise.all([
    refreshHealthAndNetwork(),
    refreshAssets(),
    refreshBanks(),
    refreshAuthSession(),
    refreshMerchants(),
  ]);

  state.countdownTimer = setInterval(updateCountdowns, 1000);

  const payMatch = /^\/pay\/([0-9a-f-]{36})$/i.exec(window.location.pathname);
  const storeMatch = /^\/s\/([a-z0-9][a-z0-9-]{2,63})$/i.exec(window.location.pathname);
  const linkMatch = /^\/link\/([a-z0-9][a-z0-9-]{2,63})$/i.exec(window.location.pathname);
  const slugMatch = storeMatch || linkMatch;
  if (slugMatch) {
    switchScreen('checkout', { slug: slugMatch[1].toLowerCase() });
  } else if (payMatch) {
    switchScreen('checkout', { orderId: payMatch[1] });
  } else {
    renderLinksGuard();
    renderPosGuard();
    renderLedgerView();
  }
}

boot().catch((err) => {
  console.error('[FiberPay UI boot error]', err);
});
