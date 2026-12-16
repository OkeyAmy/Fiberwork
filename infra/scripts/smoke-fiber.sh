#!/usr/bin/env bash
set -euo pipefail

FIBER_RPC_URL="${FIBER_RPC_URL:-http://127.0.0.1:8227}"
FIBER_RPC_TOKEN="${FIBER_RPC_TOKEN:-}"
FIBER_CURRENCY="${FIBER_CURRENCY:-}"
DEVNET_STATE_FILE="${DEVNET_STATE_FILE:-infra/devnet-state.json}"

exec python3 - "$FIBER_RPC_URL" "$FIBER_RPC_TOKEN" "$FIBER_CURRENCY" "$DEVNET_STATE_FILE" <<'PY'
import json
import os
import secrets
import sys
import urllib.error
import urllib.request

RPC_URL, RPC_TOKEN, CURRENCY_OVERRIDE, STATE_FILE = sys.argv[1:5]

MAINNET_HASH = "0x92b197aa1fba0f63633922c61c92375c9c074a93e85963554f5499fe1450d0e5"
TESTNET_HASH = "0x10639e0895502b5688a6be8cf69460d76541bfa4821629d86d62ba0aae3f9606"

TESTNET_RUSD_SCRIPT = {
    "code_hash": "0x1142755a044bf2ee358cba9f2da187ce928c91cd4dc8692ded0337efa677d21a",
    "hash_type": "type",
    "args": "0x878fcc6f1f08d48e87bb1c3b3d5083f23f8a39c5d5c764f253b55b998526439b",
}
TESTNET_RUSD_MOLECULE_HEX = (
    "0x55000000100000003000000031000000"
    "1142755a044bf2ee358cba9f2da187ce928c91cd4dc8692ded0337efa677d21a"
    "0120000000"
    "878fcc6f1f08d48e87bb1c3b3d5083f23f8a39c5d5c764f253b55b998526439b"
)

req_id = 0


def rpc(method: str, params: list):
    global req_id
    req_id += 1
    payload = json.dumps({
        "jsonrpc": "2.0",
        "id": req_id,
        "method": method,
        "params": params,
    }).encode("utf-8")
    headers = {"content-type": "application/json"}
    if RPC_TOKEN:
        headers["authorization"] = f"Bearer {RPC_TOKEN}"
    req = urllib.request.Request(RPC_URL, data=payload, headers=headers, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            body = json.loads(resp.read().decode("utf-8"))
    except urllib.error.URLError as exc:
        raise RuntimeError(f"RPC {method} transport error: {exc}") from exc
    if "error" in body and body["error"] is not None:
        raise RuntimeError(f"RPC {method} error: {json.dumps(body['error'])}")
    return body["result"]


def extract_udt_script_attr(parsed_invoice_result: dict):
    attrs = parsed_invoice_result["invoice"]["data"]["attrs"]
    for attr in attrs:
        if isinstance(attr, dict):
            if "udt_script" in attr:
                return attr["udt_script"]
            if "UdtScript" in attr:
                return attr["UdtScript"]
    return None


node_info = rpc("node_info", [])
assert node_info.get("version") == "0.11.0-rc2", f"Unexpected version: {node_info.get('version')}"

chain_hash = node_info.get("chain_hash")
if CURRENCY_OVERRIDE:
    currency = CURRENCY_OVERRIDE
elif chain_hash == MAINNET_HASH:
    currency = "Fibb"
elif chain_hash == TESTNET_HASH:
    currency = "Fibt"
else:
    currency = "Fibd"

rusd_script = TESTNET_RUSD_SCRIPT
expected_rusd_mol = TESTNET_RUSD_MOLECULE_HEX
if chain_hash not in (MAINNET_HASH, TESTNET_HASH) and os.path.exists(STATE_FILE):
    with open(STATE_FILE, "r", encoding="utf-8") as fh:
        state = json.load(fh)
    if state.get("rusd", {}).get("type_script"):
        rusd_script = state["rusd"]["type_script"]
        expected_rusd_mol = state["rusd"]["type_script_molecule_hex"]

ckb_preimage = "0x" + secrets.token_hex(32)
ckb_new = rpc("new_invoice", [{
    "amount": "0x2540be400",
    "description": "FiberPay CKB smoke invoice",
    "currency": currency,
    "payment_preimage": ckb_preimage,
    "expiry": "0x384",
    "hash_algorithm": "sha256",
    "allow_mpp": True,
    "allow_trampoline_routing": True,
}])
ckb_hash = ckb_new["invoice"]["data"]["payment_hash"]
ckb_get = rpc("get_invoice", [{"payment_hash": ckb_hash}])
ckb_parse = rpc("parse_invoice", [{"invoice": ckb_new["invoice_address"]}])
assert extract_udt_script_attr(ckb_parse) is None, "CKB invoice unexpectedly contained UdtScript"
ckb_cancel = rpc("cancel_invoice", [{"payment_hash": ckb_hash}])
assert ckb_cancel.get("status") == "Cancelled", f"CKB cancel status={ckb_cancel.get('status')}"

rusd_preimage = "0x" + secrets.token_hex(32)
rusd_new = rpc("new_invoice", [{
    "amount": "0x5f5e100",
    "description": "FiberPay RUSD smoke invoice",
    "currency": currency,
    "payment_preimage": rusd_preimage,
    "expiry": "0x384",
    "udt_type_script": rusd_script,
    "hash_algorithm": "sha256",
    "allow_mpp": True,
    "allow_trampoline_routing": True,
}])
rusd_hash = rusd_new["invoice"]["data"]["payment_hash"]
rusd_get = rpc("get_invoice", [{"payment_hash": rusd_hash}])
rusd_parse = rpc("parse_invoice", [{"invoice": rusd_new["invoice_address"]}])
observed_rusd_mol = extract_udt_script_attr(rusd_parse)
assert observed_rusd_mol == expected_rusd_mol, (
    f"RUSD UdtScript Molecule mismatch: got {observed_rusd_mol}, expected {expected_rusd_mol}"
)
rusd_cancel = rpc("cancel_invoice", [{"payment_hash": rusd_hash}])
assert rusd_cancel.get("status") == "Cancelled", f"RUSD cancel status={rusd_cancel.get('status')}"

report = {
    "rpc_url": RPC_URL,
    "currency": currency,
    "node_info": node_info,
    "ckb_invoice": {
        "new_invoice": ckb_new,
        "get_invoice": ckb_get,
        "parse_invoice": ckb_parse,
        "cancel_invoice": ckb_cancel,
        "udt_script_molecule_hex": None,
    },
    "rusd_invoice": {
        "new_invoice": rusd_new,
        "get_invoice": rusd_get,
        "parse_invoice": rusd_parse,
        "cancel_invoice": rusd_cancel,
        "udt_script_molecule_hex": observed_rusd_mol,
        "molecule_verified": observed_rusd_mol == expected_rusd_mol,
    },
}
print(json.dumps(report, indent=2))
PY
