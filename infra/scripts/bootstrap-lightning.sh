#!/usr/bin/env bash
set -euo pipefail

BITCOIND_CONTAINER="${BITCOIND_CONTAINER:-infra-bitcoind-1}"
LND_HUB_CONTAINER="${LND_HUB_CONTAINER:-infra-lnd-hub-1}"
LND_HUB_URL="${LND_REST_URL:-http://127.0.0.1:18080}"
LND_CUST_URL="${LND_CUSTOMER_REST_URL:-http://127.0.0.1:18082}"
STATE_FILE="${DEVNET_STATE_FILE:-infra/devnet-state.json}"

exec python3 - "$BITCOIND_CONTAINER" "$LND_HUB_CONTAINER" "$LND_HUB_URL" "$LND_CUST_URL" "$STATE_FILE" <<'PY'
import base64
import hashlib
import json
import os
import secrets
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request

BITCOIND_CTR, LND_HUB_CTR, HUB_URL, CUST_URL, STATE_FILE = sys.argv[1:6]


def btc_cli(*args: str) -> str:
    cmd = [
        "docker", "exec", BITCOIND_CTR,
        "bitcoin-cli", "-regtest", "-rpcuser=btc", "-rpcpassword=btc",
        *args,
    ]
    res = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if res.returncode != 0:
        raise RuntimeError(f"bitcoin-cli {' '.join(args)} failed: {res.stderr.strip()}")
    return res.stdout.strip()


def lnd_http(base_url: str, method: str, path: str, body: dict | None = None, timeout: int = 30):
    url = f"{base_url.rstrip('/')}{path}"
    data = json.dumps(body).encode("utf-8") if body is not None else None
    headers = {"content-type": "application/json"} if data is not None else {}
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8").strip()
            return json.loads(raw) if raw else {}
    except urllib.error.HTTPError as exc:
        err_body = exc.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"LND {method} {url} HTTP {exc.code}: {err_body}") from exc


def ensure_btc_wallet() -> str:
    loaded = json.loads(btc_cli("listwallets"))
    if "devnet" not in loaded:
        try:
            btc_cli("-named", "createwallet", "wallet_name=devnet", "descriptors=true")
        except RuntimeError:
            btc_cli("loadwallet", "devnet")
    return btc_cli("-rpcwallet=devnet", "getnewaddress")


def mine_btc(blocks: int, addr: str) -> None:
    btc_cli("-rpcwallet=devnet", "generatetoaddress", str(blocks), addr)


def wait_lnd_synced(base_url: str, label: str, min_height: int) -> dict:
    for _ in range(40):
        info = lnd_http(base_url, "GET", "/v1/getinfo")
        if info.get("synced_to_chain") and int(info.get("block_height", 0)) >= min_height:
            return info
        time.sleep(0.5)
    raise RuntimeError(f"{label} failed to sync to block_height >= {min_height}")


# 1. Ensure bitcoind regtest has >= 105 mature blocks
miner_addr = ensure_btc_wallet()
height = int(btc_cli("getblockcount"))
if height < 105:
    needed = 105 - height
    print(f"[lnd] Mining {needed} initial regtest blocks...")
    mine_btc(needed, miner_addr)
    height = int(btc_cli("getblockcount"))

hub_info = wait_lnd_synced(HUB_URL, "lnd-hub", height)
cust_info = wait_lnd_synced(CUST_URL, "lnd-customer", height)

# 2. Fund lnd-hub and lnd-customer with 5 BTC each if needed
hub_bal = int(lnd_http(HUB_URL, "GET", "/v1/balance/blockchain").get("confirmed_balance", "0"))
cust_bal = int(lnd_http(CUST_URL, "GET", "/v1/balance/blockchain").get("confirmed_balance", "0"))

if hub_bal < 100_000_000 or cust_bal < 100_000_000:
    if hub_bal < 100_000_000:
        addr_h = lnd_http(HUB_URL, "GET", "/v1/newaddress")["address"]
        tx_h = btc_cli("-rpcwallet=devnet", "sendtoaddress", addr_h, "5")
        print(f"[lnd] Funded lnd-hub 5 BTC tx={tx_h}")
    if cust_bal < 100_000_000:
        addr_c = lnd_http(CUST_URL, "GET", "/v1/newaddress")["address"]
        tx_c = btc_cli("-rpcwallet=devnet", "sendtoaddress", addr_c, "5")
        print(f"[lnd] Funded lnd-customer 5 BTC tx={tx_c}")
    mine_btc(6, miner_addr)
    height = int(btc_cli("getblockcount"))
    hub_info = wait_lnd_synced(HUB_URL, "lnd-hub", height)
    cust_info = wait_lnd_synced(CUST_URL, "lnd-customer", height)

# 3. Connect lnd-customer -> lnd-hub
hub_pubkey = hub_info["identity_pubkey"]
cust_pubkey = cust_info["identity_pubkey"]
hub_ip = subprocess.check_output(
    ["docker", "inspect", LND_HUB_CTR, "--format", "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}"],
    text=True,
).strip()

peers = lnd_http(CUST_URL, "GET", "/v1/peers").get("peers", [])
if not any(p.get("pub_key") == hub_pubkey for p in peers):
    try:
        lnd_http(CUST_URL, "POST", "/v1/peers", {
            "addr": {"pubkey": hub_pubkey, "host": f"{hub_ip}:9735"},
            "perm": True,
        })
        print(f"[lnd] Connected lnd-customer -> lnd-hub ({hub_ip}:9735)")
    except RuntimeError as exc:
        if "already connected" not in str(exc).lower():
            raise

