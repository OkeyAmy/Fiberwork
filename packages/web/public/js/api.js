// Thin client for the FiberPay REST API (proxied same-origin by server.mjs).

const TOKEN_KEY = 'fiberpay.web.session';
const MERCHANT_KEY = 'fiberpay.web.merchant';

export class ApiError extends Error {
  constructor(message, status, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const session = {
  get token() {
    return localStorage.getItem(TOKEN_KEY) || '';
  },
  set token(value) {
    if (value) localStorage.setItem(TOKEN_KEY, value);
    else localStorage.removeItem(TOKEN_KEY);
  },
  get merchantId() {
    return localStorage.getItem(MERCHANT_KEY) || '';
  },
  set merchantId(value) {
    if (value) localStorage.setItem(MERCHANT_KEY, value);
    else localStorage.removeItem(MERCHANT_KEY);
  },
  clear() {
    this.token = '';
    this.merchantId = '';
  },
};

export async function api(path, { method = 'GET', body, auth = true, headers: extraHeaders } = {}) {
  const headers = { accept: 'application/json', ...(extraHeaders || {}) };
  if (body !== undefined && !headers['content-type']) headers['content-type'] = 'application/json';
  if (auth && session.token && !headers.authorization) headers.authorization = `Bearer ${session.token}`;

  let res;
  try {
    res = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  } catch {
    throw new ApiError('Network error — is the FiberPay API running?', 0, 'NETWORK');
  }
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { message: text };
  }
  if (!res.ok) {
    throw new ApiError(data?.message || data?.error || `Request failed (${res.status})`, res.status, data?.error);
  }
  return data;
}

// Stored as the payee profile's `category` (free text, max 80 chars).
export const WORK_CATEGORIES = [
  'Design',
  'Development',
  'Writing & Content',
  'Marketing',
  'Video & Photo',
  'Consulting',
  'Other Services',
];

let ratesPromise = null;
export function getRates({ refresh = false } = {}) {
  if (!ratesPromise || refresh) {
    ratesPromise = api('/api/v1/rates', { auth: false }).catch(() => null);
  }
  return ratesPromise;
}

export function fmtBpsPct(bps, fallback = '0') {
  const n = Number(bps);
  if (!Number.isFinite(n)) return `${fallback}%`;
  const pct = n / 100;
  return `${Number.isInteger(pct) ? pct : Number(pct.toFixed(2))}%`;
}
