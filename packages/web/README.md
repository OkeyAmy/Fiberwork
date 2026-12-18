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
| `public/index.html` | Landing page |
| `public/signup.html` | 3-step sign-up: company or freelancer (name + category) → wallet → signed challenge |
| `public/login.html` | Wallet sign-in |
| `public/dashboard.html` + `js/dashboard.js` | Signed-in app with two workspaces on one wallet, switched from the sidebar: Paying freelancers (payments sent, freelancers paid) and Getting paid (links, payments in, balances, withdrawals, payout details). `js/payouts.js` holds the withdraw drawer and payout-details form; `js/sheet.js` the shared drawer. `js/link-form.js` is the create-payment-link drawer (`POST /api/payment-links`, then share URL + QR). A wallet with a payee profile sees the freelancer view; one without sees the company view |
| `public/pay.html` + `js/pay.js` | Customer checkout: payment link → amount and rail → invoice QR with live status (SSE) → receipt. Signed-in payers are recorded under Paying freelancers |
| `public/css/tokens.css` | Design tokens (blue corporate palette, type, spacing, radius, motion) |
| `public/css/base.css` | Shared components: buttons, tags, badges, inputs, cards, media, toasts, reveal and page transitions |
| `public/js/wallet.js` | EIP-6963 + CKB wallet discovery and the `/api/auth/challenge` → sign → `/api/auth/wallet-login` flow |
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
