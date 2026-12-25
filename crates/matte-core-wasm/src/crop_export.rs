use std::collections::VecDeque;

use jpeg_encoder::{ColorType, Encoder};

use crate::blue_noise::{BLUE_NOISE_64X64, BLUE_NOISE_DIM, BLUE_NOISE_MASK};
use crate::png_encode::encode_straight_rgba_png;

pub const SPECKLE_MIN_PIXELS: usize = 12;
pub const CLEAN_BBOX_ALPHA_THRESHOLD: u8 = 12;

/// Hard output pixel ceiling (`8000x8000 = 64 MP`) enforced before allocating export buffers
/// so extreme-aspect presets (`1x32768 -> 1:1`) or excessive padding return `Err` cleanly
/// instead of overflowing 32-bit `usize` or spiking WASM linear memory.
pub const MAX_EXPORT_PIXELS: usize = 64_000_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CleanAlphaBBox {
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AspectRatioMode {
    Original,
    Square1x1,
    Portrait4x5,
}

impl AspectRatioMode {
    pub fn from_code(code: u8) -> Self {
        match code {
            1 => Self::Square1x1,
            2 => Self::Portrait4x5,
            _ => Self::Original,
        }
    }
}

/// Transparent PNG alpha finishing mode for commercial DTF / DTG garment printing.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum PrintAlphaMode {
    /// Standard continuous 8-bit straight alpha (default for web/design).
    #[default]
    Standard = 0,
    /// DTF-Safe ramp: clears faint semi-transparent haze (`alpha < 38`) and promotes
    /// strong pixels (`alpha >= 184`) to `255` with a smooth Hermite transition in between,
    /// sharply reducing DTF white-underbase crust while preserving smooth edges.
    DtfSafe = 1,
    /// DTF `64x64` Void-and-Cluster Blue-Noise Halftone: converts semi-transparent pixels
    /// into strictly binary `{0, 255}` stochastic dots with zero moire and 0% underbase crust.
    DtfHalftone = 2,
}

