#!/bin/sh
set -eu

CKB_DIR="/var/lib/ckb"
DEV_TOML_SRC="${CKB_DEV_TOML:-/etc/ckb/dev.toml}"
BA_ARG="${CKB_BA_ARG:-0xc8328aabcd9b9e8e64fbc566c4385c3bdeb219d7}"

if [ ! -f "$CKB_DIR/ckb.toml" ]; then
  ckb init -C "$CKB_DIR" -c dev --force --ba-arg "$BA_ARG"
  cp "$DEV_TOML_SRC" "$CKB_DIR/specs/dev.toml"
  sed -i 's|^listen_address = .*|listen_address = "0.0.0.0:8114"|' "$CKB_DIR/ckb.toml"
  sed -i 's|^modules = \[.*\]|modules = ["Net", "Pool", "Miner", "Chain", "Stats", "Subscription", "Experiment", "Debug", "Indexer", "IntegrationTest", "Terminal"]|' "$CKB_DIR/ckb.toml"
fi

exec ckb run -C "$CKB_DIR" --indexer
