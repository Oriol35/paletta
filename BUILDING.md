# Building Paletta

[Back to README](README.md)

You need Rust and the WebAssembly target. No Node or npm.

## Setup (Arch Linux)

```sh
sudo pacman -S --needed rustup webkit2gtk-4.1 patchelf mingw-w64-gcc
rustup default stable
rustup target add wasm32-unknown-unknown
cargo install tauri-cli --version '^2' --locked
```

On other distros, install the same packages with your package manager.

## Run in your browser

```sh
./build.sh
./target/release/paletta
```

Then open http://127.0.0.1:7878.

- Other port: `--port 9000`
- Share on your network: `--host 0.0.0.0` (saved palettes stay local)
- On WSL, open http://localhost:7878 in your Windows browser.

## Linux desktop app

```sh
./build.sh desktop
./target/release/paletta-desktop
```

Small (~5 MB), but needs `webkit2gtk-4.1` installed.

## Linux AppImage

```sh
./build.sh appimage
```

Output: `target/release/bundle/appimage/`

The AppImage works on distros with the same or newer glibc as the machine that built it.
For older distros, build it on an older one (Ubuntu 22.04, say).

## Windows app (built from Linux)

```sh
./build.sh windows
```

Output: `target/windows/Paletta/` with `Paletta.exe` and `WebView2Loader.dll`. Keep them together.
On WSL you can run `target/windows/Paletta/Paletta.exe` directly.

## Windows app (built on Windows)

Install [Rust](https://rustup.rs) with the Visual Studio C++ build tools. Then, in PowerShell from the repo:

```powershell
rustup target add wasm32-unknown-unknown
cargo install tauri-cli --version '^2' --locked
cargo build -p paletta-core --release --target wasm32-unknown-unknown
copy target\wasm32-unknown-unknown\release\paletta_core.wasm web\
cd desktop
cargo tauri build --no-bundle
```

Output: `target\release\paletta-desktop.exe`, one portable file.

## Tests

```sh
cargo test -p paletta-core
```

## Project layout

- `core/` Rust image processing, compiled to WebAssembly
- `web/` the app itself, plain JS, no build step
- `desktop/` Tauri shell around `web/`
- `server/` small local web server with `web/` built in
- `design/` source files for the logo, loader and shaders