impl PrintAlphaMode {
    pub fn from_code(code: u8) -> Self {
        match code {
            1 => Self::DtfSafe,
            2 => Self::DtfHalftone,
            _ => Self::Standard,
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub struct ExportPresetOptions {
    pub auto_trim: bool,
    pub padding_percent: u8,
    pub aspect_mode: AspectRatioMode,
    pub bg_solid: bool,
    pub bg_rgb: [u8; 3],
    pub output_jpg: bool,
    pub jpg_quality: u8,
    pub print_alpha_mode: PrintAlphaMode,
    pub halftone_dot_px: u8,
}

/// Applies DTF / DTG print-ready alpha finishing directly in-place on straight-alpha RGBA8.
/// - `DtfSafe`: 256-entry LUT zeroing faint haze (`alpha < 38`) and snapping `alpha >= 184` to 255.
/// - `DtfHalftone`: strictly binary `{0, 255}` blue-noise stochastic halftone (`dot_px` in `1..=8`).
pub fn apply_print_alpha_mode_in_place(
    rgba: &mut [u8],
    width: usize,
    height: usize,
    mode: PrintAlphaMode,
    halftone_dot_px: u8,
) {
    if mode == PrintAlphaMode::Standard || width == 0 || height == 0 {
        return;
    }
    let Some(expected_len) = width.checked_mul(height).and_then(|n| n.checked_mul(4)) else {
        return;
    };
    if rgba.len() != expected_len {
        return;
    }

    let pixels: &mut [[u8; 4]] = bytemuck::cast_slice_mut(rgba);
    match mode {
        PrintAlphaMode::Standard => {}
        PrintAlphaMode::DtfSafe => {
            const LOW: f32 = 38.0;
            const HIGH: f32 = 184.0;
            const SPAN: f32 = HIGH - LOW;
            let mut lut = [0u8; 256];
            for (a, slot) in lut.iter_mut().enumerate() {
                if a < 38 {
                    *slot = 0;
                } else if a >= 184 {
                    *slot = 255;
                } else {
                    let t = (a as f32 - LOW) / SPAN;
                    let smooth = t * t * (3.0 - 2.0 * t);
                    *slot = (smooth.powf(0.75) * 255.0).round().clamp(0.0, 255.0) as u8;
                }
            }
            for px in pixels {
                let new_a = lut[usize::from(px[3])];
                if new_a == 0 {
                    *px = [0, 0, 0, 0];
                } else {
                    px[3] = new_a;
                }
            }
        }
        PrintAlphaMode::DtfHalftone => {
            // Physical DTF dot size (1..=8 px, default 3px ~ 100 LPI at 300 DPI).
            // Noise floor < 8 (< 3% coverage) prevents stray 100%-opacity salt speckles in blank BG;
            // >= 248 (>= 97%) snaps cleanly to solid ink.
            let dot = usize::from(halftone_dot_px.clamp(1, 8));
            for y in 0..height {
                let by = ((y / dot) & BLUE_NOISE_MASK) * BLUE_NOISE_DIM;
                let row = y * width;
                for x in 0..width {
                    let px = &mut pixels[row + x];
                    let a = px[3];
                    if a < 8 {
                        *px = [0, 0, 0, 0];
                    } else if a >= 248 {
                        px[3] = 255;
                    } else {
                        let thresh = BLUE_NOISE_64X64[by + ((x / dot) & BLUE_NOISE_MASK)];
                        if a > thresh {
                            px[3] = 255;
                        } else {
                            *px = [0, 0, 0, 0];
                        }
                    }
                }
            }
        }
    }
}

/// Removes isolated tiny foreground noise islands (`< min_speckle_px` 4-connected pixels)
/// and returns the clean tight bounding box over all surviving pixels with `alpha >= bbox_threshold`.
/// When `trimap_opt` is provided, interior `TRIMAP_FG` (`255`) pixels are treated as verified core
/// directly in `O(1)` without entering the BFS queue, speeding up 12MP speckle removal by ~5x.
pub fn filter_speckles_and_compute_bbox(
    alpha: &mut [u8],
    width: usize,
    height: usize,
    min_speckle_px: usize,
    bbox_threshold: u8,
) -> (CleanAlphaBBox, u32) {
    filter_speckles_with_trimap(alpha, None, width, height, min_speckle_px, bbox_threshold)
}

pub fn filter_speckles_with_trimap(
    alpha: &mut [u8],
    trimap_opt: Option<&[u8]>,
    width: usize,
    height: usize,
    min_speckle_px: usize,
    bbox_threshold: u8,
) -> (CleanAlphaBBox, u32) {
    let Some(n) = width.checked_mul(height) else {
        return (
            CleanAlphaBBox {
                x: 0,
                y: 0,
                width: 0,
                height: 0,
            },
            0,
        );
    };
    if n == 0 || alpha.len() != n {
        return (
            CleanAlphaBBox {
                x: 0,
                y: 0,
                width: 0,
                height: 0,
            },
            0,
        );
    }
    let trimap_opt = trimap_opt.filter(|tm| tm.len() == n);

    let mut visited = vec![0u8; n];
    // Frontier-only VecDeque keeps BFS memory O(perimeter) (~KiB even on 36 MP all-0.5 frames)
    // instead of retaining an entire connected component (~256+ MiB); `small_comp` caps at `min_speckle_px`.
    let mut queue: VecDeque<usize> = VecDeque::with_capacity(1024);
    let mut small_comp: Vec<usize> = Vec::with_capacity(min_speckle_px.min(64));
    let mut speckles_removed = 0u32;

    let mut min_x = width;
    let mut min_y = height;
    let mut max_x = 0usize;
    let mut max_y = 0usize;
    let mut any_fg = false;

    // Fast pre-pass: mark verified TRIMAP_FG core pixels directly into bbox without BFS queue traffic
    if let Some(trimap) = trimap_opt {
        for y in 0..height {
            let row = y * width;
            let mut row_has_fg = false;
            for x in 0..width {
                let idx = row + x;
                if trimap[idx] == 255 {
                    visited[idx] = 1;
                    row_has_fg = true;
                    if x < min_x {
                        min_x = x;
                    }
                    if x > max_x {
                        max_x = x;
                    }
                }
            }
            if row_has_fg {
                any_fg = true;
                if y < min_y {
                    min_y = y;
                }
                if y > max_y {
                    max_y = y;
                }
            }
        }
    }

    for start in 0..n {
        if visited[start] != 0 || alpha[start] < bbox_threshold {
            continue;
        }

        queue.clear();
        small_comp.clear();
        queue.push_back(start);
        visited[start] = 1;

        let mut comp_count = 0usize;
        let mut touches_core = false;
        let mut c_min_x = width;
        let mut c_min_y = height;
        let mut c_max_x = 0usize;
        let mut c_max_y = 0usize;

        while let Some(idx) = queue.pop_front() {
            comp_count += 1;
            if comp_count <= min_speckle_px {
                small_comp.push(idx);
            }

            let y = idx / width;
            let x = idx - y * width;
            if x < c_min_x {
                c_min_x = x;
            }
            if x > c_max_x {
                c_max_x = x;
            }
            if y < c_min_y {
                c_min_y = y;
            }
            if y > c_max_y {
                c_max_y = y;
            }

            let check_neighbor = |nb: usize,
                                  visited: &mut [u8],
                                  queue: &mut VecDeque<usize>,
                                  touches_core: &mut bool| {
                if let Some(tm) = trimap_opt {
                    if tm[nb] == 255 {
                        *touches_core = true;
                        return;
                    }
                }
                if visited[nb] == 0 && alpha[nb] >= bbox_threshold {
                    visited[nb] = 1;
                    queue.push_back(nb);
                }
            };

            if x > 0 {
                check_neighbor(idx - 1, &mut visited, &mut queue, &mut touches_core);
            }
            if x + 1 < width {
                check_neighbor(idx + 1, &mut visited, &mut queue, &mut touches_core);
            }
            if y > 0 {
                check_neighbor(idx - width, &mut visited, &mut queue, &mut touches_core);
            }
            if y + 1 < height {
                check_neighbor(idx + width, &mut visited, &mut queue, &mut touches_core);
            }
        }

        if !touches_core && comp_count < min_speckle_px {
            for &idx in &small_comp {
                alpha[idx] = 0;
            }
            speckles_removed += 1;
        } else {
            any_fg = true;
            if c_min_x < min_x {
                min_x = c_min_x;
            }
            if c_max_x > max_x {
                max_x = c_max_x;
            }
            if c_min_y < min_y {
                min_y = c_min_y;
            }
            if c_max_y > max_y {
                max_y = c_max_y;
            }
        }
    }

    if !any_fg {
        return (
            CleanAlphaBBox {
                x: 0,
                y: 0,
                width: width as u32,
                height: height as u32,
            },
            speckles_removed,
        );
    }

    (
        CleanAlphaBBox {
            x: min_x as u32,
            y: min_y as u32,
            width: (max_x - min_x + 1) as u32,
            height: (max_y - min_y + 1) as u32,
        },
        speckles_removed,
    )
}

/// Computes the tight clean alpha bounding box without removing tiny foreground elements
/// (used by Solid / Graphic BG mode so intentional small stars, sparkles & dots are preserved).
pub fn compute_clean_bbox(
    alpha: &[u8],
    width: usize,
    height: usize,
    bbox_threshold: u8,
) -> CleanAlphaBBox {
    let Some(n) = width.checked_mul(height) else {
        return CleanAlphaBBox {
            x: 0,
            y: 0,
            width: 0,
            height: 0,
        };
    };
    if n == 0 || alpha.len() != n {
        return CleanAlphaBBox {
            x: 0,
            y: 0,
            width: 0,
            height: 0,
        };
    }

    let mut min_x = width;
    let mut min_y = height;
    let mut max_x = 0usize;
    let mut max_y = 0usize;
    let mut any_fg = false;

    for y in 0..height {
        let row = &alpha[y * width..(y + 1) * width];
        let mut row_hit = false;
        for (x, &a) in row.iter().enumerate() {
            if a >= bbox_threshold {
                row_hit = true;
                if x < min_x {
                    min_x = x;
                }
                if x > max_x {
                    max_x = x;
                }
            }
        }
        if row_hit {
            any_fg = true;
            if y < min_y {
                min_y = y;
            }
            if y > max_y {
                max_y = y;
            }
        }
    }

    if !any_fg {
        return CleanAlphaBBox {
            x: 0,
            y: 0,
            width: width as u32,
            height: height as u32,
        };
    }

    CleanAlphaBBox {
        x: min_x as u32,
        y: min_y as u32,
        width: (max_x - min_x + 1) as u32,
        height: (max_y - min_y + 1) as u32,
    }
}

/// Downscales straight-alpha `RGBA8` to a clean thumbnail with long edge `<= max_dim_px`
/// using alpha-weighted area averaging so semi-transparent edges stay halo-free.
pub fn downscale_straight_rgba_thumbnail(
    rgba: &[u8],
    width: usize,
    height: usize,
    max_dim_px: usize,
) -> (Vec<u8>, u32, u32) {
    let Some(expected_len) = width.checked_mul(height).and_then(|n| n.checked_mul(4)) else {
        return (Vec::new(), 0, 0);
    };
    let long_edge = width.max(height);
    if width == 0 || height == 0 || max_dim_px == 0 || rgba.len() != expected_len {
        return (Vec::new(), 0, 0);
    }
    if long_edge <= max_dim_px {
        return (rgba.to_vec(), width as u32, height as u32);
    }

    let scale = max_dim_px as f64 / long_edge as f64;
    let dst_w = ((width as f64 * scale).round() as usize).max(1);
    let dst_h = ((height as f64 * scale).round() as usize).max(1);

    let src_px: &[[u8; 4]] = bytemuck::cast_slice(rgba);
    let mut dst = vec![0u8; dst_w * dst_h * 4];
    let dst_px: &mut [[u8; 4]] = bytemuck::cast_slice_mut(&mut dst);

    for dy in 0..dst_h {
        let y0 = ((dy as u64 * height as u64) / dst_h as u64) as usize;
        let y1 = ((((dy + 1) as u64 * height as u64) / dst_h as u64) as usize)
            .max(y0 + 1)
            .min(height);
        for dx in 0..dst_w {
            let x0 = ((dx as u64 * width as u64) / dst_w as u64) as usize;
            let x1 = ((((dx + 1) as u64 * width as u64) / dst_w as u64) as usize)
                .max(x0 + 1)
                .min(width);

            let mut sum_a = 0u64;
            let mut sum_r = 0u64;
            let mut sum_g = 0u64;
            let mut sum_b = 0u64;
            let mut count = 0u64;

            for sy in y0..y1 {
                let row = sy * width;
                for sx in x0..x1 {
                    let [r, g, b, a] = src_px[row + sx];
                    let au = u64::from(a);
                    sum_a += au;
                    sum_r += u64::from(r) * au;
                    sum_g += u64::from(g) * au;
                    sum_b += u64::from(b) * au;
                    count += 1;
                }
            }

            let out_a = ((sum_a + count / 2) / count).min(255) as u8;
            if sum_a > 0 && out_a > 0 {
                let out_r = ((sum_r + sum_a / 2) / sum_a).min(255) as u8;
                let out_g = ((sum_g + sum_a / 2) / sum_a).min(255) as u8;
                let out_b = ((sum_b + sum_a / 2) / sum_a).min(255) as u8;
                dst_px[dy * dst_w + dx] = [out_r, out_g, out_b, out_a];
            } else {
                dst_px[dy * dst_w + dx] = [0, 0, 0, 0];
            }
        }
    }

    (dst, dst_w as u32, dst_h as u32)
}

/// Composites straight-alpha RGBA8 foreground over an opaque RGB8 background.
pub fn composite_rgba_over_rgb(rgba: &[u8], bg_rgb: [u8; 3]) -> Vec<u8> {
    let aligned_len = (rgba.len() / 4) * 4;
    let pixels: &[[u8; 4]] = bytemuck::cast_slice(&rgba[..aligned_len]);
    let mut rgb = Vec::with_capacity(pixels.len() * 3);

    for &[sr, sg, sb, sa] in pixels {
        let a = u16::from(sa);
        let inv_a = 255u16 - a;
        let r = ((u16::from(sr) * a + u16::from(bg_rgb[0]) * inv_a + 127) / 255) as u8;
        let g = ((u16::from(sg) * a + u16::from(bg_rgb[1]) * inv_a + 127) / 255) as u8;
        let b = ((u16::from(sb) * a + u16::from(bg_rgb[2]) * inv_a + 127) / 255) as u8;
        rgb.push(r);
        rgb.push(g);
        rgb.push(b);
    }

    rgb
}

/// Encodes opaque RGB8 pixels to JPEG inside Rust/WASM (no Canvas 2D dependency).
pub fn encode_rgb_jpeg(
    rgb: &[u8],
    width: u16,
    height: u16,
    quality: u8,
) -> Result<Vec<u8>, String> {
    let expected_len = usize::from(width)
        .checked_mul(usize::from(height))
        .and_then(|px| px.checked_mul(3))
        .ok_or_else(|| "JPEG dimensions overflow".to_string())?;
    if width == 0 || height == 0 || rgb.len() != expected_len {
        return Err("Invalid RGB buffer length or JPEG dimensions".to_string());
    }

    let clamped_quality = quality.clamp(1, 100);
    let mut out = Vec::with_capacity(expected_len / 4);
    let encoder = Encoder::new(&mut out, clamped_quality);
    encoder
        .encode(rgb, width, height, ColorType::Rgb)
        .map_err(|err| format!("JPEG encode failed: {err}"))?;

    Ok(out)
}

/// Applies E-Commerce Export Presets (Auto-Trim, Padding %, Aspect Ratio 1:1 / 4:5,
/// Solid Background Fill, Pure-Rust PNG or JPG encode) directly from straight-alpha RGBA8.
pub fn apply_export_preset(
    src_rgba: &[u8],
    src_w: usize,
    src_h: usize,
    bbox: CleanAlphaBBox,
    opts: ExportPresetOptions,
) -> Result<Vec<u8>, String> {
    let expected_src_len = src_w
        .checked_mul(src_h)
        .and_then(|px| px.checked_mul(4))
        .ok_or_else(|| "Source RGBA dimensions overflow".to_string())?;
    if src_w == 0 || src_h == 0 || src_rgba.len() != expected_src_len {
        return Err("Invalid source RGBA dimensions".to_string());
    }

    // 1. Determine crop source window
    let (crop_x, crop_y, crop_w, crop_h) = if opts.auto_trim && bbox.width > 0 && bbox.height > 0 {
        let cx = (bbox.x as usize).min(src_w - 1);
        let cy = (bbox.y as usize).min(src_h - 1);
        let cw = (bbox.width as usize).min(src_w - cx).max(1);
        let ch = (bbox.height as usize).min(src_h - cy).max(1);
        (cx, cy, cw, ch)
    } else {
        (0, 0, src_w, src_h)
    };

    // 2. Apply percentage padding around cropped subject (checked arithmetic)
    let pad_ratio = f64::from(opts.padding_percent.min(50)) / 100.0;
    let pad_x = (crop_w as f64 * pad_ratio).round() as usize;
    let pad_y = (crop_h as f64 * pad_ratio).round() as usize;
    let padded_w = pad_x
        .checked_mul(2)
        .and_then(|p| crop_w.checked_add(p))
        .ok_or_else(|| "Export padded width overflow".to_string())?;
    let padded_h = pad_y
        .checked_mul(2)
        .and_then(|p| crop_h.checked_add(p))
        .ok_or_else(|| "Export padded height overflow".to_string())?;

    // 3. Expand canvas to target aspect ratio without stretching the subject
    let (out_w, out_h) = match opts.aspect_mode {
        AspectRatioMode::Original => (padded_w, padded_h),
        AspectRatioMode::Square1x1 => {
            let side = padded_w.max(padded_h);
            (side, side)
        }
        AspectRatioMode::Portrait4x5 => {
            // Target w / h = 4 / 5 -> h = ceil(w * 5 / 4), w = ceil(h * 4 / 5) using u64 math
            let w_from_h_u64 = (padded_h as u64)
                .checked_mul(4)
                .map(|v| v.div_ceil(5))
                .ok_or_else(|| "Export 4:5 width overflow".to_string())?;
            let h_from_w_u64 = (padded_w as u64)
                .checked_mul(5)
                .map(|v| v.div_ceil(4))
                .ok_or_else(|| "Export 4:5 height overflow".to_string())?;
            let w_from_h = usize::try_from(w_from_h_u64)
                .map_err(|_| "Export 4:5 width exceeds platform limit".to_string())?;
            let h_from_w = usize::try_from(h_from_w_u64)
                .map_err(|_| "Export 4:5 height exceeds platform limit".to_string())?;
            if padded_w >= w_from_h {
                (padded_w, h_from_w)
            } else {
                (w_from_h, padded_h)
            }
        }
    };

    let out_pixels = out_w
        .checked_mul(out_h)
        .ok_or_else(|| "Export output dimensions overflow".to_string())?;
    if out_pixels == 0 || out_pixels > MAX_EXPORT_PIXELS {
        return Err(format!(
            "Export output dimensions ({out_w}x{out_h}) exceed safety limit ({MAX_EXPORT_PIXELS} pixels)"
        ));
    }

    let offset_x = out_w.saturating_sub(crop_w) / 2;
    let offset_y = out_h.saturating_sub(crop_h) / 2;

    let src_px: &[[u8; 4]] = bytemuck::cast_slice(src_rgba);

    // 4. Composite & encode
    if opts.output_jpg {
        let w16 = u16::try_from(out_w).map_err(|_| "Output width exceeds JPEG limit")?;
        let h16 = u16::try_from(out_h).map_err(|_| "Output height exceeds JPEG limit")?;
        let out_rgb_bytes = out_pixels
            .checked_mul(3)
            .ok_or_else(|| "JPEG output buffer size overflow".to_string())?;
        let mut out_rgb = vec![0u8; out_rgb_bytes];
        let out_rgb_px: &mut [[u8; 3]] = bytemuck::cast_slice_mut(&mut out_rgb);
        out_rgb_px.fill(opts.bg_rgb);

        for dy in 0..crop_h {
            let srow = (crop_y + dy) * src_w;
            let drow = (offset_y + dy) * out_w;
            for dx in 0..crop_w {
                let [sr, sg, sb, sa] = src_px[srow + crop_x + dx];
                if sa == 0 {
                    continue;
                }
                let a = u16::from(sa);
                let inv_a = 255u16 - a;
                let dst_i = (drow + offset_x + dx) * 3;
                out_rgb[dst_i] =
                    ((u16::from(sr) * a + u16::from(opts.bg_rgb[0]) * inv_a + 127) / 255) as u8;
                out_rgb[dst_i + 1] =
                    ((u16::from(sg) * a + u16::from(opts.bg_rgb[1]) * inv_a + 127) / 255) as u8;
                out_rgb[dst_i + 2] =
                    ((u16::from(sb) * a + u16::from(opts.bg_rgb[2]) * inv_a + 127) / 255) as u8;
            }
        }

        return encode_rgb_jpeg(&out_rgb, w16, h16, opts.jpg_quality);
    }

    // PNG output (transparent straight-alpha OR solid-color background)
    let out_w32 = u32::try_from(out_w).map_err(|_| "Output width exceeds PNG limit")?;
    let out_h32 = u32::try_from(out_h).map_err(|_| "Output height exceeds PNG limit")?;
    // Zero-copy fast path when no crop, padding, aspect expansion, print finishing, or BG fill is needed
    if !opts.bg_solid
        && opts.print_alpha_mode == PrintAlphaMode::Standard
        && crop_x == 0
        && crop_y == 0
        && out_w == src_w
        && out_h == src_h
    {
        return encode_straight_rgba_png(src_rgba, out_w32, out_h32);
    }

    let out_rgba_bytes = out_pixels
        .checked_mul(4)
        .ok_or_else(|| "PNG output buffer size overflow".to_string())?;
    let mut out_rgba = vec![0u8; out_rgba_bytes];
    let dst_px: &mut [[u8; 4]] = bytemuck::cast_slice_mut(&mut out_rgba);
    if opts.bg_solid {
        dst_px.fill([opts.bg_rgb[0], opts.bg_rgb[1], opts.bg_rgb[2], 255]);
        for dy in 0..crop_h {
            let srow = (crop_y + dy) * src_w;
            let drow = (offset_y + dy) * out_w;
            for dx in 0..crop_w {
                let [sr, sg, sb, sa] = src_px[srow + crop_x + dx];
                if sa == 0 {
                    continue;
                }
                let a = u16::from(sa);
                let inv_a = 255u16 - a;
                let r = ((u16::from(sr) * a + u16::from(opts.bg_rgb[0]) * inv_a + 127) / 255) as u8;
                let g = ((u16::from(sg) * a + u16::from(opts.bg_rgb[1]) * inv_a + 127) / 255) as u8;
                let b = ((u16::from(sb) * a + u16::from(opts.bg_rgb[2]) * inv_a + 127) / 255) as u8;
                dst_px[drow + offset_x + dx] = [r, g, b, 255];
            }
        }
    } else {
        for dy in 0..crop_h {
            let s_start = (crop_y + dy) * src_w + crop_x;
            let d_start = (offset_y + dy) * out_w + offset_x;
            dst_px[d_start..d_start + crop_w].copy_from_slice(&src_px[s_start..s_start + crop_w]);
        }
        if opts.print_alpha_mode != PrintAlphaMode::Standard {
            apply_print_alpha_mode_in_place(
                &mut out_rgba,
                out_w,
                out_h,
                opts.print_alpha_mode,
                opts.halftone_dot_px,
            );
        }
    }

    encode_straight_rgba_png(&out_rgba, out_w32, out_h32)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::png_encode::decode_straight_rgba_png;

    #[test]
    fn composites_straight_alpha_onto_white_background() {
        let rgba: [u8; 8] = [0, 0, 0, 0, 200, 100, 50, 255];
        let rgb = composite_rgba_over_rgb(&rgba, [255, 255, 255]);
        assert_eq!(rgb, vec![255, 255, 255, 200, 100, 50]);
    }

    #[test]
    fn encodes_valid_jpeg_markers() {
        let rgb = [240u8, 120, 60].repeat(4);
        let bytes = encode_rgb_jpeg(&rgb, 2, 2, 92).expect("JPEG encode must succeed");
        assert!(bytes.starts_with(&[0xFF, 0xD8, 0xFF]));
        assert!(bytes.ends_with(&[0xFF, 0xD9]));
    }

    #[test]
    fn removes_tiny_isolated_speckles_and_returns_tight_clean_bbox() {
        let w = 40;
        let h = 40;
        let mut alpha = vec![0u8; w * h];
        // Main subject 10x10 at (15..25, 15..25)
        for y in 15..25 {
            for x in 15..25 {
                alpha[y * w + x] = 255;
            }
        }
        // Tiny 4-pixel isolated dust speckle at corner (2, 2)
        alpha[2 * w + 2] = 200;
        alpha[2 * w + 3] = 200;
        alpha[3 * w + 2] = 200;
        alpha[3 * w + 3] = 200;

        let (bbox, removed) =
            filter_speckles_and_compute_bbox(&mut alpha, w, h, SPECKLE_MIN_PIXELS, 12);
        assert_eq!(removed, 1);
        assert_eq!(alpha[2 * w + 2], 0);
        assert_eq!(
            bbox,
            CleanAlphaBBox {
                x: 15,
                y: 15,
                width: 10,
                height: 10,
            }
        );
    }

    #[test]
    fn applies_auto_trim_padding_and_square_aspect_preset() {
        let w = 40;
        let h = 40;
        let mut rgba = vec![0u8; w * h * 4];
        for y in 10..20 {
            for x in 10..30 {
                let i = (y * w + x) * 4;
                rgba[i..i + 4].copy_from_slice(&[200, 50, 30, 255]);
            }
        }
        let bbox = CleanAlphaBBox {
            x: 10,
            y: 10,
            width: 20,
            height: 10,
        };
        let png = apply_export_preset(
            &rgba,
            w,
            h,
            bbox,
            ExportPresetOptions {
                auto_trim: true,
                padding_percent: 10,
                aspect_mode: AspectRatioMode::Square1x1,
                bg_solid: true,
                bg_rgb: [255, 255, 255],
                output_jpg: false,
                jpg_quality: 92,
                print_alpha_mode: PrintAlphaMode::Standard,
                halftone_dot_px: 3,
            },
        )
        .expect("preset PNG must succeed");

        let (_decoded, ow, oh) = decode_straight_rgba_png(&png).expect("decode preset PNG");
        // 20 + 2*2 = 24 -> 1:1 square = 24x24
        assert_eq!((ow, oh), (24, 24));
    }

    #[test]
    fn rejects_extreme_aspect_and_pixel_ceiling_exports_before_allocating() {
        // 1x32768 -> 1:1 PNG would wrap 32768*32768*4 = 2^32 on wasm32
        let strip_32k = vec![255u8; 32_768 * 4];
        let err_32k = apply_export_preset(
            &strip_32k,
            1,
            32_768,
            CleanAlphaBBox {
                x: 0,
                y: 0,
                width: 1,
                height: 32_768,
            },
            ExportPresetOptions {
                auto_trim: false,
                padding_percent: 0,
                aspect_mode: AspectRatioMode::Square1x1,
                bg_solid: false,
                bg_rgb: [255, 255, 255],
                output_jpg: false,
                jpg_quality: 92,
                print_alpha_mode: PrintAlphaMode::Standard,
                halftone_dot_px: 3,
            },
        );
        assert!(err_32k.is_err(), "1x32768 -> 1:1 PNG must return Err");

        // 1x40000 -> 1:1 JPG passes u16 check on dims but exceeds MAX_EXPORT_PIXELS (1.6 GP)
        let strip_40k = vec![255u8; 40_000 * 4];
        let err_40k = apply_export_preset(
            &strip_40k,
            1,
            40_000,
            CleanAlphaBBox {
                x: 0,
                y: 0,
                width: 1,
                height: 40_000,
            },
            ExportPresetOptions {
                auto_trim: false,
                padding_percent: 0,
                aspect_mode: AspectRatioMode::Square1x1,
                bg_solid: true,
                bg_rgb: [255, 255, 255],
                output_jpg: true,
                jpg_quality: 90,
                print_alpha_mode: PrintAlphaMode::Standard,
                halftone_dot_px: 3,
            },
        );
        assert!(err_40k.is_err(), "1x40000 -> 1:1 JPG must return Err");

        // 1x10000 -> 1:1 PNG = 100 MP > 64 MP ceiling -> Err before alloc
        let strip_10k = vec![255u8; 10_000 * 4];
        let err_10k = apply_export_preset(
            &strip_10k,
            1,
            10_000,
            CleanAlphaBBox {
                x: 0,
                y: 0,
                width: 1,
                height: 10_000,
            },
            ExportPresetOptions {
                auto_trim: false,
                padding_percent: 0,
                aspect_mode: AspectRatioMode::Square1x1,
                bg_solid: false,
                bg_rgb: [255, 255, 255],
                output_jpg: false,
                jpg_quality: 92,
                print_alpha_mode: PrintAlphaMode::Standard,
                halftone_dot_px: 3,
            },
        );
        assert!(err_10k.is_err(), "100 MP export must exceed MAX_EXPORT_PIXELS");
    }

    #[test]
    fn exports_portrait_4x5_png_and_jpg_presets_accurately() {
        let w = 40;
        let h = 40;
        let mut rgba = vec![0u8; w * h * 4];
        for y in 10..30 {
            for x in 10..30 {
                let i = (y * w + x) * 4;
                rgba[i..i + 4].copy_from_slice(&[60, 140, 220, 255]);
            }
        }
        let bbox = CleanAlphaBBox {
            x: 10,
            y: 10,
            width: 20,
            height: 20,
        };
        let png = apply_export_preset(
            &rgba,
            w,
            h,
            bbox,
            ExportPresetOptions {
                auto_trim: true,
                padding_percent: 0,
                aspect_mode: AspectRatioMode::Portrait4x5,
                bg_solid: true,
                bg_rgb: [250, 248, 240],
                output_jpg: false,
                jpg_quality: 92,
                print_alpha_mode: PrintAlphaMode::Standard,
                halftone_dot_px: 3,
            },
        )
        .expect("4:5 PNG must succeed");
        let (decoded, ow, oh) = decode_straight_rgba_png(&png).expect("decode 4:5 PNG");
        assert_eq!((ow, oh), (20, 25));
        assert_eq!(&decoded[0..4], &[250, 248, 240, 255]);

        let jpg = apply_export_preset(
            &rgba,
            w,
            h,
            bbox,
            ExportPresetOptions {
                auto_trim: true,
                padding_percent: 10,
                aspect_mode: AspectRatioMode::Portrait4x5,
                bg_solid: true,
                bg_rgb: [255, 255, 255],
                output_jpg: true,
                jpg_quality: 90,
                print_alpha_mode: PrintAlphaMode::Standard,
                halftone_dot_px: 3,
            },
        )
        .expect("4:5 JPG must succeed");
        assert!(jpg.starts_with(&[0xFF, 0xD8, 0xFF]));
        assert!(jpg.ends_with(&[0xFF, 0xD9]));
    }

    #[test]
    fn guards_rlib_speckle_threshold_above_32_and_invalid_thumbnail_inputs() {
        // 40-pixel isolated component with min_speckle_px = 50 must cleanly clear without panicking
        let w = 20;
        let h = 20;
        let mut alpha = vec![0u8; w * h];
        for y in 2..7 {
            for x in 2..10 {
                alpha[y * w + x] = 200; // 5x8 = 40 pixels
            }
        }
        let (_bbox, removed) = filter_speckles_with_trimap(&mut alpha, None, w, h, 50, 12);
        assert_eq!(removed, 1);
        assert_eq!(alpha[3 * w + 3], 0);

        // Mismatched slice or zero dimensions in thumbnail downscale must return empty safely
        let (empty_buf, ew, eh) = downscale_straight_rgba_thumbnail(&[0u8; 7], 4, 4, 32);
        assert!(empty_buf.is_empty() && ew == 0 && eh == 0);
        let (zero_buf, zw, zh) = downscale_straight_rgba_thumbnail(&[], 0, 10, 32);
        assert!(zero_buf.is_empty() && zw == 0 && zh == 0);
    }

    #[test]
    fn blue_noise_matrix_has_exact_uniform_histogram_and_dtf_modes_match_print_physics() {
        // 1. Verify exact 16x uniform histogram across all 256 byte thresholds
        let mut counts = [0u16; 256];
        for &v in &BLUE_NOISE_64X64 {
            counts[usize::from(v)] += 1;
        }
        for (val, &cnt) in counts.iter().enumerate() {
            assert_eq!(cnt, 16, "BLUE_NOISE_64X64 must contain value {val} exactly 16 times");
        }

        // 2. DtfSafe: zeroes faint haze (alpha < 38), snaps >= 184 to 255, monotonic in between
        let w = 256usize;
        let h = 4usize;
        let mut ramp_rgba = vec![0u8; w * h * 4];
        for y in 0..h {
            for x in 0..w {
                let i = (y * w + x) * 4;
                ramp_rgba[i..i + 4].copy_from_slice(&[240, 80, 40, x as u8]);
            }
        }
        let dtf_safe_png = apply_export_preset(
            &ramp_rgba,
            w,
            h,
            CleanAlphaBBox {
                x: 0,
                y: 0,
                width: w as u32,
                height: h as u32,
            },
            ExportPresetOptions {
                auto_trim: false,
                padding_percent: 0,
                aspect_mode: AspectRatioMode::Original,
                bg_solid: false,
                bg_rgb: [255, 255, 255],
                output_jpg: false,
                jpg_quality: 92,
                print_alpha_mode: PrintAlphaMode::DtfSafe,
                halftone_dot_px: 3,
            },
        )
        .expect("DtfSafe PNG must succeed");
        let (safe_dec, _, _) = decode_straight_rgba_png(&dtf_safe_png).expect("decode DtfSafe");
        let mut prev_a = 0u8;
        for x in 0..256 {
            let a = safe_dec[x * 4 + 3];
            assert!(a >= prev_a, "DtfSafe ramp must be monotonic at x={x}: {a} < {prev_a}");
            prev_a = a;
            if x < 38 {
                assert_eq!(
                    &safe_dec[x * 4..x * 4 + 4],
                    &[0, 0, 0, 0],
                    "DtfSafe must clear alpha < 38 at x={x}"
                );
            } else if x >= 184 {
                assert_eq!(a, 255, "DtfSafe must snap alpha >= 184 to 255 at x={x}");
            }
        }

        // 3. DtfHalftone: strictly binary {0, 255} across dot pitches, exact coverage +/-1.5%,
        //    and zero salt dust for faint noise alpha=4
        for &dot_px in &[1u8, 3u8, 4u8] {
            let hw = 192usize;
            let hh = 192usize;
            for &target_a in &[4u8, 64u8, 128u8, 192u8, 252u8] {
                let mut patch = vec![0u8; hw * hh * 4];
                for px in patch.as_chunks_mut::<4>().0 {
                    *px = [220, 45, 90, target_a];
                }
                let ht_png = apply_export_preset(
                    &patch,
                    hw,
                    hh,
                    CleanAlphaBBox {
                        x: 0,
                        y: 0,
                        width: hw as u32,
                        height: hh as u32,
                    },
                    ExportPresetOptions {
                        auto_trim: false,
                        padding_percent: 0,
                        aspect_mode: AspectRatioMode::Original,
                        bg_solid: false,
                        bg_rgb: [255, 255, 255],
                        output_jpg: false,
                        jpg_quality: 92,
                        print_alpha_mode: PrintAlphaMode::DtfHalftone,
                        halftone_dot_px: dot_px,
                    },
                )
                .expect("DtfHalftone PNG must succeed");
                let (ht_dec, _, _) =
                    decode_straight_rgba_png(&ht_png).expect("decode DtfHalftone");

                let mut solid_cnt = 0usize;
                for px in ht_dec.as_chunks::<4>().0 {
                    assert!(
                        px[3] == 0 || px[3] == 255,
                        "DtfHalftone must emit strictly binary alpha {{0, 255}}, got {}",
                        px[3]
                    );
                    if px[3] == 255 {
                        solid_cnt += 1;
                        assert_eq!(
                            &px[0..3],
                            &[220, 45, 90],
                            "DtfHalftone opaque dots must preserve straight RGB"
                        );
                    } else {
                        assert_eq!(*px, [0, 0, 0, 0], "DtfHalftone zero pixels must clear RGB");
                    }
                }

                let coverage = solid_cnt as f64 / (hw * hh) as f64;
                if target_a < 8 {
                    assert_eq!(solid_cnt, 0, "DtfHalftone must emit 0 stray dots for alpha={target_a}");
                } else if target_a >= 248 {
                    assert_eq!(solid_cnt, hw * hh, "DtfHalftone must emit 100% solid for alpha={target_a}");
                } else {
                    let expected = f64::from(target_a) / 255.0;
                    assert!(
                        (coverage - expected).abs() <= 0.015,
                        "DtfHalftone dot={dot_px} alpha={target_a}: coverage {coverage:.4} drifted from {expected:.4}"
                    );
                }
            }
        }
    }

    #[test]
    #[ignore = "Release benchmark: run with cargo test --release -- --ignored --nocapture"]
    fn bench_30_ecommerce_preset_reexports_under_5s() {
        let w = 1200usize;
        let h = 1200usize;
        let mut rgba = vec![0u8; w * h * 4];
        for y in 150..1050 {
            for x in 250..950 {
                let i = (y * w + x) * 4;
                rgba[i] = ((x * 255) / w) as u8;
                rgba[i + 1] = ((y * 255) / h) as u8;
                rgba[i + 2] = 160;
                rgba[i + 3] = 255;
            }
        }
        let base_png =
            encode_straight_rgba_png(&rgba, w as u32, h as u32).expect("encode synthetic base.png");
        let bbox = CleanAlphaBBox {
            x: 250,
            y: 150,
            width: 700,
            height: 900,
        };
        let opts = ExportPresetOptions {
            auto_trim: true,
            padding_percent: 10,
            aspect_mode: AspectRatioMode::Square1x1,
            bg_solid: true,
            bg_rgb: [255, 255, 255],
            output_jpg: true,
            jpg_quality: 92,
            print_alpha_mode: PrintAlphaMode::Standard,
            halftone_dot_px: 3,
        };

        let t0 = std::time::Instant::now();
        let mut total_bytes = 0usize;
        for _ in 0..30 {
            let (decoded, dw, dh) = decode_straight_rgba_png(&base_png).expect("decode base.png");
            let jpg = apply_export_preset(&decoded, dw as usize, dh as usize, bbox, opts)
                .expect("export 1:1 white JPG");
            total_bytes += jpg.len();
        }
        let elapsed = t0.elapsed();
        println!(
            "[M4 Bench] 30x 1200x1200 Auto-Trim + 10% Pad + 1:1 White JPG: {:.1} ms (total {} KB)",
            elapsed.as_secs_f64() * 1000.0,
            total_bytes / 1024
        );
        assert!(
            elapsed.as_secs_f64() < 5.0,
            "30 preset re-exports took {:?}, exceeding 5s AC",
            elapsed
        );
    }
}
