# @fiberpay/web

Web app for FiberPay (companies paying freelancers): landing page, wallet sign-up / login, and dashboard.
Plain HTML/CSS/ES modules, no build step. `server.mjs` serves `public/` and serves its own checkout page for `/s/*`, `/link/*` and `/pay/*`, and proxies REST + SSE (`/api/*`) and printable QR cards (`/print/*`) to the FiberPay API. It keeps the browser's Host header so payment links and wallet sign-in messages show this site's origin.

```bash
# API first (see root README), then:
bun packages/web/server.mjs             # http://localhost:5173  (or: cd packages/web && bun run dev)
FIBERPAY_API_URL=https://pay.example.com PORT=8080 bun packages/web/server.mjs
```

## Layout

| Path | What |
| --- | --- |
| `public/index.html` | Landing page (hydrates live Fiber/Lightning/NRS fee copy from `GET /api/v1/rates`) |
| `public/signup.html` | 3-step sign-up: company (`CUSTOMER`), freelancer (`MERCHANT`), or both (`BOTH`) → wallet → signed challenge |
| `public/login.html` | Wallet sign-in |
| `public/dashboard.html` + `js/dashboard.js` | Signed-in app with two workspaces on one wallet, defaulted by user role and switched from the sidebar: Paying freelancers (instant first paint from `/api/auth/me`, payments sent, freelancers paid) and Getting paid (links with asset column, payments in with `PENDING` order cancel, balances, withdrawals, filterable ledger, payout details, Receive assets + Admin UDT registration, Developers/Store API key panel, and live Fiber hub channels from `/api/fiber/status`). All tables support **Load more** pagination. `js/payouts.js` holds the withdraw drawer (dynamic stamp duty from `/api/v1/rates`) and payout-details form; `js/sheet.js` the shared drawer; `js/link-form.js` the create/edit payment-link drawer (dynamic `/api/assets`, preferred default asset, custom `slug` preview, `successUrl`, and copyable `embedHtml`) |
| `public/pay.html` + `js/pay.js` | Customer checkout: payment link → amount and rail (live fee copy from `/api/v1/rates`) → idempotent checkout (`Idempotency-Key`) → invoice QR with live SSE status (`GET /api/orders/:id/events`) + verification log & anomaly alerts → receipt with safe `successUrl` redirect countdown. Signed-in payers are recorded under Paying freelancers |
| `public/js/api.js` | Thin REST client (custom headers support, session storage, cached `getRates()` + `fmtBpsPct()`) |
| `public/css/tokens.css` | Design tokens (blue corporate palette, type, spacing, radius, motion) |
| `public/css/base.css` | Shared components: buttons, tags, badges, inputs, cards, media, toasts, reveal and page transitions |
| `public/js/wallet.js` | EIP-6963 + CKB wallet discovery and the `/api/auth/challenge` → sign → `/api/auth/wallet-login` flow (with role mapping) |
| `public/js/motion.js` | Scroll reveal, split-word headlines, count-ups, ripples, toasts, page-transition fallback |

## Images

All photos are loaded from Unsplash (free to use under the [Unsplash License](https://unsplash.com/license)) via `images.unsplash.com` with crop parameters, so nothing is stored in the repo. To swap one, replace the photo ID in the page. To use your own files instead, put them in `public/assets/img/` and point the `src` at them; [IMAGE_PROMPTS.md](IMAGE_PROMPTS.md) has generation prompts.

| Where | Unsplash photo ID |
| --- | --- |
| Landing hero tile | `1612299273045-362a39972259` |
| Landing "How it works" | `1653566031535-bcf33e1c2893` |
| Sign-up side panel | `1604933762021-54a5858c9832` |
| Login side panel | `1642929456654-f4540e3e2a85` |
| Hero avatar stack | `1602058746304-2aeebbef0462`, `1542276677-0aab41a6190f`, `1520451644838-906a72aa7c86`, `1770419252442-1485fd76cdb2` |
