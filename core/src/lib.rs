//! Paletta core: palette mapping + zip writing, compiled to WebAssembly.
//!
//! No dependencies and no wasm-bindgen: the JS side talks to these raw
//! `extern "C"` exports and reads/writes linear memory directly.
//!
//! Mapping works through a 64x64x64 lookup table (6 bits per channel) that
//! stores, for every quantised RGB cell, the index of the perceptually nearest
//! palette colour in OKLab. Building the table costs a few milliseconds per
//! palette; mapping an image is then one table lookup per pixel.

use std::cell::RefCell;
use std::io::Write;

const LEVELS: usize = 64;
const LUT_SIZE: usize = LEVELS * LEVELS * LEVELS;

/// Classic 8x8 Bayer matrix, values 0..63.
const BAYER8: [u8; 64] = [
    0, 32, 8, 40, 2, 34, 10, 42, //
    48, 16, 56, 24, 50, 18, 58, 26, //
    12, 44, 4, 36, 14, 46, 6, 38, //
    60, 28, 52, 20, 62, 30, 54, 22, //
    3, 35, 11, 43, 1, 33, 9, 41, //
    51, 19, 59, 27, 49, 17, 57, 25, //
    15, 47, 7, 39, 13, 45, 5, 37, //
    63, 31, 55, 23, 61, 29, 53, 21,
];

struct Palette {
    colors: Vec<[u8; 3]>,
    lut: Vec<u8>,
    /// Per-channel amplitude of the ordered-dither offset, in 0..255 units.
    spread: f32,
}

thread_local! {
    static PALETTE: RefCell<Option<Palette>> = const { RefCell::new(None) };
    static ZIP: RefCell<Option<ZipWriter<Vec<u8>>>> = const { RefCell::new(None) };
    static ZIP_DONE: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

// ---------------------------------------------------------------- memory ---

/// Allocates `len` bytes inside wasm memory and returns the pointer.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    let mut buf = Vec::<u8>::with_capacity(len.max(1));
    let ptr = buf.as_mut_ptr();
    std::mem::forget(buf);
    ptr
}

/// Frees a buffer previously returned by [`alloc`].
///
/// # Safety
/// `ptr`/`len` must come from a single `alloc(len)` call.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub unsafe extern "C" fn dealloc(ptr: *mut u8, len: usize) {
    unsafe { drop(Vec::from_raw_parts(ptr, 0, len.max(1))) };
}

// ------------------------------------------------------------- colour ---

fn srgb_to_linear(c: f32) -> f32 {
    if c <= 0.04045 { c / 12.92 } else { ((c + 0.055) / 1.055).powf(2.4) }
}

fn oklab_from_linear(r: f32, g: f32, b: f32) -> [f32; 3] {
    let l = (0.412_221_47 * r + 0.536_332_55 * g + 0.051_445_99 * b).cbrt();
    let m = (0.211_903_5 * r + 0.680_699_5 * g + 0.107_396_96 * b).cbrt();
    let s = (0.088_302_46 * r + 0.281_718_85 * g + 0.629_978_7 * b).cbrt();
    [
        0.210_454_26 * l + 0.793_617_8 * m - 0.004_072_047 * s,
        1.977_998_5 * l - 2.428_592_2 * m + 0.450_593_7 * s,
        0.025_904_037 * l + 0.782_771_77 * m - 0.808_675_77 * s,
    ]
}

fn oklab_from_srgb8(c: [u8; 3]) -> [f32; 3] {
    oklab_from_linear(
        srgb_to_linear(c[0] as f32 / 255.0),
        srgb_to_linear(c[1] as f32 / 255.0),
        srgb_to_linear(c[2] as f32 / 255.0),
    )
}

fn dist2(a: [f32; 3], b: [f32; 3]) -> f32 {
    let (d0, d1, d2) = (a[0] - b[0], a[1] - b[1], a[2] - b[2]);
    d0 * d0 + d1 * d1 + d2 * d2
}

fn linear_to_srgb(c: f32) -> f32 {
    let c = c.clamp(0.0, 1.0);
    if c <= 0.003_130_8 { c * 12.92 } else { 1.055 * c.powf(1.0 / 2.4) - 0.055 }
}

fn srgb8_from_oklab(lab: [f32; 3]) -> [u8; 3] {
    let l = lab[0] + 0.396_337_78 * lab[1] + 0.215_803_76 * lab[2];
    let m = lab[0] - 0.105_561_346 * lab[1] - 0.063_854_17 * lab[2];
    let s = lab[0] - 0.089_484_18 * lab[1] - 1.291_485_5 * lab[2];
    let (l, m, s) = (l * l * l, m * m * m, s * s * s);
    let r = 4.076_741_7 * l - 3.307_711_6 * m + 0.230_969_94 * s;
    let g = -1.268_438 * l + 2.609_757_4 * m - 0.341_319_38 * s;
    let b = -0.004_196_086_3 * l - 0.703_418_6 * m + 1.707_614_7 * s;
    [r, g, b].map(|v| (linear_to_srgb(v) * 255.0).round() as u8)
}

#[cfg(test)]
fn build_palette(colors: Vec<[u8; 3]>) -> Palette {
    build_palette_weighted(colors, 1.0)
}

/// `lw` weighs OKLab lightness against the a/b axes in the nearest-colour search.
fn build_palette_weighted(colors: Vec<[u8; 3]>, lw: f32) -> Palette {
    let labs: Vec<[f32; 3]> = colors.iter().map(|&c| oklab_from_srgb8(c)).collect();

    // Linearised value at the centre of each of the 64 levels.
    let lin: Vec<f32> = (0..LEVELS)
        .map(|i| srgb_to_linear(((i << 2) | 2) as f32 / 255.0))
        .collect();

    let mut lut = vec![0u8; LUT_SIZE];
    for r in 0..LEVELS {
        for g in 0..LEVELS {
            for b in 0..LEVELS {
                let lab = oklab_from_linear(lin[r], lin[g], lin[b]);
                let mut best = 0usize;
                let mut best_d = f32::MAX;
                for (i, p) in labs.iter().enumerate() {
                    let (dl, da, db) = (lab[0] - p[0], lab[1] - p[1], lab[2] - p[2]);
                    let d = lw * dl * dl + da * da + db * db;
                    if d < best_d {
                        best_d = d;
                        best = i;
                    }
                }
                lut[(r << 12) | (g << 6) | b] = best as u8;
            }
        }
    }

    // Dither amplitude: mean RGB distance from each colour to its nearest
    // neighbour, spread over three channels. A 1-bit palette gives ~255,
    // dense palettes give gentler noise.
    let spread = if colors.len() < 2 {
        0.0
    } else {
        let mut total = 0.0f32;
        for (i, a) in colors.iter().enumerate() {
            let mut nn = f32::MAX;
            for (j, b) in colors.iter().enumerate() {
                if i != j {
                    let d: f32 = (0..3)
                        .map(|k| {
                            let x = a[k] as f32 - b[k] as f32;
                            x * x
                        })
                        .sum::<f32>()
                        .sqrt();
                    nn = nn.min(d);
                }
            }
            total += nn;
        }
        (total / colors.len() as f32 / 3f32.sqrt()).min(255.0)
    };

    Palette { colors, lut, spread }
}

