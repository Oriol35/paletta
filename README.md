# Paletta

A small self-hosted web app that maps images onto colour palettes, pixel-art style.

- Drop images into the **Library**, then drag them onto **batches**. Each batch has one palette,
  and an image can be in several batches.
- Preview each image **side by side** (pan and zoom both at once) or in a **single** view where
  Space flips between original and result without losing your zoom. Step through a batch with the
  vertical filmstrip.
- Pick palettes from a floating picker. Edit any palette (built-ins too) in the floating editor:
  HSL sliders, a hex field that only accepts hex digits, eyedropper (Chromium) and the system
  colour picker. Add, remove and recolour swatches, save as a copy, or reset a built-in.
- **Palette from image**: in the palette picker, set a colour count (2-16, default 6) and press
  *From image*. Paletta clusters the previewed image's colours (or the first selected Library
  image) and opens the result in the editor as a new draft palette to tweak and save.
- **Advanced** (per batch, collapsible under the Batches list): dither method (none, ordered
  Bayer, blue noise, Floyd-Steinberg, Atkinson, Sierra Lite), dither strength 0-100%, smoothing
  0-100% (edge-preserving, reduces speckle), contrast 0-200% plus auto levels, and a lightness
  weight 0.5-3 for the nearest-colour search. Reset restores the defaults. The header
  *No dither / Dither* switch and `d` toggle between "none" and the batch's last method.
- Animated pixel-art background: starry sky with aurora (dark) or a slowly swirling sunset (light).
- **Export all** downloads one `.zip` with a folder per batch, at full resolution.

Images never leave your machine: all processing runs in WebAssembly. Paletta comes two ways:
a **desktop app** (its own window, Tauri) and a **local server** you open in your browser. Both run
the same web app and share the same saved palettes.

## Requirements

Rust (stable) with the WebAssembly target. On Arch:

```sh
sudo pacman -S --needed rustup
rustup default stable
rustup target add wasm32-unknown-unknown
```

No Node, npm or wasm-bindgen needed. The server and core have zero third-party crates.

For the desktop app you also need WebKitGTK and the Tauri CLI:

```sh
sudo pacman -S --needed webkit2gtk-4.1 patchelf
cargo install tauri-cli --version '^2' --locked
```

## Desktop app

```sh
./build.sh desktop     # target/release/paletta-desktop (about 5 MB, needs webkit2gtk-4.1 installed)
./build.sh appimage    # target/release/bundle/appimage/Paletta_0.1.0_amd64.AppImage
```

The **AppImage** is the portable one: it bundles WebKitGTK (so it is about 100 MB), needs nothing
installed, and runs after `chmod +x`. It only runs on systems whose glibc is at least as new as the
one it was built on, so build release AppImages on an older distro (e.g. Ubuntu 22.04 in Docker or CI)
if they must run on older systems.

Exports open a native save dialog. Saved palettes are the same file the server uses
(`~/.local/share/paletta/palettes.json`; `%APPDATA%\paletta\` on Windows).

Windows: build on Windows with `cargo tauri build --no-bundle` inside `desktop/`. The resulting
`.exe` is portable on Windows 10/11 (it uses the WebView2 runtime that ships with Windows).

## Local server

```sh
./build.sh
./target/release/paletta            # http://127.0.0.1:7878
./target/release/paletta --port 9000
```

The binary is self-contained (web app, WASM and fonts are embedded), so you can copy it anywhere.
Saved palettes live in `$XDG_DATA_HOME/paletta/palettes.json` (default `~/.local/share/paletta/`).

On WSL2, open `http://localhost:7878` in your Windows browser. If localhost forwarding is
disabled, run with `--host 0.0.0.0` (this exposes the app to your local network).
The file dialog is the Windows one: your Linux files are under `\\wsl.localhost\archlinux\`.
Dragging from Windows Explorer works too. The web app is embedded in the binary, so after
`./build.sh` restart `paletta` to pick up changes.

## Keyboard

| Key | Action |
| --- | --- |
| ↑ / ↓ (or k / j) | Previous / next image in the batch |
| v | Toggle side by side / single view |
| Space | Single view: flip between original and result (zoom and pan stay) |
| + / - / 0 / 1 | Zoom in / zoom out / fit / 100% (also: scroll wheel, double-click) |
| d | Toggle dithering for the batch |
| a | Add selected Library images to the current batch |
| Delete | Remove selected Library images, or the current image from its batch |
| F2 / double-click | Rename the focused batch |
| Esc | Close the palette picker or discard the palette editor |

Shift/Ctrl-click to select several Library images, then drag them together.

## How it works

`core/` (Rust → `wasm32-unknown-unknown`) builds a 64×64×64 lookup table per palette, holding
the nearest palette colour in **OKLab** (a perceptual colour space) for every quantised RGB
value (the lightness weight is part of the table). Mapping is then one table lookup per pixel.
Each image goes through the same steps in the preview and the export: smoothing, contrast / auto
levels, then dithering plus the lookup. Ordered and blue-noise dithering (a generated 32×32
void-and-cluster tile) are scaled to how far apart the palette colours are; error diffusion
scans in a serpentine and skips transparent pixels. "From image" is k-means in OKLab on a
downsampled copy. The same crate writes the zip archive (stored; PNGs are
already compressed).

In the preview, the image is processed at roughly screen size while fitted, and at full
resolution as soon as you zoom past that, so close-ups show the real pixels. The background is a
single WebGL fragment shader (`web/background.js`) drawn at low resolution and scaled up with
nearest-neighbour; it is capped at about 20 fps and shows a still frame if your system asks for
reduced motion.

`server/` is a std-only HTTP server that embeds `web/` at compile time. `desktop/` is a Tauri v2
shell that loads the same `web/` folder; the page detects it (`window.__TAURI__`) and stores
palettes and saves exports through Tauri commands instead of HTTP.

Tests: `cargo test -p paletta-core`
