# Paletta

![Paletta in dark and light mode: a frog photo and its Moss 4 version side by side](docs/preview.webp)

Turn images into pixel art with the colour palette you pick.
Everything runs on your machine. Nothing is uploaded.

**[Download](https://github.com/Oriol35/paletta/releases/latest)** · [Build from source](BUILDING.md) · [MIT License](LICENSE)

## Download

Grab the latest version from [Releases](https://github.com/Oriol35/paletta/releases/latest).

**Windows**

1. Download `Paletta-windows.zip`.
2. Unzip it. Keep `Paletta.exe` and `WebView2Loader.dll` in the same folder.
3. Run `Paletta.exe`.

If Windows shows "Windows protected your PC", click **More info**, then **Run anyway**.

**Linux**

1. Download `Paletta.AppImage`.
2. Make it executable and run it:

```sh
chmod +x Paletta.AppImage
./Paletta.AppImage
```

Prefer to build it yourself, or run it in your browser? See [BUILDING.md](BUILDING.md).

## What it does

- Drop images into the **Library**, then drag them into **batches**. Each batch uses one palette.
- Compare the original and the result side by side, or flip between them.
- Edit any palette, or build one from an image.
- Fine-tune each batch: dithering, smoothing, contrast and more.
- Export one PNG, or everything as a `.zip` at full size.

## Shortcuts

| Key | Action |
| --- | --- |
| Ctrl+O | Open images |
| ↑ / ↓ | Previous / next image |
| V | Switch side by side / single view |
| Space | Flip original / result |
| + / - | Zoom in / out |
| 0 / 1 | Fit / 100% |
| S | Save the current image |
| D | Dithering on / off |
| A | Add selected images to the batch |
| Delete | Remove image |
| F2 | Rename batch |
| Esc | Close the picker or editor |

Shift or Ctrl + click to select several images at once.

## Your palettes

Saved palettes live in one file:

- Linux: `~/.local/share/paletta/palettes.json`
- Windows: `%APPDATA%\paletta\palettes.json`

## License

MIT. See [LICENSE](LICENSE).
