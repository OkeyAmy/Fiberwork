// Zero-dependency static server for the FiberPay web app.
// Serves ./public with clean URLs, serves the checkout page for /s, /pay and /link,
// and proxies the API (REST, SSE and the printable /print QR cards) to the FiberPay API.
//
//   PORT=5173 FIBERPAY_API_URL=http://127.0.0.1:3001 bun server.mjs

import { createReadStream, existsSync, statSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');
const port = Number(process.env.PORT || 5173);
const apiBase = new URL(process.env.FIBERPAY_API_URL || 'http://127.0.0.1:3001');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

// Clean routes -> html files
const ROUTES = {
  '/': 'index.html',
  '/signup': 'signup.html',
  '/login': 'login.html',
  '/dashboard': 'dashboard.html',
};

// Customer checkout: /s/<slug> and /link/<slug> (payment links), /pay/<orderId> (an invoice).
const CHECKOUT_RE = /^\/(?:s|link|pay)(?:\/[^/]*)?\/?$/;

// Paths owned by the API: REST + SSE and printable QR cards.
const API_PREFIXES = ['/api/', '/print/'];

function isApiPath(url = '/') {
  const pathname = url.split('?', 1)[0];
  return API_PREFIXES.some((p) => pathname.startsWith(p));
}

function proxyApi(req, res) {
  const target = new URL(req.url, apiBase);
  const client = target.protocol === 'https:' ? https : http;
  // Keep the browser's Host so the API builds links and sign-in messages for this site's origin.
  const headers = { ...req.headers, 'x-forwarded-proto': 'http' };
  delete headers.origin; // same-origin from the API's point of view
  const upstream = client.request(
    target,
    { method: req.method, headers },
    (up) => {
      res.writeHead(up.statusCode || 502, up.headers);
      up.pipe(res);
    },
  );
  upstream.on('error', () => {
    if (!res.headersSent) {
      res.writeHead(502, { 'content-type': 'application/json' });
    }
    res.end(JSON.stringify({ error: 'API_UNREACHABLE', message: `FiberPay API not reachable at ${apiBase.origin}` }));
  });
  req.pipe(upstream);
}

function serveStatic(req, res) {
  const pathname = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  const rel = CHECKOUT_RE.test(pathname) ? 'pay.html' : (ROUTES[pathname.replace(/\/+$/, '') || '/'] ?? pathname.slice(1));
  const file = path.normalize(path.join(root, rel));
  if (!file.startsWith(root) || !existsSync(file) || !statSync(file).isFile()) {
    res.writeHead(404, { 'content-type': 'text/html; charset=utf-8' });
    createReadStream(path.join(root, 'index.html')).pipe(res);
    return;
  }
  const ext = path.extname(file).toLowerCase();
  res.writeHead(200, {
    'content-type': MIME[ext] || 'application/octet-stream',
    'cache-control': 'no-cache',
  });
  createReadStream(file).pipe(res);
}

http
  .createServer((req, res) => {
    if (isApiPath(req.url)) {
      proxyApi(req, res);
      return;
    }
    serveStatic(req, res);
  })
  .listen(port, () => {
    console.log(`FiberPay web  → http://localhost:${port}`);
    console.log(`API proxy     → ${apiBase.origin}`);
  });