/// Sets the active palette from `n` packed RGB triplets at `ptr`.
/// Returns 0 on success, 1 if `n` is outside 1..=256.
///
/// # Safety
/// `ptr` must point to `n * 3` readable bytes.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub unsafe extern "C" fn set_palette(ptr: *const u8, n: usize) -> u32 {
    unsafe { set_palette_ex(ptr, n, 1000) }
}

/// Like [`set_palette`], with the OKLab lightness weight in thousandths
/// (1000 = 1.0), clamped to 0.1..=10.
///
/// # Safety
/// `ptr` must point to `n * 3` readable bytes.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub unsafe extern "C" fn set_palette_ex(ptr: *const u8, n: usize, lightness_milli: u32) -> u32 {
    if n == 0 || n > 256 {
        return 1;
    }
    let bytes = unsafe { std::slice::from_raw_parts(ptr, n * 3) };
    let colors = bytes.chunks_exact(3).map(|c| [c[0], c[1], c[2]]).collect();
    let lw = (lightness_milli as f32 / 1000.0).clamp(0.1, 10.0);
    let pal = build_palette_weighted(colors, lw);
    PALETTE.with(|p| *p.borrow_mut() = Some(pal));
    0
}

// ------------------------------------------------------------ dithering ---

pub const METHOD_NONE: u32 = 0;
pub const METHOD_ORDERED: u32 = 1;
pub const METHOD_BLUE: u32 = 2;
pub const METHOD_FLOYD: u32 = 3;
pub const METHOD_ATKINSON: u32 = 4;
pub const METHOD_SIERRA_LITE: u32 = 5;

const BLUE_SIZE: usize = 32;
const BLUE_N: usize = BLUE_SIZE * BLUE_SIZE;

/// Deterministic 32x32 blue-noise threshold tile (void-and-cluster, Ulichney
/// 1993): each value is a distinct rank 0..1024.
fn blue_noise_tile() -> &'static [u16; BLUE_N] {
    static TILE: std::sync::OnceLock<[u16; BLUE_N]> = std::sync::OnceLock::new();
    TILE.get_or_init(generate_blue_noise)
}

fn generate_blue_noise() -> [u16; BLUE_N] {
    const SIGMA: f32 = 1.5;
    // Gaussian kernel over toroidal offsets.
    let mut kern = [0f32; BLUE_N];
    for dy in 0..BLUE_SIZE {
        for dx in 0..BLUE_SIZE {
            let wx = dx.min(BLUE_SIZE - dx) as f32;
            let wy = dy.min(BLUE_SIZE - dy) as f32;
            kern[dy * BLUE_SIZE + dx] = (-(wx * wx + wy * wy) / (2.0 * SIGMA * SIGMA)).exp();
        }
    }
    let mut pattern = [false; BLUE_N];
    let mut energy = [0f32; BLUE_N];
    fn splat(energy: &mut [f32; BLUE_N], kern: &[f32; BLUE_N], at: usize, sign: f32) {
        let (qx, qy) = (at % BLUE_SIZE, at / BLUE_SIZE);
        for y in 0..BLUE_SIZE {
            let ky = ((y + BLUE_SIZE - qy) % BLUE_SIZE) * BLUE_SIZE;
            for x in 0..BLUE_SIZE {
                energy[y * BLUE_SIZE + x] += sign * kern[ky + (x + BLUE_SIZE - qx) % BLUE_SIZE];
            }
        }
    }
    // Index of the extreme energy among pixels whose value is `want`.
    // Ties resolve to the lowest index, so the result is deterministic.
    fn pick(pattern: &[bool; BLUE_N], energy: &[f32; BLUE_N], want: bool, max: bool) -> usize {
        let mut best = usize::MAX;
        let mut best_e = 0f32;
        for i in 0..BLUE_N {
            if pattern[i] != want {
                continue;
            }
            if best == usize::MAX || (max && energy[i] > best_e) || (!max && energy[i] < best_e) {
                best = i;
                best_e = energy[i];
            }
        }
        best
    }

    // Initial pseudo-random pattern (~10% ones), then relax it.
    let mut seed = 0x9E37_79B9u32;
    let mut ones = 0;
    while ones < BLUE_N / 10 {
        seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        let i = (seed >> 8) as usize % BLUE_N;
        if !pattern[i] {
            pattern[i] = true;
            splat(&mut energy, &kern, i, 1.0);
            ones += 1;
        }
    }
    for _ in 0..BLUE_N * 4 {
        let tight = pick(&pattern, &energy, true, true);
        pattern[tight] = false;
        splat(&mut energy, &kern, tight, -1.0);
        let void = pick(&pattern, &energy, false, false);
        pattern[void] = true;
        splat(&mut energy, &kern, void, 1.0);
        if void == tight {
            break;
        }
    }

    let mut rank = [0u16; BLUE_N];
    let initial = pattern;
    let initial_energy = energy;
    // Phase 1: peel the ones off, tightest cluster first.
    for r in (0..ones).rev() {
        let i = pick(&pattern, &energy, true, true);
        pattern[i] = false;
        splat(&mut energy, &kern, i, -1.0);
        rank[i] = r as u16;
    }
    // Phases 2 and 3: refill from the initial pattern, always into the largest
    // void (the lowest-energy empty cell), until every cell has a rank.
    pattern = initial;
    energy = initial_energy;
    for r in ones..BLUE_N {
        let i = pick(&pattern, &energy, false, false);
        pattern[i] = true;
        splat(&mut energy, &kern, i, 1.0);
        rank[i] = r as u16;
    }
    rank
}

