#!/usr/bin/env bash
# Builds Paletta: the WebAssembly core first (embedded into the server), then the server binary.
set -euo pipefail
cd "$(dirname "$0")"

if ! command -v cargo >/dev/null; then
  echo "cargo not found. Install Rust first: sudo pacman -S --needed rustup && rustup default stable" >&2
  exit 1
fi
if ! rustup target list --installed 2>/dev/null | grep -qx wasm32-unknown-unknown; then
  echo "Adding the wasm32-unknown-unknown target…"
  rustup target add wasm32-unknown-unknown
fi

cargo build -p paletta-core --release --target wasm32-unknown-unknown
cp target/wasm32-unknown-unknown/release/paletta_core.wasm web/paletta_core.wasm
cargo build -p paletta --release

echo
echo "Built target/release/paletta ($(du -h target/release/paletta | cut -f1))"
echo "Run it with: ./target/release/paletta"
