# Paletta

![Paletta in dark and light mode: a frog photo and its Moss 4 version side by side](docs/preview.webp)

Maps images onto colour palettes, pixel-art style. Runs as a desktop app (Linux, Windows) or as a
local server you open in a browser. Images never leave your machine: all processing runs in
WebAssembly.

- Drop images into the **Library**, drag them onto **batches**. Each batch has one palette.
- Preview **side by side** or in a **single** view (Space flips original/result).
- Edit any palette, or make one **from an image** (k-means, 2-16 colours).
- Per-batch **Advanced** settings: dithering (ordered, blue noise, Floyd-Steinberg, Atkinson,
  Sierra Lite), strength, smoothing, contrast / auto levels, lightness weight.
- **Export** one PNG, or everything as a `.zip` with a folder per batch, at full resolution.

## Build

Needs Rust stable with the WebAssembly target. No Node or npm.

### On Linux (Arch)

```sh
sudo pacman -S --needed rustup webkit2gtk-4.1 patchelf mingw-w64-gcc
rustup default stable
rustup target add wasm32-unknown-unknown
cargo install tauri-cli --version '^2' --locked
```

| Command | Output | Notes |
| --- | --- | --- |
| `./build.sh appimage` | `target/release/bundle/appimage/Paletta_0.1.0_amd64.AppImage` | Portable Linux app, ~100 MB. `chmod +x` and run. |
| `./build.sh windows` | `target/windows/Paletta/` | Portable Windows app: `Paletta.exe` + `WebView2Loader.dll`, keep them together. |
| `./build.sh desktop` | `target/release/paletta-desktop` | ~5 MB, needs `webkit2gtk-4.1` installed. |
| `./build.sh` | `target/release/paletta` | Local server, then open `http://127.0.0.1:7878`. |

The AppImage only runs on systems with a glibc at least as new as the build machine's. To support
older distros, build it on an older one (e.g. Ubuntu 22.04).

On WSL, `./build.sh appimage` drops the Windows `PATH` entries (they crash linuxdeploy), and you
can start the Windows build straight from WSL: `target/windows/Paletta/Paletta.exe`.

### On Windows

Install [Rust](https://rustup.rs) (with the MSVC toolchain and Visual Studio C++ build tools), then
in PowerShell from the repo:

```powershell
rustup target add wasm32-unknown-unknown
cargo install tauri-cli --version '^2' --locked
cargo build -p paletta-core --release --target wasm32-unknown-unknown
copy target\wasm32-unknown-unknown\release\paletta_core.wasm web\
cd desktop
cargo tauri build --no-bundle
```

Output: `target\release\paletta-desktop.exe`, a single portable file. Both Windows builds use the
WebView2 runtime that ships with Windows 10/11.

### Tests

`cargo test -p paletta-core`

### Loader video

`node design/export-loader.mjs dark` (or `light`) writes `design/loader-dark.webm`: one exact loop of the
painting loader with a transparent background. Needs `ffmpeg`.

## Using it

Saved palettes are one file shared by the desktop app and the server:
`~/.local/share/paletta/palettes.json` on Linux, `%APPDATA%\paletta\palettes.json` on Windows.
The desktop app saves exports through a native save dialog.

Server options: `--port 9000`, `--host 0.0.0.0` (serves the app to your network; saved palettes
stay loopback-only). On WSL, open `http://localhost:7878` in your Windows browser.

| Key | Action |
| --- | --- |
| Ctrl+O | Open images |
| ↑ / ↓ (k / j) | Previous / next image in the batch |
| Ctrl+↑ / ↓ / ← / → | Previous / next image from anywhere, Library included (only Ctrl+↑ / ↓ in text fields) |
| v | Toggle side by side / single view |
| Space | Single view: flip between original and result (a control reached with Tab keeps its own Space) |
| + / - / 0 / 1 | Zoom in / out / fit / 100%, 1 image pixel per screen pixel (also scroll wheel, double-click) |
| % | Type a zoom level (also click the zoom percentage) |
| s | Download the current image as PNG |
| d | Toggle dithering for the batch |
| a | Add selected Library images to the current batch |
| Delete | Remove selected Library images, or the current image from its batch |
| F2 / double-click | Rename the focused batch |
| Esc | Close the palette picker or discard the palette editor |

Shift/Ctrl-click selects several Library images to drag together.

## How it works

- `core/`: Rust compiled to `wasm32-unknown-unknown`. Builds a 64×64×64 lookup table per palette
  holding the nearest colour in OKLab, so mapping is one lookup per pixel. Also does dithering,
  smoothing, contrast, k-means and writes the zip. Previews run at screen size and switch to full
  resolution when you zoom in.
- `web/`: the app (plain JS modules, no build step). The background is one WebGL shader.
- `desktop/`: Tauri v2 shell that loads `web/`. The page detects it (`window.__TAURI__`) and uses
  Tauri commands for palettes and exports instead of HTTP.
- `server/`: std-only HTTP server with `web/` embedded at compile time.