/// Adjustable pipeline settings, in the order they run: smoothing, then
/// contrast / auto levels, then dither + nearest lookup.
#[derive(Clone, Copy)]
struct Params {
    method: u32,
    /// 0..=100
    strength: u32,
    /// 0..=100
    smooth: u32,
    /// percent, 100 = unchanged
    contrast: u32,
    auto_levels: bool,
}

/// Edge-preserving smoothing: a small bilateral filter. Transparent pixels are
/// neither changed nor used as neighbours.
fn smooth_pixels(px: &mut [u8], w: usize, h: usize, level: u32) {
    if level == 0 || w == 0 || h == 0 {
        return;
    }
    let radius: isize = if level > 50 { 2 } else { 1 };
    let sigma_r = 6.0 + level as f32 * 0.5;
    // Range weight indexed by the mean absolute channel difference (0..=255).
    let range: Vec<f32> = (0..256).map(|d| (-((d * d) as f32) / (2.0 * sigma_r * sigma_r)).exp()).collect();
    let sigma_s = radius as f32;
    let mut spatial = Vec::new();
    for dy in -radius..=radius {
        for dx in -radius..=radius {
            if dx != 0 || dy != 0 {
                spatial.push((dx, dy, (-((dx * dx + dy * dy) as f32) / (2.0 * sigma_s * sigma_s)).exp()));
            }
        }
    }
    let src = px.to_vec();
    for y in 0..h {
        for x in 0..w {
            let i = (y * w + x) * 4;
            if src[i + 3] == 0 {
                continue;
            }
            let c = [src[i] as i32, src[i + 1] as i32, src[i + 2] as i32];
            let mut acc = [c[0] as f32, c[1] as f32, c[2] as f32];
            let mut wsum = 1.0f32;
            for &(dx, dy, ws) in &spatial {
                let (nx, ny) = (x as isize + dx, y as isize + dy);
                if nx < 0 || ny < 0 || nx >= w as isize || ny >= h as isize {
                    continue;
                }
                let j = (ny as usize * w + nx as usize) * 4;
                if src[j + 3] == 0 {
                    continue;
                }
                let d = ((c[0] - src[j] as i32).abs() + (c[1] - src[j + 1] as i32).abs() + (c[2] - src[j + 2] as i32).abs()) / 3;
                let wt = ws * range[d as usize];
                acc[0] += wt * src[j] as f32;
                acc[1] += wt * src[j + 1] as f32;
                acc[2] += wt * src[j + 2] as f32;
                wsum += wt;
            }
            for k in 0..3 {
                px[i + k] = (acc[k] / wsum).round().clamp(0.0, 255.0) as u8;
            }
        }
    }
}

/// Contrast around mid grey and optional auto levels (1st..99th percentile
/// luminance stretched to the full range), as one 256-entry table.
fn tone_curve(px: &[u8], contrast: u32, auto_levels: bool) -> Option<[u8; 256]> {
    if contrast == 100 && !auto_levels {
        return None;
    }
    let (mut lo, mut hi) = (0.0f32, 255.0f32);
    if auto_levels {
        let mut hist = [0u32; 256];
        let mut total = 0u32;
        for p in px.chunks_exact(4) {
            if p[3] != 0 {
                let y = (p[0] as u32 * 54 + p[1] as u32 * 183 + p[2] as u32 * 19) >> 8;
                hist[y.min(255) as usize] += 1;
                total += 1;
            }
        }
        if total > 0 {
            let percentile = |frac: f32| {
                let target = (total as f32 * frac) as u32;
                let mut acc = 0;
                for (v, &n) in hist.iter().enumerate() {
                    acc += n;
                    if acc > target {
                        return v as f32;
                    }
                }
                255.0
            };
            let (a, b) = (percentile(0.01), percentile(0.99));
            if b - a >= 8.0 {
                lo = a;
                hi = b;
            }
        }
    }
    let scale = 255.0 / (hi - lo);
    let c = contrast as f32 / 100.0;
    let mut t = [0u8; 256];
    for (v, o) in t.iter_mut().enumerate() {
        let x = (v as f32 - lo) * scale;
        *o = ((x - 128.0) * c + 128.0).round().clamp(0.0, 255.0) as u8;
    }
    Some(t)
}

fn apply_curve(px: &mut [u8], t: &[u8; 256]) {
    for p in px.chunks_exact_mut(4) {
        if p[3] != 0 {
            p[0] = t[p[0] as usize];
            p[1] = t[p[1] as usize];
            p[2] = t[p[2] as usize];
        }
    }
}

#[inline]
fn lookup(pal: &Palette, r: i32, g: i32, b: i32) -> [u8; 3] {
    let (r, g, b) = (r.clamp(0, 255) as usize, g.clamp(0, 255) as usize, b.clamp(0, 255) as usize);
    pal.colors[pal.lut[((r >> 2) << 12) | ((g >> 2) << 6) | (b >> 2)] as usize]
}

/// Threshold-matrix dithering (ordered Bayer or blue noise). `offs` holds
/// per-cell offsets in 0..255 units, `size` is the tile edge.
fn dither_threshold(pal: &Palette, px: &mut [u8], w: usize, h: usize, offs: &[i32], size: usize) {
    for y in 0..h {
        let row = &mut px[y * w * 4..(y + 1) * w * 4];
        let brow = (y % size) * size;
        for (x, p) in row.chunks_exact_mut(4).enumerate() {
            if p[3] == 0 {
                continue;
            }
            let o = offs[brow + x % size];
            let c = lookup(pal, p[0] as i32 + o, p[1] as i32 + o, p[2] as i32 + o);
            p[..3].copy_from_slice(&c);
        }
    }
}

