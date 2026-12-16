#!/bin/sh
set -eu

FIBER_DIR="${FIBER_HOME:-/fiber}"
CONFIG_SRC="${FIBER_CONFIG_TEMPLATE:-/etc/fiber/config.testnet.yml}"
CONFIG_DST="${FIBER_CONFIG:-$FIBER_DIR/config.yml}"
KEY_PATH="$FIBER_DIR/ckb/key"

mkdir -p "$FIBER_DIR/ckb" "$FIBER_DIR/fiber"

if [ ! -f "$KEY_PATH" ]; then
  if [ -n "${FIBER_CKB_KEY_HEX:-}" ]; then
    printf '%s\n' "$FIBER_CKB_KEY_HEX" | tr 'A-F' 'a-f' > "$KEY_PATH"
  else
    openssl rand -hex 32 | tr 'A-F' 'a-f' > "$KEY_PATH"
  fi
  chmod 600 "$KEY_PATH"
fi

if [ ! -f "$CONFIG_DST" ]; then
  cp "$CONFIG_SRC" "$CONFIG_DST"
fi

export FIBER_SECRET_KEY_PASSWORD="${FIBER_SECRET_KEY_PASSWORD:-fiberpay-testnet-dev}"
export RUST_LOG="${RUST_LOG:-info}"

# fnn v0.10.1 refuses 0.0.0.0 without biscuit_public_key ("Cannot listen on a public address").
# When no biscuit key is configured, bind RPC to the container's RFC1918 bridge interface so
# Docker port-forwarding and inter-container RPC work without unauthenticated 0.0.0.0 exposure.
if [ -z "${RPC_BISCUIT_PUBLIC_KEY:-}" ] && ! grep -qE '^[[:space:]]*biscuit_public_key:' "$CONFIG_DST"; then
  CONTAINER_IP="$(hostname -i | awk '{print $1}')"
  RPC_PORT="${FIBER_RPC_PORT:-8227}"
  exec fnn -c "$CONFIG_DST" -d "$FIBER_DIR" --rpc-listening-addr "${CONTAINER_IP}:${RPC_PORT}"
fi

exec fnn -c "$CONFIG_DST" -d "$FIBER_DIR"
