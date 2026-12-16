#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INFRA_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
CKB_DIR="$INFRA_DIR/ckb"
CONTRACTS_DIR="$CKB_DIR/contracts"
BASE_URL="https://raw.githubusercontent.com/nervosnetwork/fiber/v0.11.0-rc2"

mkdir -p "$CONTRACTS_DIR"

CONTRACTS=(
  "auth"
  "commitment-lock"
  "funding-lock"
  "simple_udt"
  "xudt_rce"
)

for name in "${CONTRACTS[@]}"; do
  dest="$CONTRACTS_DIR/$name"
  echo "Fetching $BASE_URL/tests/deploy/contracts/$name -> $dest"
  curl -fsSL "$BASE_URL/tests/deploy/contracts/$name" -o "$dest"
done

DEV_TOML="$CKB_DIR/dev.toml"
echo "Fetching $BASE_URL/tests/nodes/deployer/dev.toml -> $DEV_TOML"
curl -fsSL "$BASE_URL/tests/nodes/deployer/dev.toml" \
  | sed 's|\.\./\.\./deploy/contracts/|/ckb/contracts/|g' > "$DEV_TOML"

echo "SHA256 checksums:"
sha256sum "$DEV_TOML" "$CONTRACTS_DIR"/*