/// Error diffusion with serpentine scanning. `taps` are (dx, dy, weight) for
/// a left-to-right pass; `den` is the common denominator. Error is applied
/// only to non-transparent pixels (it is simply dropped on transparent ones).
fn dither_diffuse(pal: &Palette, px: &mut [u8], w: usize, h: usize, taps: &[(isize, usize, f32)], strength: f32) {
    const PAD: usize = 2;
    let stride = (w + 2 * PAD) * 3;
    let mut rows = [vec![0f32; stride], vec![0f32; stride], vec![0f32; stride]];
    for y in 0..h {
        let ltr = y % 2 == 0;
        for step in 0..w {
            let x = if ltr { step } else { w - 1 - step };
            let i = (y * w + x) * 4;
            if px[i + 3] == 0 {
                continue;
            }
            let at = (x + PAD) * 3;
            let mut v = [0f32; 3];
            for k in 0..3 {
                v[k] = (px[i + k] as f32 + rows[y % 3][at + k]).clamp(0.0, 255.0);
            }
            let c = lookup(pal, v[0].round() as i32, v[1].round() as i32, v[2].round() as i32);
            px[i..i + 3].copy_from_slice(&c);
            for &(dx, dy, wt) in taps {
                let dx = if ltr { dx } else { -dx };
                let nx = (x + PAD).wrapping_add_signed(dx) * 3;
                let row = &mut rows[(y + dy) % 3];
                for k in 0..3 {
                    row[nx + k] += (v[k] - c[k] as f32) * wt * strength;
                }
            }
        }
        rows[y % 3].fill(0.0);
    }
}

const FLOYD_TAPS: [(isize, usize, f32); 4] = [(1, 0, 7.0 / 16.0), (-1, 1, 3.0 / 16.0), (0, 1, 5.0 / 16.0), (1, 1, 1.0 / 16.0)];
const ATKINSON_TAPS: [(isize, usize, f32); 6] = [(1, 0, 0.125), (2, 0, 0.125), (-1, 1, 0.125), (0, 1, 0.125), (1, 1, 0.125), (0, 2, 0.125)];
const SIERRA_LITE_TAPS: [(isize, usize, f32); 3] = [(1, 0, 0.5), (-1, 1, 0.25), (0, 1, 0.25)];

fn run_pipeline(pal: &Palette, px: &mut [u8], w: usize, h: usize, p: Params) {
    smooth_pixels(px, w, h, p.smooth.min(100));
    if let Some(t) = tone_curve(px, p.contrast.min(200), p.auto_levels) {
        apply_curve(px, &t);
    }
    let strength = p.strength.min(100) as f32 / 100.0;
    match p.method {
        METHOD_ORDERED => {
            let mut offs = [0i32; 64];
            for (o, &b) in offs.iter_mut().zip(BAYER8.iter()) {
                *o = (((b as f32 + 0.5) / 64.0 - 0.5) * pal.spread * strength).round() as i32;
            }
            dither_threshold(pal, px, w, h, &offs, 8);
        }
        METHOD_BLUE => {
            let mut offs = [0i32; BLUE_N];
            for (o, &b) in offs.iter_mut().zip(blue_noise_tile().iter()) {
                *o = (((b as f32 + 0.5) / BLUE_N as f32 - 0.5) * pal.spread * strength).round() as i32;
            }
            dither_threshold(pal, px, w, h, &offs, BLUE_SIZE);
        }
        METHOD_FLOYD => dither_diffuse(pal, px, w, h, &FLOYD_TAPS, strength),
        METHOD_ATKINSON => dither_diffuse(pal, px, w, h, &ATKINSON_TAPS, strength),
        METHOD_SIERRA_LITE => dither_diffuse(pal, px, w, h, &SIERRA_LITE_TAPS, strength),
        _ => dither_threshold(pal, px, w, h, &[0], 1),
    }
}

fn with_palette_pixels(ptr: *mut u8, width: u32, height: u32, p: Params) -> u32 {
    PALETTE.with(|cell| {
        let guard = cell.borrow();
        let Some(pal) = guard.as_ref() else { return 1 };
        let (w, h) = (width as usize, height as usize);
        let px = unsafe { std::slice::from_raw_parts_mut(ptr, w * h * 4) };
        run_pipeline(pal, px, w, h, p);
        0
    })
}

/// Maps an RGBA image in place to the active palette.
/// Fully transparent pixels are left alone; alpha is preserved.
/// `dither` 0 = off, nonzero = ordered Bayer at full strength.
/// Returns 0 on success, 1 if no palette is set.
///
/// # Safety
/// `ptr` must point to `width * height * 4` writable bytes.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub unsafe extern "C" fn quantize(ptr: *mut u8, width: u32, height: u32, dither: u32) -> u32 {
    let method = if dither != 0 { METHOD_ORDERED } else { METHOD_NONE };
    with_palette_pixels(ptr, width, height, Params { method, strength: 100, smooth: 0, contrast: 100, auto_levels: false })
}

/// Full pipeline: smoothing (0..=100), contrast (0..=200, 100 = unchanged) and
/// auto levels (nonzero = on), then dither `method` (see `METHOD_*`) at
/// `strength` (0..=100) with the nearest-colour lookup. In place, alpha kept,
/// transparent pixels untouched. Returns 0 on success, 1 if no palette is set.
///
/// # Safety
/// `ptr` must point to `width * height * 4` writable bytes.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub unsafe extern "C" fn process(
    ptr: *mut u8,
    width: u32,
    height: u32,
    method: u32,
    strength: u32,
    smooth: u32,
    contrast: u32,
    auto_levels: u32,
) -> u32 {
    with_palette_pixels(ptr, width, height, Params { method, strength, smooth, contrast, auto_levels: auto_levels != 0 })
}

// -------------------------------------------------------- palette extract ---

/// Builds a palette of up to `k` colours (2..=16) from the RGBA image: k-means
/// in OKLab with k-means++ seeding, ~10 iterations, fully transparent pixels
/// ignored. Colours are sorted dark to light and de-duplicated, so fewer than
/// `k` may come back. Writes packed RGB to `out` (room for `k * 3` bytes) and
/// returns the number of colours (0 if the image has no opaque pixels).
///
/// # Safety
/// `ptr` must point to `width * height * 4` readable bytes, `out` to `k * 3` writable bytes.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub unsafe extern "C" fn extract_palette(ptr: *const u8, width: u32, height: u32, k: u32, out: *mut u8) -> u32 {
    let px = unsafe { std::slice::from_raw_parts(ptr, width as usize * height as usize * 4) };
    let colors = kmeans_palette(px, k.clamp(2, 16) as usize);
    let out = unsafe { std::slice::from_raw_parts_mut(out, k.clamp(2, 16) as usize * 3) };
    for (i, c) in colors.iter().enumerate() {
        out[i * 3..i * 3 + 3].copy_from_slice(c);
    }
    colors.len() as u32
}