# 4. Open 5_000_000 sat channel lnd-customer -> lnd-hub if none active
chans = lnd_http(CUST_URL, "GET", "/v1/channels").get("channels", [])
active_chan = next((c for c in chans if c.get("remote_pubkey") == hub_pubkey and c.get("active")), None)

if not active_chan:
    pending = lnd_http(CUST_URL, "GET", "/v1/channels/pending").get("pending_open_channels", [])
    if not pending:
        open_res = lnd_http(CUST_URL, "POST", "/v1/channels", {
            "node_pubkey_string": hub_pubkey,
            "local_funding_amount": "5000000",
        })
        print(f"[lnd] Opened 5,000,000 sat channel: {json.dumps(open_res)}")
    for _ in range(12):
        mine_btc(6, miner_addr)
        height = int(btc_cli("getblockcount"))
        wait_lnd_synced(HUB_URL, "lnd-hub", height)
        wait_lnd_synced(CUST_URL, "lnd-customer", height)
        time.sleep(0.6)
        chans = lnd_http(CUST_URL, "GET", "/v1/channels").get("channels", [])
        active_chan = next((c for c in chans if c.get("remote_pubkey") == hub_pubkey and c.get("active")), None)
        if active_chan:
            break

if not active_chan:
    raise RuntimeError("LND channel failed to become active")

chan_point = active_chan["channel_point"]
chan_cap = active_chan["capacity"]
print(f"[lnd] Active LND channel: point={chan_point} capacity={chan_cap} sats")

# 5. Verify REAL BOLT11 hold invoice (/v2/invoices/hodl -> pay -> ACCEPTED -> /v2/invoices/settle -> SETTLED)
preimage = secrets.token_bytes(32)
r_hash = hashlib.sha256(preimage).digest()
preimage_b64 = base64.b64encode(preimage).decode("ascii")
r_hash_b64 = base64.b64encode(r_hash).decode("ascii")
r_hash_hex = r_hash.hex()

hodl = lnd_http(HUB_URL, "POST", "/v2/invoices/hodl", {
    "hash": r_hash_b64,
    "value": "10000",
    "memo": "FiberPay regtest hold invoice verification",
    "expiry": "600",
})
bolt11 = hodl["payment_request"]

pay_errors: list[str] = []
pay_result: list[str] = []


def pay_worker():
    try:
        url = f"{CUST_URL.rstrip('/')}/v2/router/send"
        data = json.dumps({"payment_request": bolt11, "timeout_seconds": 30}).encode("utf-8")
        req = urllib.request.Request(url, data=data, headers={"content-type": "application/json"}, method="POST")
        with urllib.request.urlopen(req, timeout=35) as resp:
            pay_result.append(resp.read().decode("utf-8"))
    except Exception as exc:  # noqa: BLE001
        pay_errors.append(str(exc))


t = threading.Thread(target=pay_worker, daemon=True)
t.start()

inv_state = None
for _ in range(40):
    inv = lnd_http(HUB_URL, "GET", f"/v1/invoice/{r_hash_hex}")
    inv_state = inv.get("state")
    if inv_state == "ACCEPTED":
        break
    time.sleep(0.25)

if inv_state != "ACCEPTED":
    raise RuntimeError(f"Expected hold invoice state ACCEPTED before settle, got {inv_state}; pay_errors={pay_errors}")

lnd_http(HUB_URL, "POST", "/v2/invoices/settle", {"preimage": preimage_b64})

final_state = None
for _ in range(40):
    inv = lnd_http(HUB_URL, "GET", f"/v1/invoice/{r_hash_hex}")
    final_state = inv.get("state")
    if final_state == "SETTLED":
        break
    time.sleep(0.25)

t.join(timeout=10)
if pay_errors:
    raise RuntimeError(f"LND customer payment failed: {pay_errors}")
if final_state != "SETTLED":
    raise RuntimeError(f"Expected hold invoice state SETTLED after settle, got {final_state}")

print(f"[lnd] Verified hold invoice ACCEPTED -> SETTLED! payment_hash=0x{r_hash_hex}")

# 6. Merge lightning block into infra/devnet-state.json
state = {}
if os.path.exists(STATE_FILE):
    with open(STATE_FILE, "r", encoding="utf-8") as fh:
        state = json.load(fh)

state["lightning"] = {
    "network": "regtest",
    "bitcoind_blocks": height,
    "lnd_hub_url": HUB_URL,
    "lnd_hub_pubkey": hub_pubkey,
    "lnd_customer_url": CUST_URL,
    "lnd_customer_pubkey": cust_pubkey,
    "lnd_channel_point": chan_point,
    "lnd_channel_capacity_sat": int(chan_cap),
    "hold_invoice_test": {
        "payment_hash": f"0x{r_hash_hex}",
        "state_before_settle": "ACCEPTED",
        "state_after_settle": final_state,
        "amount_sat": 10000,
    },
}

os.makedirs(os.path.dirname(STATE_FILE), exist_ok=True)
with open(STATE_FILE, "w", encoding="utf-8") as fh:
    json.dump(state, fh, indent=2)
    fh.write("\n")

print(f"[lnd] Updated {STATE_FILE}")
PY
