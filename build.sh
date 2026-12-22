#!/usr/bin/env bash
# Builds Paletta. The WebAssembly core is always built first (both apps embed web/).
#
#   ./build.sh            local server binary    -> target/release/paletta
#   ./build.sh desktop    desktop app (Tauri)    -> target/release/paletta-desktop
#   ./build.sh appimage   portable Linux app     -> target/release/bundle/appimage/Paletta_*.AppImage
#   ./build.sh windows    portable Windows app   -> target/windows/Paletta/ (cross-compiled)
set -euo pipefail
cd "$(dirname "$0")"
what="${1:-server}"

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

need_tauri() {
  if ! cargo tauri --version >/dev/null 2>&1; then
    echo "Tauri CLI not found. Install it: cargo install tauri-cli --version '^2' --locked" >&2
    exit 1
  fi
}

case "$what" in
  server)
    cargo build -p paletta --release
    echo
    echo "Built target/release/paletta ($(du -h target/release/paletta | cut -f1))"
    echo "Run it with: ./target/release/paletta"
    ;;
  desktop)
    need_tauri
    (cd desktop && cargo tauri build --no-bundle)
    echo
    echo "Built target/release/paletta-desktop ($(du -h target/release/paletta-desktop | cut -f1))"
    ;;
  appimage)
    need_tauri
    # On WSL the Windows PATH entries (/mnt/c/...) make linuxdeploy crash; drop them.
    linux_path=$(printf %s "$PATH" | tr : '\n' | grep -v '^/mnt/' | paste -sd:)
    (cd desktop && PATH="$linux_path" cargo tauri build)
    img=$(ls -t target/release/bundle/appimage/*.AppImage | head -1)
    echo
    echo "Built $img ($(du -h "$img" | cut -f1))"
    ;;
  windows)
    # Cross-compiles with MinGW. The GNU target loads WebView2Loader.dll at runtime,
    # so ship it next to the exe (a native MSVC build on Windows links it in instead).
    need_tauri
    command -v x86_64-w64-mingw32-gcc >/dev/null || { echo "Install MinGW: sudo pacman -S --needed mingw-w64-gcc" >&2; exit 1; }
    rustup target list --installed | grep -qx x86_64-pc-windows-gnu || rustup target add x86_64-pc-windows-gnu
    (cd desktop && cargo tauri build --no-bundle --target x86_64-pc-windows-gnu)
    out=target/windows/Paletta
    rm -rf "$out" && mkdir -p "$out"
    cp target/x86_64-pc-windows-gnu/release/paletta-desktop.exe "$out/Paletta.exe"
    cp target/x86_64-pc-windows-gnu/release/WebView2Loader.dll "$out/"
    echo
    echo "Built $out/ (Paletta.exe + WebView2Loader.dll, $(du -sh "$out" | cut -f1)). Copy the folder to Windows."
    ;;
  *)
    echo "usage: ./build.sh [server|desktop|appimage|windows]" >&2
    exit 2
    ;;
esac