fn kmeans_palette(px: &[u8], k: usize) -> Vec<[u8; 3]> {
    let pts: Vec<[f32; 3]> = px
        .chunks_exact(4)
        .filter(|p| p[3] != 0)
        .map(|p| oklab_from_srgb8([p[0], p[1], p[2]]))
        .collect();
    if pts.is_empty() {
        return Vec::new();
    }
    let k = k.min(pts.len());
    let mut seed = 0x1234_5678u32;
    let mut rnd = move || {
        seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        (seed >> 8) as f32 / (1u32 << 24) as f32
    };
    // k-means++ seeding: each next centre is drawn with probability ~ D^2.
    let mut cent = vec![pts[(rnd() * pts.len() as f32) as usize % pts.len()]];
    let mut d2: Vec<f32> = pts.iter().map(|p| dist2(*p, cent[0])).collect();
    while cent.len() < k {
        let total: f32 = d2.iter().sum();
        let next = if total <= 0.0 {
            pts[(rnd() * pts.len() as f32) as usize % pts.len()]
        } else {
            let mut t = rnd() * total;
            let mut pick = pts.len() - 1;
            for (i, &d) in d2.iter().enumerate() {
                t -= d;
                if t <= 0.0 {
                    pick = i;
                    break;
                }
            }
            pts[pick]
        };
        for (d, p) in d2.iter_mut().zip(&pts) {
            *d = d.min(dist2(*p, next));
        }
        cent.push(next);
    }
    for _ in 0..10 {
        let mut sum = vec![[0f32; 3]; k];
        let mut cnt = vec![0u32; k];
        for p in &pts {
            let mut best = 0;
            let mut best_d = f32::MAX;
            for (i, c) in cent.iter().enumerate() {
                let d = dist2(*p, *c);
                if d < best_d {
                    best_d = d;
                    best = i;
                }
            }
            for a in 0..3 {
                sum[best][a] += p[a];
            }
            cnt[best] += 1;
        }
        let mut moved = false;
        for i in 0..k {
            if cnt[i] > 0 {
                let n = cnt[i] as f32;
                let c = [sum[i][0] / n, sum[i][1] / n, sum[i][2] / n];
                moved |= dist2(c, cent[i]) > 1e-9;
                cent[i] = c;
            }
        }
        if !moved {
            break;
        }
    }
    // Drop empty clusters, sort dark to light, de-duplicate in sRGB.
    let mut used = vec![false; k];
    for p in &pts {
        let mut best = 0;
        let mut best_d = f32::MAX;
        for (i, c) in cent.iter().enumerate() {
            let d = dist2(*p, *c);
            if d < best_d {
                best_d = d;
                best = i;
            }
        }
        used[best] = true;
    }
    let mut labs: Vec<[f32; 3]> = cent.into_iter().zip(used).filter(|(_, u)| *u).map(|(c, _)| c).collect();
    labs.sort_by(|a, b| a[0].total_cmp(&b[0]));
    let mut out: Vec<[u8; 3]> = Vec::new();
    for lab in labs {
        let c = srgb8_from_oklab(lab);
        if !out.contains(&c) {
            out.push(c);
        }
    }
    out
}

// ---------------------------------------------------------------- zip ---

fn crc32(data: &[u8]) -> u32 {
    static TABLE: std::sync::OnceLock<[u32; 256]> = std::sync::OnceLock::new();
    let table = TABLE.get_or_init(|| {
        let mut t = [0u32; 256];
        for (i, e) in t.iter_mut().enumerate() {
            let mut c = i as u32;
            for _ in 0..8 {
                c = if c & 1 != 0 { 0xEDB8_8320 ^ (c >> 1) } else { c >> 1 };
            }
            *e = c;
        }
        t
    });
    let mut c = 0xFFFF_FFFFu32;
    for &b in data {
        c = table[((c ^ b as u32) & 0xFF) as usize] ^ (c >> 8);
    }
    c ^ 0xFFFF_FFFF
}

fn put16(v: &mut Vec<u8>, x: u16) {
    v.extend_from_slice(&x.to_le_bytes());
}
fn put32(v: &mut Vec<u8>, x: u32) {
    v.extend_from_slice(&x.to_le_bytes());
}

/// Why a zip entry could not be added.
#[derive(Debug)]
pub enum ZipError {
    /// Over 65535 entries or 4 GiB (zip32 limits).
    TooLarge,
    Io(std::io::Error),
}

impl std::fmt::Display for ZipError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ZipError::TooLarge => f.write_str("the archive would exceed 4 GiB or 65535 files"),
            ZipError::Io(e) => write!(f, "{e}"),
        }
    }
}

impl From<std::io::Error> for ZipError {
    fn from(e: std::io::Error) -> Self {
        ZipError::Io(e)
    }
}

/// Streaming zip writer: stored entries (no compression, PNGs are already
/// compressed), UTF-8 names, zip32. Each entry is written to `out` as soon as
/// it is added; only the central directory (~50 bytes per file) stays in memory.
/// The WebAssembly exports use it on a `Vec`, the desktop app on a file.
pub struct ZipWriter<W: Write> {
    out: W,
    written: u64,
    central: Vec<u8>,
    count: u16,
    dos_time: u16,
    dos_date: u16,
}

impl<W: Write> ZipWriter<W> {
    /// `dos_time`/`dos_date` stamp every entry.
    pub fn new(out: W, dos_time: u16, dos_date: u16) -> Self {
        ZipWriter { out, written: 0, central: Vec::new(), count: 0, dos_time, dos_date }
    }

    /// Bytes written to `out` so far.
    pub fn written(&self) -> u64 {
        self.written
    }

    pub fn add(&mut self, name: &[u8], data: &[u8]) -> Result<(), ZipError> {
        let (n, d) = (name.len() as u64, data.len() as u64);
        // This entry, its central record and the end record must all stay below 4 GiB.
        let end = self.written + 30 + n + d + self.central.len() as u64 + 46 + n + 22;
        if self.count == u16::MAX || name.len() > u16::MAX as usize || end > u32::MAX as u64 {
            return Err(ZipError::TooLarge);
        }
        let crc = crc32(data);
        let offset = self.written as u32;
        let size = data.len() as u32;
        const UTF8_FLAG: u16 = 1 << 11;

        let mut h = Vec::with_capacity(30 + name.len());
        put32(&mut h, 0x0403_4B50);
        put16(&mut h, 20);
        put16(&mut h, UTF8_FLAG);
        put16(&mut h, 0);
        put16(&mut h, self.dos_time);
        put16(&mut h, self.dos_date);
        put32(&mut h, crc);
        put32(&mut h, size);
        put32(&mut h, size);
        put16(&mut h, name.len() as u16);
        put16(&mut h, 0);
        h.extend_from_slice(name);
        self.out.write_all(&h)?;
        self.out.write_all(data)?;
        self.written += h.len() as u64 + d;

        let c = &mut self.central;
        put32(c, 0x0201_4B50);
        put16(c, 20);
        put16(c, 20);
        put16(c, UTF8_FLAG);
        put16(c, 0);
        put16(c, self.dos_time);
        put16(c, self.dos_date);
        put32(c, crc);
        put32(c, size);
        put32(c, size);
        put16(c, name.len() as u16);
        put16(c, 0);
        put16(c, 0);
        put16(c, 0);
        put16(c, 0);
        put32(c, 0);
        put32(c, offset);
        c.extend_from_slice(name);

        self.count += 1;
        Ok(())
    }

    /// Writes the central directory and returns the flushed writer.
    pub fn finish(mut self) -> std::io::Result<W> {
        let mut e = Vec::with_capacity(22);
        put32(&mut e, 0x0605_4B50);
        put16(&mut e, 0);
        put16(&mut e, 0);
        put16(&mut e, self.count);
        put16(&mut e, self.count);
        put32(&mut e, self.central.len() as u32);
        put32(&mut e, self.written as u32);
        put16(&mut e, 0);
        self.out.write_all(&self.central)?;
        self.out.write_all(&e)?;
        self.out.flush()?;
        Ok(self.out)
    }
}

/// Starts a new in-memory zip archive. `dos_time`/`dos_date` stamp every entry.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn zip_begin(dos_time: u32, dos_date: u32) {
    zip_free();
    ZIP.with(|z| *z.borrow_mut() = Some(ZipWriter::new(Vec::new(), dos_time as u16, dos_date as u16)));
}

/// Adds a file. `name` must be UTF-8. Returns 0 on success, 1 if no archive
/// is open, 2 if the archive would exceed zip32 limits.
///
/// # Safety
/// Both pointer/length pairs must describe readable memory.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub unsafe extern "C" fn zip_add(name_ptr: *const u8, name_len: usize, data_ptr: *const u8, data_len: usize) -> u32 {
    let name = unsafe { std::slice::from_raw_parts(name_ptr, name_len) };
    let data = unsafe { std::slice::from_raw_parts(data_ptr, data_len) };
    ZIP.with(|z| match z.borrow_mut().as_mut() {
        None => 1,
        Some(zip) => match zip.add(name, data) {
            Ok(()) => 0,
            Err(_) => 2,
        },
    })
}

/// Finalises the archive. Returns a pointer to the bytes (valid until the
/// next `zip_begin` or `zip_free`); read the length with [`zip_len`].
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn zip_finish() -> *const u8 {
    let Some(zip) = ZIP.with(|z| z.borrow_mut().take()) else { return std::ptr::null() };
    let bytes = zip.finish().expect("writing to a Vec cannot fail");
    ZIP_DONE.with(|d| {
        *d.borrow_mut() = bytes;
        d.borrow().as_ptr()
    })
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn zip_len() -> usize {
    ZIP_DONE.with(|d| d.borrow().len())
}

/// Drops the archive and releases its memory.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn zip_free() {
    ZIP.with(|z| *z.borrow_mut() = None);
    ZIP_DONE.with(|d| *d.borrow_mut() = Vec::new());
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_to_nearest() {
        let pal = build_palette(vec![[0, 0, 0], [255, 255, 255]]);
        PALETTE.with(|p| *p.borrow_mut() = Some(pal));
        let mut px = vec![10, 20, 30, 255, 240, 230, 250, 255, 9, 9, 9, 0];
        assert_eq!(unsafe { quantize(px.as_mut_ptr(), 3, 1, 0) }, 0);
        assert_eq!(&px[0..4], &[0, 0, 0, 255]);
        assert_eq!(&px[4..8], &[255, 255, 255, 255]);
        assert_eq!(&px[8..12], &[9, 9, 9, 0], "transparent pixels untouched");
    }

    #[test]
    fn dither_mixes_midtones() {
        let pal = build_palette(vec![[0, 0, 0], [255, 255, 255]]);
        PALETTE.with(|p| *p.borrow_mut() = Some(pal));
        let mut px: Vec<u8> = (0..64).flat_map(|_| [128, 128, 128, 255]).collect();
        unsafe { quantize(px.as_mut_ptr(), 8, 8, 1) };
        let white = px.chunks(4).filter(|p| p[0] == 255).count();
        assert!((20..=44).contains(&white), "got {white} white of 64");
    }

    fn grey_patch(v: u8, w: usize, h: usize) -> Vec<u8> {
        (0..w * h).flat_map(|_| [v, v, v, 255]).collect()
    }

    fn run(pal: &[[u8; 3]], px: &mut [u8], w: usize, h: usize, method: u32, strength: u32, smooth: u32, contrast: u32, auto: u32) {
        PALETTE.with(|p| *p.borrow_mut() = Some(build_palette(pal.to_vec())));
        assert_eq!(unsafe { process(px.as_mut_ptr(), w as u32, h as u32, method, strength, smooth, contrast, auto) }, 0);
    }

    fn test_image(w: usize, h: usize) -> Vec<u8> {
        let mut seed = 7u32;
        (0..w * h)
            .flat_map(|i| {
                seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                let n = (seed >> 24) as i32 % 40 - 20;
                let (x, y) = ((i % w) as i32, (i / w) as i32);
                let c = |v: i32| (v + n).clamp(0, 255) as u8;
                [c(x * 255 / w as i32), c(y * 255 / h as i32), c(128), 255]
            })
            .collect()
    }

    const ALL_METHODS: [u32; 6] = [METHOD_NONE, METHOD_ORDERED, METHOD_BLUE, METHOD_FLOYD, METHOD_ATKINSON, METHOD_SIERRA_LITE];

    #[test]
    fn every_output_is_a_palette_colour() {
        let pal = [[10, 20, 30], [200, 40, 40], [240, 220, 100], [60, 160, 90]];
        for m in ALL_METHODS {
            for (smooth, contrast, auto) in [(0, 100, 0), (40, 150, 1), (80, 60, 0)] {
                let mut px = test_image(37, 29);
                run(&pal, &mut px, 37, 29, m, 80, smooth, contrast, auto);
                for p in px.chunks(4) {
                    assert!(pal.contains(&[p[0], p[1], p[2]]), "method {m} produced {p:?}");
                    assert_eq!(p[3], 255);
                }
            }
        }
    }

    #[test]
    fn strength_zero_and_none_equal_plain_nearest() {
        let pal = [[0, 0, 0], [255, 0, 0], [255, 255, 255], [0, 0, 255]];
        let src = test_image(33, 21);
        let mut plain = src.clone();
        run(&pal, &mut plain, 33, 21, METHOD_NONE, 100, 0, 100, 0);
        let mut reference = src.clone();
        PALETTE.with(|p| *p.borrow_mut() = Some(build_palette(pal.to_vec())));
        unsafe { quantize(reference.as_mut_ptr(), 33, 21, 0) };
        assert_eq!(plain, reference);
        for m in ALL_METHODS {
            let mut px = src.clone();
            run(&pal, &mut px, 33, 21, m, 0, 0, 100, 0);
            assert_eq!(px, plain, "method {m} at strength 0");
        }
    }

    #[test]
    fn legacy_quantize_matches_ordered_full_strength() {
        let pal = [[0, 0, 0], [255, 255, 255], [255, 0, 0]];
        let src = test_image(40, 30);
        let mut a = src.clone();
        let mut b = src.clone();
        run(&pal, &mut a, 40, 30, METHOD_ORDERED, 100, 0, 100, 0);
        unsafe { quantize(b.as_mut_ptr(), 40, 30, 1) };
        assert_eq!(a, b);
    }

    #[test]
    fn diffusion_keeps_transparent_pixels() {
        let pal = [[0, 0, 0], [255, 255, 255]];
        for m in ALL_METHODS {
            let mut px = test_image(24, 24);
            for (i, p) in px.chunks_exact_mut(4).enumerate() {
                if i % 5 == 0 {
                    p.copy_from_slice(&[11, 22, 33, 0]);
                }
            }
            let before = px.clone();
            run(&pal, &mut px, 24, 24, m, 100, 60, 130, 1);
            for (i, (a, b)) in px.chunks(4).zip(before.chunks(4)).enumerate() {
                if i % 5 == 0 {
                    assert_eq!(a, b, "method {m}: transparent pixel {i} changed");
                } else {
                    assert_eq!(a[3], 255);
                }
            }
        }
    }

    #[test]
    fn blue_noise_tile_is_deterministic_permutation() {
        let a = generate_blue_noise();
        assert_eq!(a, generate_blue_noise());
        let mut seen = [false; BLUE_N];
        for &r in &a {
            assert!(!seen[r as usize], "rank {r} repeated");
            seen[r as usize] = true;
        }
        // Blue noise: the lowest 12.5% of ranks never touch each other (torus, 4-neighbourhood).
        for i in 0..BLUE_N {
            if a[i] < 128 {
                let (x, y) = (i % BLUE_SIZE, i / BLUE_SIZE);
                let right = y * BLUE_SIZE + (x + 1) % BLUE_SIZE;
                let down = ((y + 1) % BLUE_SIZE) * BLUE_SIZE + x;
                assert!(a[right] >= 128 && a[down] >= 128, "clustered at {i}");
            }
        }
    }

    #[test]
    fn mid_grey_stays_mid_grey_for_every_method() {
        let pal = [[0, 0, 0], [255, 255, 255]];
        for m in [METHOD_ORDERED, METHOD_BLUE, METHOD_FLOYD, METHOD_ATKINSON, METHOD_SIERRA_LITE] {
            let (w, h) = (64, 64);
            let mut px = grey_patch(128, w, h);
            run(&pal, &mut px, w, h, m, 100, 0, 100, 0);
            let mean = px.chunks(4).map(|p| p[0] as f32).sum::<f32>() / (w * h) as f32;
            assert!((mean - 128.0).abs() < 40.0, "method {m}: mean {mean}");
            let white = px.chunks(4).filter(|p| p[0] == 255).count();
            assert!(white > 0 && white < w * h, "method {m} produced no mix");
        }
    }

    #[test]
    fn diffusion_mean_is_tight_on_mid_grey() {
        // Error diffusion preserves the mean tone closely (Atkinson drops 1/4 of the error).
        let pal = [[0, 0, 0], [255, 255, 255]];
        for (m, tol) in [(METHOD_FLOYD, 6.0), (METHOD_SIERRA_LITE, 6.0), (METHOD_ATKINSON, 30.0)] {
            let mut px = grey_patch(128, 64, 64);
            run(&pal, &mut px, 64, 64, m, 100, 0, 100, 0);
            let mean = px.chunks(4).map(|p| p[0] as f32).sum::<f32>() / 4096.0;
            assert!((mean - 128.0).abs() < tol, "method {m}: mean {mean}");
        }
    }

    #[test]
    fn contrast_and_auto_levels() {
        let t = tone_curve(&[], 100, false);
        assert!(t.is_none());
        let t = tone_curve(&[], 200, false).unwrap();
        assert_eq!(t[128], 128);
        assert_eq!(t[0], 0);
        assert_eq!(t[255], 255);
        assert!(t[160] > 160 && t[96] < 96);
        let flat = tone_curve(&[], 0, false).unwrap();
        assert!(flat.iter().all(|&v| v == 128));
        // A low-contrast ramp (80..170) is stretched to nearly the full range.
        let px: Vec<u8> = (0..1000).flat_map(|i| { let v = (80 + i * 90 / 1000) as u8; [v, v, v, 255] }).collect();
        let t = tone_curve(&px, 100, true).unwrap();
        assert!(t[82] < 15 && t[168] > 240, "{} {}", t[82], t[168]);
    }

    #[test]
    fn smoothing_reduces_speckle_but_keeps_edges() {
        let (w, h) = (16, 16);
        let mut px: Vec<u8> = Vec::new();
        for y in 0..h {
            for x in 0..w {
                let base = if x < 8 { 40 } else { 220 };
                let v = if (x + y) % 2 == 0 { base + 6 } else { base - 6 };
                px.extend_from_slice(&[v, v, v, 255]);
            }
        }
        let var = |p: &[u8]| (2..6).map(|y| (p[(y * w + 2) * 4] as i32 - p[(y * w + 3) * 4] as i32).abs()).sum::<i32>();
        let before = var(&px);
        smooth_pixels(&mut px, w, h, 60);
        assert!(var(&px) < before, "speckle not reduced");
        assert!(px[(4 * w + 3) * 4] < 60 && px[(4 * w + 12) * 4] > 200, "edge destroyed");
    }

    #[test]
    fn lightness_weight_changes_nearest() {
        // A neutral palette next to a saturated one: weighting lightness more
        // must flip the choice for at least one probe, and 1.0 equals the default.
        let pal: Vec<u8> = [[200u8, 200, 200], [200, 40, 60], [20, 20, 20]].iter().flatten().copied().collect();
        let map = |lw: u32, probe: [u8; 3]| {
            unsafe { set_palette_ex(pal.as_ptr(), 3, lw) };
            let mut px = [probe[0], probe[1], probe[2], 255];
            unsafe { quantize(px.as_mut_ptr(), 1, 1, 0) };
            [px[0], px[1], px[2]]
        };
        let probes: Vec<[u8; 3]> = (0..=255).step_by(15).flat_map(|v| [[v, 100, 100], [v, v, 130], [200, v, v]]).collect();
        assert!(probes.iter().any(|&p| map(300, p) != map(5000, p)));
        unsafe { set_palette(pal.as_ptr(), 3) };
        let mut a = [150u8, 90, 90, 255];
        unsafe { quantize(a.as_mut_ptr(), 1, 1, 0) };
        assert_eq!([a[0], a[1], a[2]], map(1000, [150, 90, 90]));
    }

    #[test]
    fn extract_palette_finds_dominant_colours() {
        let mut px = Vec::new();
        for i in 0..3000 {
            let c = match i % 3 {
                0 => [200u8, 30, 30],
                1 => [30, 60, 200],
                _ => [240, 240, 220],
            };
            px.extend_from_slice(&[c[0], c[1], c[2], 255]);
        }
        px.extend_from_slice(&[0, 255, 0, 0]); // transparent: ignored
        let mut out = [0u8; 9];
        let n = unsafe { extract_palette(px.as_ptr(), 1001, 3, 3, out.as_mut_ptr()) };
        assert_eq!(n, 3);
        let got: Vec<[u8; 3]> = out.chunks(3).map(|c| [c[0], c[1], c[2]]).collect();
        for want in [[200u8, 30, 30], [30, 60, 200], [240, 240, 220]] {
            assert!(got.iter().any(|g| (0..3).all(|k| (g[k] as i32 - want[k] as i32).abs() <= 2)), "{want:?} missing in {got:?}");
        }
        let lum = |c: &[u8; 3]| oklab_from_srgb8(*c)[0];
        assert!(got.windows(2).all(|w| lum(&w[0]) <= lum(&w[1])), "not sorted dark to light");
    }

    #[test]
    fn extract_palette_dedupes_and_handles_empty() {
        let px: Vec<u8> = (0..100).flat_map(|_| [90u8, 120, 60, 255]).collect();
        let mut out = [0u8; 48];
        assert_eq!(unsafe { extract_palette(px.as_ptr(), 10, 10, 16, out.as_mut_ptr()) }, 1);
        assert_eq!(&out[..3], &[90, 120, 60]);
        let clear = vec![0u8; 16];
        assert_eq!(unsafe { extract_palette(clear.as_ptr(), 2, 2, 6, out.as_mut_ptr()) }, 0);
        // deterministic
        let img = test_image(30, 30);
        let mut o2 = [0u8; 48];
        let n1 = unsafe { extract_palette(img.as_ptr(), 30, 30, 8, out.as_mut_ptr()) };
        let n2 = unsafe { extract_palette(img.as_ptr(), 30, 30, 8, o2.as_mut_ptr()) };
        assert_eq!((n1, out), (n2, o2));
    }

    #[test]
    fn crc_known_value() {
        assert_eq!(crc32(b"123456789"), 0xCBF4_3926);
    }

    #[test]
    fn zip_structure() {
        zip_begin(0, 0x21);
        let (n, d) = (b"a/b.txt", b"hello");
        assert_eq!(unsafe { zip_add(n.as_ptr(), n.len(), d.as_ptr(), d.len()) }, 0);
        let ptr = zip_finish();
        let bytes = unsafe { std::slice::from_raw_parts(ptr, zip_len()) };
        assert_eq!(&bytes[0..4], &[0x50, 0x4B, 0x03, 0x04]);
        let eocd = &bytes[bytes.len() - 22..];
        assert_eq!(&eocd[0..4], &[0x50, 0x4B, 0x05, 0x06]);
        assert_eq!(u16::from_le_bytes([eocd[10], eocd[11]]), 1);
        zip_free();
    }

    #[test]
    fn zip_writer_streams_same_bytes() {
        zip_begin(0, 0x21);
        for (n, d) in [(&b"a/one.png"[..], &b"first"[..]), (b"b/two.png", b"second entry")] {
            assert_eq!(unsafe { zip_add(n.as_ptr(), n.len(), d.as_ptr(), d.len()) }, 0);
        }
        let ptr = zip_finish();
        let via_exports = unsafe { std::slice::from_raw_parts(ptr, zip_len()) }.to_vec();
        zip_free();

        let mut w = ZipWriter::new(Vec::new(), 0, 0x21);
        w.add(b"a/one.png", b"first").unwrap();
        w.add(b"b/two.png", b"second entry").unwrap();
        let streamed = w.finish().unwrap();
        assert_eq!(streamed, via_exports);
        let eocd = &streamed[streamed.len() - 22..];
        let cd_offset = u32::from_le_bytes(eocd[16..20].try_into().unwrap()) as usize;
        assert_eq!(&streamed[cd_offset..cd_offset + 4], &[0x50, 0x4B, 0x01, 0x02]);
    }
}
