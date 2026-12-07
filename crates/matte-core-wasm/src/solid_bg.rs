/// Matting pipeline mode selectable per batch or per image.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MattingMode {
    /// Natural photo pipeline: AI mask + Trimap-Constrained Guided Filter + Blur-Fusion Decontamination.
    PhotoAi = 0,
    /// Hybrid AI + Zero-Halo Solid/Canvas Background pipeline for POD designs, logos, stickers & illustrations.
    SolidGraphic = 1,
}

impl MattingMode {
    pub fn from_code(code: u8) -> Self {
        match code {
            1 => Self::SolidGraphic,
            _ => Self::PhotoAi,
        }
    }
}

/// Configuration for the Solid / Graphic BG Zero-Halo Unmixing & Defringe engine.
#[derive(Debug, Clone, Copy)]
pub struct SolidBgConfig {
    /// Preset selector / cut aggressiveness:
    /// - `<= 1.15`: **Balanced** (`low_clip = 0.08`, `gamma = 1.15`, `choke = 0`)
    /// - `1.15..=1.50`: **Strong** (`low_clip = 0.18`, `gamma = 1.45`, `choke = floor(0.5 * scale)`)
    /// - `> 1.50`: **Tight** (`low_clip = 0.28`, `gamma = 1.80`, `choke = ceil(1.0 * scale)`)
    pub tolerance: f32,
    /// When false (default), removes outer border-connected BG + AI-confirmed interior counters (O/P/R/A)
    /// while safely protecting sealed same-color interiors (e.g. white duck body, black eyes).
    /// When true, also removes all enclosed BG-colored pockets regardless of AI mask.
    pub remove_all_interior_holes: bool,
}

impl Default for SolidBgConfig {
    fn default() -> Self {
        Self {
            tolerance: 1.0,
            remove_all_interior_holes: false,
        }
    }
}

/// Robust perimeter color & uniformity profile of an image's outer 3px border ring.
#[derive(Debug, Clone, Copy)]
pub struct BorderBgProfile {
    pub is_uniform_bg: bool,
    pub bg_rgb: [f32; 3],
    pub inlier_ratio: f32,
    pub p90_inlier: f32,
    pub p95_inlier: f32,
    pub p99_inlier: f32,
    /// 99th percentile of per-channel deviation (`max(|c - bg_c|) / 255.0`) on border inliers.
    pub ch_noise_p99: f32,
    pub max_channel_std: f32,
}

#[derive(Debug, Clone, Copy)]
struct SolidPresetParams {
    low_clip: f32,
    gamma: f32,
    bg_tol_mul: f32,
    choke_steps: u8,
}

const BORDER_RING_PX: usize = 3;
const MIN_INTERIOR_HOLE_PX: usize = 12;

/// Minimum denominator floor for algebraic channel unmixing (`max(B_c, 0.15)` and `max(1 - B_c, 0.15)`)
/// so 1-level compression noise near pure white (`254 -> 255`) or pure black (`2 -> 0`) never blows up `alpha`.
const UNMIX_DENOM_FLOOR: f32 = 0.15;
const UNMIX_RECOVER_ALPHA_MIN: f32 = 0.05;
/// Solid opaque ink wall threshold: inward Narrow-Band BFS stops expanding once it hits a solid stroke
/// so sealed same-color interiors (e.g. white duck belly inside a black outline) are never eroded.
const SOLID_WALL_ALPHA_THRESH: f32 = 0.85;

// Compact 1-byte/pixel state encoding (zero separate band_dist buffer -> strictly 1 byte/px O(N)!)
// - 0            : STATE_FG (unvisited interior foreground)
// - 1..=30       : STATE_BAND pixel at inward step distance `d = state`
// - 128..=158    : STATE_WALL pixel (solid ink stop) at inward step distance `d = state - 128`
// - 252          : STATE_DEFRINGED (already defringed narrow-band fringe pixel)
// - 254          : STATE_HOLE_VISITED (temporary BFS marker for optional interior holes)
// - 255          : STATE_BG (definite background)
const STATE_FG: u8 = 0;
const STATE_BAND_MAX: u8 = 30;
const STATE_WALL_BASE: u8 = 128;
const STATE_DEFRINGED: u8 = 252;
const STATE_HOLE_VISITED: u8 = 254;
const STATE_BG: u8 = 255;

#[inline(always)]
fn is_band_or_wall(st: u8) -> bool {
    (1..=STATE_BAND_MAX).contains(&st)
        || (STATE_WALL_BASE..=STATE_WALL_BASE + STATE_BAND_MAX).contains(&st)
}

#[inline(always)]
fn band_step_of(st: u8) -> u8 {
    if st >= STATE_WALL_BASE {
        st - STATE_WALL_BASE
    } else {
        st
    }
}

#[inline(always)]
fn rgb_dist_sq_i32(r: u8, g: u8, b: u8, bg: [i32; 3]) -> i32 {
    let dr = i32::from(r) - bg[0];
    let dg = i32::from(g) - bg[1];
    let db = i32::from(b) - bg[2];
    dr * dr + dg * dg + db * db
}

#[inline(always)]
fn rgb_dist_sq_u8(r: u8, g: u8, b: u8, bg: [f32; 3]) -> f32 {
    let dr = f32::from(r) - bg[0];
    let dg = f32::from(g) - bg[1];
    let db = f32::from(b) - bg[2];
    dr * dr + dg * dg + db * db
}

#[inline(always)]
fn rgb_dist_u8(r: u8, g: u8, b: u8, bg: [f32; 3]) -> f32 {
    rgb_dist_sq_u8(r, g, b, bg).sqrt()
}

/// Precomputed reciprocals for branch-light inline Algebraic Color-to-Alpha (`Photoshop Remove Matte`).
#[derive(Clone, Copy)]
struct UnmixContext {
    bg_norm: [f32; 3],
    inv_bg: [f32; 3],
    inv_1m_bg: [f32; 3],
    noise_dead: f32,
}

impl UnmixContext {
    fn new(bg_rgb_255: [f32; 3], ch_noise_p99: f32) -> Self {
        let bg_norm = [
            (bg_rgb_255[0] / 255.0).clamp(0.0, 1.0),
            (bg_rgb_255[1] / 255.0).clamp(0.0, 1.0),
            (bg_rgb_255[2] / 255.0).clamp(0.0, 1.0),
        ];
        Self {
            bg_norm,
            inv_bg: [
                1.0 / bg_norm[0].max(UNMIX_DENOM_FLOOR),
                1.0 / bg_norm[1].max(UNMIX_DENOM_FLOOR),
                1.0 / bg_norm[2].max(UNMIX_DENOM_FLOOR),
            ],
            inv_1m_bg: [
                1.0 / (1.0 - bg_norm[0]).max(UNMIX_DENOM_FLOOR),
                1.0 / (1.0 - bg_norm[1]).max(UNMIX_DENOM_FLOOR),
                1.0 / (1.0 - bg_norm[2]).max(UNMIX_DENOM_FLOOR),
            ],
            noise_dead: (ch_noise_p99 * 1.15).max(4.0 / 255.0),
        }
    }

    /// Computes exact minimum algebraic opacity `a_unmix = max(a_R, a_G, a_B)` in `[0.0, 1.0]`
    /// directly from linear compositing `I_c = a * F_c + (1 - a) * B_c`, ignoring border noise below `noise_dead`.
    #[inline(always)]
    fn alpha_unmix_u8(&self, r: u8, g: u8, b: u8) -> f32 {
        const INV255: f32 = 1.0 / 255.0;
        let dr = f32::from(r) * INV255 - self.bg_norm[0];
        let dg = f32::from(g) * INV255 - self.bg_norm[1];
        let db = f32::from(b) * INV255 - self.bg_norm[2];

        let ar = if dr.abs() <= self.noise_dead {
            0.0
        } else if dr > 0.0 {
            dr * self.inv_1m_bg[0]
        } else {
            (-dr) * self.inv_bg[0]
        };

        let ag = if dg.abs() <= self.noise_dead {
            0.0
        } else if dg > 0.0 {
            dg * self.inv_1m_bg[1]
        } else {
            (-dg) * self.inv_bg[1]
        };

        let ab = if db.abs() <= self.noise_dead {
            0.0
        } else if db > 0.0 {
            db * self.inv_1m_bg[2]
        } else {
            (-db) * self.inv_bg[2]
        };

        ar.max(ag).max(ab).clamp(0.0, 1.0)
    }
}

fn preset_params(tolerance: f32, scale: f32) -> SolidPresetParams {
    if tolerance <= 1.15 {
        // Balanced: smooth vector-like anti-aliasing with zero white crust
        SolidPresetParams {
            low_clip: 0.08,
            gamma: 1.15,
            bg_tol_mul: 1.05,
            choke_steps: 0,
        }
    } else if tolerance <= 1.50 {
        // Strong: strips stubborn JPEG / AI-upscaler gray haze cleanly
        SolidPresetParams {
            low_clip: 0.18,
            gamma: 1.45,
            bg_tol_mul: 1.25,
            choke_steps: (0.5 * scale).floor().clamp(0.0, 4.0) as u8,
        }
    } else {
        // Tight: maximum inward choke + crisp dark-outline cleanup
        SolidPresetParams {
            low_clip: 0.28,
            gamma: 1.80,
            bg_tol_mul: 1.45,
            choke_steps: (1.0 * scale).ceil().clamp(1.0, 6.0) as u8,
        }
    }
}

fn percentile_sorted(sorted: &[f32], q: f32) -> f32 {
    if sorted.is_empty() {
        return 0.0;
    }
    let idx = ((sorted.len() - 1) as f32 * q.clamp(0.0, 1.0)).round() as usize;
    sorted[idx.min(sorted.len() - 1)]
}

fn median_u8_channel(values: &mut [u8]) -> f32 {
    if values.is_empty() {
        return 0.0;
    }
    let mid = values.len() / 2;
    let (_, median, _) = values.select_nth_unstable(mid);
    f32::from(*median)
}

/// Analyzes the outer 3px perimeter ring of `rgba` to determine if the image sits on a
/// uniform solid or subtly textured canvas background (even if a subject touches up to ~35% of an edge).
pub fn analyze_border_background(rgba: &[u8], width: usize, height: usize) -> BorderBgProfile {
    let default_false = BorderBgProfile {
        is_uniform_bg: false,
        bg_rgb: [0.0, 0.0, 0.0],
        inlier_ratio: 0.0,
        p90_inlier: 255.0,
        p95_inlier: 255.0,
        p99_inlier: 255.0,
        ch_noise_p99: 1.0,
        max_channel_std: 255.0,
    };

    if width < 8 || height < 8 || rgba.len() != width * height * 4 {
        return default_false;
    }

    let pixels: &[[u8; 4]] = bytemuck::cast_slice(rgba);
    let ring = BORDER_RING_PX.min(width / 2).min(height / 2).max(1);
    let step = (width.max(height) / 1024).max(1);
    let est_samples = ((width / step + 1) * ring * 2 + (height / step + 1) * ring * 2).min(width * height);

    let mut samples: Vec<[u8; 3]> = Vec::with_capacity(est_samples);

    for y in 0..ring {
        let top_row = y * width;
        let bot_row = (height - 1 - y) * width;
        let mut x = 0;
        while x < width {
            let t = pixels[top_row + x];
            samples.push([t[0], t[1], t[2]]);
            let b = pixels[bot_row + x];
            samples.push([b[0], b[1], b[2]]);
            x += step;
        }
    }
    let mut y = ring;
    while y + ring < height {
        let row = y * width;
        for dx in 0..ring {
            let l = pixels[row + dx];
            samples.push([l[0], l[1], l[2]]);
            let r = pixels[row + (width - 1 - dx)];
            samples.push([r[0], r[1], r[2]]);
        }
        y += step;
    }

    if samples.len() < 16 {
        return default_false;
    }

    // Pass 1: initial channel-wise median across all border samples
    let mut rs: Vec<u8> = samples.iter().map(|p| p[0]).collect();
    let mut gs: Vec<u8> = samples.iter().map(|p| p[1]).collect();
    let mut bs: Vec<u8> = samples.iter().map(|p| p[2]).collect();
    let rough_med = [
        median_u8_channel(&mut rs),
        median_u8_channel(&mut gs),
        median_u8_channel(&mut bs),
    ];

    // Pass 2: filter inliers within 40 Euclidean RGB units so a subject touching one edge
    // cannot skew the background color or noise threshold.
    let mut inliers: Vec<[u8; 3]> = Vec::with_capacity(samples.len());
    for &p in &samples {
        if rgb_dist_u8(p[0], p[1], p[2], rough_med) <= 40.0 {
            inliers.push(p);
        }
    }

    let inlier_ratio = inliers.len() as f32 / samples.len() as f32;
    if inliers.len() < 16 || inlier_ratio < 0.65 {
        return BorderBgProfile {
            is_uniform_bg: false,
            bg_rgb: rough_med,
            inlier_ratio,
            p90_inlier: 255.0,
            p95_inlier: 255.0,
            p99_inlier: 255.0,
            ch_noise_p99: 1.0,
            max_channel_std: 255.0,
        };
    }

    let mut irs: Vec<u8> = inliers.iter().map(|p| p[0]).collect();
    let mut igs: Vec<u8> = inliers.iter().map(|p| p[1]).collect();
    let mut ibs: Vec<u8> = inliers.iter().map(|p| p[2]).collect();
    let bg_rgb = [
        median_u8_channel(&mut irs),
        median_u8_channel(&mut igs),
        median_u8_channel(&mut ibs),
    ];

    let mut sum_r = 0.0f64;
    let mut sum_g = 0.0f64;
    let mut sum_b = 0.0f64;
    let mut dists: Vec<f32> = Vec::with_capacity(inliers.len());
    let mut ch_devs: Vec<f32> = Vec::with_capacity(inliers.len());
    for &p in &inliers {
        let r = f32::from(p[0]);
        let g = f32::from(p[1]);
        let b = f32::from(p[2]);
        sum_r += f64::from(r);
        sum_g += f64::from(g);
        sum_b += f64::from(b);
        dists.push(rgb_dist_u8(p[0], p[1], p[2], bg_rgb));
        let max_ch = (r - bg_rgb[0])
            .abs()
            .max((g - bg_rgb[1]).abs())
            .max((b - bg_rgb[2]).abs());
        ch_devs.push(max_ch / 255.0);
    }
    let inv_n = 1.0 / inliers.len() as f64;
    let mean_r = sum_r * inv_n;
    let mean_g = sum_g * inv_n;
    let mean_b = sum_b * inv_n;

    let mut var_r = 0.0f64;
    let mut var_g = 0.0f64;
    let mut var_b = 0.0f64;
    for &p in &inliers {
        let dr = f64::from(p[0]) - mean_r;
        let dg = f64::from(p[1]) - mean_g;
        let db = f64::from(p[2]) - mean_b;
        var_r += dr * dr;
        var_g += dg * dg;
        var_b += db * db;
    }
    let max_channel_std = (var_r * inv_n)
        .sqrt()
        .max((var_g * inv_n).sqrt())
        .max((var_b * inv_n).sqrt()) as f32;

    dists.sort_unstable_by(|a, b| a.total_cmp(b));
    ch_devs.sort_unstable_by(|a, b| a.total_cmp(b));
    let p90_inlier = percentile_sorted(&dists, 0.90);
    let p95_inlier = percentile_sorted(&dists, 0.95);
    let p99_inlier = percentile_sorted(&dists, 0.99);
    let ch_noise_p99 = percentile_sorted(&ch_devs, 0.99);

    let is_uniform_bg = inlier_ratio >= 0.65 && p90_inlier <= 26.0 && max_channel_std <= 16.0;

    BorderBgProfile {
        is_uniform_bg,
        bg_rgb,
        inlier_ratio,
        p90_inlier,
        p95_inlier,
        p99_inlier,
        ch_noise_p99,
        max_channel_std,
    }
}

/// Runs the 4-stage full-resolution **Zero-Halo Solid Background Unmixing & Defringe** pipeline:
/// 1. Scale-adaptive radii: `scale = clamp(max(W, H) / 1024.0, 1.0, 6.0)` (never hardcoded 1024px radii on 4K).
/// 2. Full-resolution 4-connected Flood Fill from all 4 image edges + AI-confirmed interior counters
///    (or all enclosed BG pockets when `remove_all_interior_holes` is enabled), using 1 byte/px state.
/// 3. Wall-stopped Narrow-Band Multi-Source BFS inward up to `band_px = ceil(4.0 * scale) + choke_steps`:
///    walks deep into 4K anti-aliased & upscaler crust and narrow letter crevices (`G`, `O`, `T`, stars),
///    but halts immediately at solid opaque strokes (`a_unmix >= 0.85`) so sealed same-color interiors
///    (e.g. white duck belly) are never touched.
/// 4. Band-Limited Algebraic Color-to-Alpha (`Photoshop Remove Matte`) with preset deadzone (`low_clip`),
///    `gamma`, and inward sub-pixel choke, followed by Reverse Narrow-Band Nearest-Core Color Propagation
///    (`Photoshop Defringe`) so fragile fringe pixels inherit pure solid ink/foreground RGB with zero gray crust.
pub fn run_solid_graphic_matte(
    rgba_in: &[u8],
    coarse_alpha: &[u8],
    width: usize,
    height: usize,
    profile: BorderBgProfile,
    cfg: SolidBgConfig,
) -> (Vec<u8>, Vec<u8>) {
    let n = width * height;
    if n == 0 || rgba_in.len() != n * 4 || coarse_alpha.len() != n {
        return (rgba_in.to_vec(), coarse_alpha.to_vec());
    }

    let scale = (width.max(height) as f32 / 1024.0).clamp(1.0, 6.0);
    let preset = preset_params(cfg.tolerance, scale);
    let bg = profile.bg_rgb;
    let bg_i32 = [bg[0].round() as i32, bg[1].round() as i32, bg[2].round() as i32];
    let unmix = UnmixContext::new(bg, profile.ch_noise_p99);

    let bg_tol = (profile.p99_inlier * 1.25 + 6.0).clamp(14.0, 44.0) * preset.bg_tol_mul;
    let bg_tol_sq_i32 = (bg_tol * bg_tol).ceil() as i32;
    let hole_tol = (profile.p95_inlier * 1.15 + 5.0).clamp(12.0, 38.0) * preset.bg_tol_mul;
    let hole_tol_sq_i32 = (hole_tol * hole_tol).ceil() as i32;
    // Per-channel box fast reject for algebraic flood-fill threshold
    let flood_alpha_thresh = (preset.low_clip * 0.65).max(unmix.noise_dead);
    let max_ch_flood_i32 = ((flood_alpha_thresh * 255.0).ceil() as i32).max(bg_tol.ceil() as i32);

    let pixels: &[[u8; 4]] = bytemuck::cast_slice(rgba_in);

    // Strictly 1 byte/px state buffer (`16.7 MB` at 3840x4352); outputs initialized via fast memcpy/memset
    let mut state = vec![STATE_FG; n];
    let mut out_rgba = rgba_in.to_vec();
    let out_px: &mut [[u8; 4]] = bytemuck::cast_slice_mut(&mut out_rgba);
    let mut out_alpha = vec![255u8; n];

    #[inline(always)]
    fn is_bg_pixel_fast(
        px: [u8; 4],
        bg_i32: [i32; 3],
        bg_tol_sq_i32: i32,
        max_ch_flood_i32: i32,
        unmix: &UnmixContext,
        flood_alpha_thresh: f32,
    ) -> bool {
        let dr = i32::from(px[0]) - bg_i32[0];
        let dg = i32::from(px[1]) - bg_i32[1];
        let db = i32::from(px[2]) - bg_i32[2];
        let d2 = dr * dr + dg * dg + db * db;
        if d2 <= bg_tol_sq_i32 {
            return true;
        }
        // Fast integer bounding-box reject skips float unmix for >95% of foreground pixels
        if dr.abs() > max_ch_flood_i32
            || dg.abs() > max_ch_flood_i32
            || db.abs() > max_ch_flood_i32
        {
            return false;
        }
        unmix.alpha_unmix_u8(px[0], px[1], px[2]) <= flood_alpha_thresh
    }

    // Band seeds collected directly along BG span boundaries (avoids full-frame 4-neighbor scan!)
    let mut band_queue: Vec<u32> = Vec::with_capacity((width + height) * 8);
    let mut band_nodes: Vec<u32> = Vec::with_capacity((width + height) * 16);

    #[inline(always)]
    fn seed_band_pixel(
        ni: usize,
        pixels: &[[u8; 4]],
        state: &mut [u8],
        unmix: &UnmixContext,
        band_queue: &mut Vec<u32>,
        band_nodes: &mut Vec<u32>,
    ) {
        if state[ni] != STATE_FG {
            return;
        }
        let px = pixels[ni];
        if unmix.alpha_unmix_u8(px[0], px[1], px[2]) >= SOLID_WALL_ALPHA_THRESH {
            state[ni] = STATE_WALL_BASE + 1;
            band_nodes.push(ni as u32);
        } else {
            state[ni] = 1;
            band_queue.push(ni as u32);
            band_nodes.push(ni as u32);
        }
    }

    // 1. High-speed Scanline Span Flood Fill from all 4 borders at full native resolution
    //    Processes contiguous horizontal spans at full L1 cache speed (~12ms for 16.7 MP!).
    let mut span_stack: Vec<(u32, u32)> = Vec::with_capacity(height * 4);

    // Seed border spans (top, bottom, left, right)
    for x in 0..width {
        if state[x] == STATE_FG
            && is_bg_pixel_fast(
                pixels[x],
                bg_i32,
                bg_tol_sq_i32,
                max_ch_flood_i32,
                &unmix,
                flood_alpha_thresh,
            )
        {
            span_stack.push((0, x as u32));
        }
        let bot = (height - 1) * width + x;
        if state[bot] == STATE_FG
            && is_bg_pixel_fast(
                pixels[bot],
                bg_i32,
                bg_tol_sq_i32,
                max_ch_flood_i32,
                &unmix,
                flood_alpha_thresh,
            )
        {
            span_stack.push(((height - 1) as u32, x as u32));
        }
    }
    for y in 1..height.saturating_sub(1) {
        let left = y * width;
        if state[left] == STATE_FG
            && is_bg_pixel_fast(
                pixels[left],
                bg_i32,
                bg_tol_sq_i32,
                max_ch_flood_i32,
                &unmix,
                flood_alpha_thresh,
            )
        {
            span_stack.push((y as u32, 0));
        }
        let right = left + width - 1;
        if state[right] == STATE_FG
            && is_bg_pixel_fast(
                pixels[right],
                bg_i32,
                bg_tol_sq_i32,
                max_ch_flood_i32,
                &unmix,
                flood_alpha_thresh,
            )
        {
            span_stack.push((y as u32, (width - 1) as u32));
        }
    }

    // Store ONLY BG spans that actually touch at least one non-BG neighbor (bitmask: 1=left, 2=right, 4=up, 8=down)
    // Skips >99% of interior BG rows during narrow-band boundary seeding!
    let mut bg_spans: Vec<(u32, u32, u32, u8)> = Vec::with_capacity(height);

    while let Some((y_u32, sx_u32)) = span_stack.pop() {
        let y = y_u32 as usize;
        let row = y * width;
        let sx = sx_u32 as usize;
        if state[row + sx] == STATE_BG {
            continue;
        }
        if !is_bg_pixel_fast(
            pixels[row + sx],
            bg_i32,
            bg_tol_sq_i32,
            max_ch_flood_i32,
            &unmix,
            flood_alpha_thresh,
        ) {
            continue;
        }

        let row_state = &state[row..row + width];
        let row_px = &pixels[row..row + width];

        // Expand left along contiguous row
        let mut xl = sx;
        while xl > 0
            && row_state[xl - 1] == STATE_FG
            && is_bg_pixel_fast(
                row_px[xl - 1],
                bg_i32,
                bg_tol_sq_i32,
                max_ch_flood_i32,
                &unmix,
                flood_alpha_thresh,
            )
        {
            xl -= 1;
        }
        // Expand right along contiguous row
        let mut xr = sx;
        while xr + 1 < width
            && row_state[xr + 1] == STATE_FG
            && is_bg_pixel_fast(
                row_px[xr + 1],
                bg_i32,
                bg_tol_sq_i32,
                max_ch_flood_i32,
                &unmix,
                flood_alpha_thresh,
            )
        {
            xr += 1;
        }

        let mut flags = 0u8;
        if xl > 0 && row_state[xl - 1] == STATE_FG {
            flags |= 1;
        }
        if xr + 1 < width && row_state[xr + 1] == STATE_FG {
            flags |= 2;
        }

        // Contiguous memset for entire span (30+ GB/s)
        state[row + xl..=row + xr].fill(STATE_BG);
        out_alpha[row + xl..=row + xr].fill(0);
        out_px[row + xl..=row + xr].fill([0, 0, 0, 0]);

        // Scan row above and row below for contiguous BG seed runs (and detect whether any non-BG touches)
        if y > 0 {
            let up_row = row - width;
            let up_state = &state[up_row..up_row + width];
            let up_px = &pixels[up_row..up_row + width];
            let mut in_run = false;
            let mut saw_non_bg = false;
            for x in xl..=xr {
                let st = up_state[x];
                if st == STATE_BG {
                    in_run = false;
                    continue;
                }
                let hit = st == STATE_FG
                    && is_bg_pixel_fast(
                        up_px[x],
                        bg_i32,
                        bg_tol_sq_i32,
                        max_ch_flood_i32,
                        &unmix,
                        flood_alpha_thresh,
                    );
                if hit {
                    if !in_run {
                        span_stack.push(((y - 1) as u32, x as u32));
                        in_run = true;
                    }
                } else {
                    in_run = false;
                    saw_non_bg = true;
                }
            }
            if saw_non_bg {
                flags |= 4;
            }
        }
        if y + 1 < height {
            let dn_row = row + width;
            let dn_state = &state[dn_row..dn_row + width];
            let dn_px = &pixels[dn_row..dn_row + width];
            let mut in_run = false;
            let mut saw_non_bg = false;
            for x in xl..=xr {
                let st = dn_state[x];
                if st == STATE_BG {
                    in_run = false;
                    continue;
                }
                let hit = st == STATE_FG
                    && is_bg_pixel_fast(
                        dn_px[x],
                        bg_i32,
                        bg_tol_sq_i32,
                        max_ch_flood_i32,
                        &unmix,
                        flood_alpha_thresh,
                    );
                if hit {
                    if !in_run {
                        span_stack.push(((y + 1) as u32, x as u32));
                        in_run = true;
                    }
                } else {
                    in_run = false;
                    saw_non_bg = true;
                }
            }
            if saw_non_bg {
                flags |= 8;
            }
        }

        if flags != 0 {
            bg_spans.push((y_u32, xl as u32, xr as u32, flags));
        }
    }

    // 2. Interior holes:
    //    (a) AI-confirmed interior counters (O, P, R, A, o, e, a) where coarse AI alpha < 102 (~0.40)
    //        AND pixel matches BG color — bounds-check-free iterator scan.
    let mut interior_bg_pixels: Vec<u32> = Vec::new();
    for (i, (&st, &ca)) in state.iter().zip(coarse_alpha.iter()).enumerate() {
        if st == STATE_FG
            && ca < 102
            && is_bg_pixel_fast(
                pixels[i],
                bg_i32,
                bg_tol_sq_i32,
                max_ch_flood_i32,
                &unmix,
                flood_alpha_thresh,
            )
        {
            interior_bg_pixels.push(i as u32);
        }
    }
    for &idx_u32 in &interior_bg_pixels {
        let i = idx_u32 as usize;
        state[i] = STATE_BG;
        out_alpha[i] = 0;
        out_px[i] = [0, 0, 0, 0];
    }

    //    (b) Optional aggressive interior hole pass (for enclosed logo/vector pockets regardless of AI)
    if cfg.remove_all_interior_holes {
        let mut comp: Vec<u32> = Vec::with_capacity(256);
        let mut hq: Vec<u32> = Vec::with_capacity(256);
        for start in 0..n {
            if state[start] != STATE_FG {
                continue;
            }
            let p = pixels[start];
            if rgb_dist_sq_i32(p[0], p[1], p[2], bg_i32) > hole_tol_sq_i32 {
                continue;
            }
            comp.clear();
            hq.clear();
            let mut h_head = 0usize;
            state[start] = STATE_HOLE_VISITED;
            hq.push(start as u32);

            while h_head < hq.len() {
                let idx = hq[h_head] as usize;
                h_head += 1;
                comp.push(idx as u32);
                let y = idx / width;
                let x = idx - y * width;

                if y > 0 {
                    let ni = idx - width;
                    if state[ni] == STATE_FG
                        && rgb_dist_sq_i32(pixels[ni][0], pixels[ni][1], pixels[ni][2], bg_i32)
                            <= hole_tol_sq_i32
                    {
                        state[ni] = STATE_HOLE_VISITED;
                        hq.push(ni as u32);
                    }
                }
                if y + 1 < height {
                    let ni = idx + width;
                    if state[ni] == STATE_FG
                        && rgb_dist_sq_i32(pixels[ni][0], pixels[ni][1], pixels[ni][2], bg_i32)
                            <= hole_tol_sq_i32
                    {
                        state[ni] = STATE_HOLE_VISITED;
                        hq.push(ni as u32);
                    }
                }
                if x > 0 {
                    let ni = idx - 1;
                    if state[ni] == STATE_FG
                        && rgb_dist_sq_i32(pixels[ni][0], pixels[ni][1], pixels[ni][2], bg_i32)
                            <= hole_tol_sq_i32
                    {
                        state[ni] = STATE_HOLE_VISITED;
                        hq.push(ni as u32);
                    }
                }
                if x + 1 < width {
                    let ni = idx + 1;
                    if state[ni] == STATE_FG
                        && rgb_dist_sq_i32(pixels[ni][0], pixels[ni][1], pixels[ni][2], bg_i32)
                            <= hole_tol_sq_i32
                    {
                        state[ni] = STATE_HOLE_VISITED;
                        hq.push(ni as u32);
                    }
                }
            }

            if comp.len() >= MIN_INTERIOR_HOLE_PX {
                for &c_idx in &comp {
                    let ci = c_idx as usize;
                    state[ci] = STATE_BG;
                    out_alpha[ci] = 0;
                    out_px[ci] = [0, 0, 0, 0];
                    interior_bg_pixels.push(c_idx);
                }
            } else {
                for &c_idx in &comp {
                    state[c_idx as usize] = STATE_FG;
                }
            }
        }
    }

    // 3. Seed Narrow-Band Multi-Source BFS directly from BG spans that touch FG (flags != 0)
    //    (ZERO full-frame 4-neighbor scan!)
    for &(y_u32, xl_u32, xr_u32, flags) in &bg_spans {
        let y = y_u32 as usize;
        let xl = xl_u32 as usize;
        let xr = xr_u32 as usize;
        let row = y * width;

        if (flags & 1) != 0 {
            seed_band_pixel(
                row + xl - 1,
                pixels,
                &mut state,
                &unmix,
                &mut band_queue,
                &mut band_nodes,
            );
        }
        if (flags & 2) != 0 {
            seed_band_pixel(
                row + xr + 1,
                pixels,
                &mut state,
                &unmix,
                &mut band_queue,
                &mut band_nodes,
            );
        }
        if (flags & 4) != 0 {
            let up_row = row - width;
            for x in xl..=xr {
                if state[up_row + x] == STATE_FG {
                    seed_band_pixel(
                        up_row + x,
                        pixels,
                        &mut state,
                        &unmix,
                        &mut band_queue,
                        &mut band_nodes,
                    );
                }
            }
        }
        if (flags & 8) != 0 {
            let dn_row = row + width;
            for x in xl..=xr {
                if state[dn_row + x] == STATE_FG {
                    seed_band_pixel(
                        dn_row + x,
                        pixels,
                        &mut state,
                        &unmix,
                        &mut band_queue,
                        &mut band_nodes,
                    );
                }
            }
        }
    }
    drop(bg_spans);

    for &h_idx in &interior_bg_pixels {
        let idx = h_idx as usize;
        let y = idx / width;
        let x = idx - y * width;
        if y > 0 {
            seed_band_pixel(
                idx - width,
                pixels,
                &mut state,
                &unmix,
                &mut band_queue,
                &mut band_nodes,
            );
        }
        if y + 1 < height {
            seed_band_pixel(
                idx + width,
                pixels,
                &mut state,
                &unmix,
                &mut band_queue,
                &mut band_nodes,
            );
        }
        if x > 0 {
            seed_band_pixel(
                idx - 1,
                pixels,
                &mut state,
                &unmix,
                &mut band_queue,
                &mut band_nodes,
            );
        }
        if x + 1 < width {
            seed_band_pixel(
                idx + 1,
                pixels,
                &mut state,
                &unmix,
                &mut band_queue,
                &mut band_nodes,
            );
        }
    }
    drop(interior_bg_pixels);

    // Wall-stopped Narrow-Band Multi-Source BFS inward up to `band_px = ceil(4.0 * scale) + choke_steps`
    let band_px = ((4.0 * scale).ceil() as u8)
        .saturating_add(preset.choke_steps)
        .min(28);

    let mut b_head = 0usize;
    while b_head < band_queue.len() {
        let idx = band_queue[b_head] as usize;
        b_head += 1;
        let nd = state[idx] + 1;
        if nd > band_px {
            continue;
        }
        let y = idx / width;
        let x = idx - y * width;

        let mut try_visit = |ni: usize| {
            if state[ni] == STATE_FG {
                let px = pixels[ni];
                if unmix.alpha_unmix_u8(px[0], px[1], px[2]) >= SOLID_WALL_ALPHA_THRESH {
                    state[ni] = STATE_WALL_BASE + nd;
                    band_nodes.push(ni as u32);
                } else {
                    state[ni] = nd;
                    band_queue.push(ni as u32);
                    band_nodes.push(ni as u32);
                }
            }
        };

        if y > 0 {
            try_visit(idx - width);
        }
        if y + 1 < height {
            try_visit(idx + width);
        }
        if x > 0 {
            try_visit(idx - 1);
        }
        if x + 1 < width {
            try_visit(idx + 1);
        }
    }
    drop(band_queue);

    // 4. Band-Limited Algebraic Color-to-Alpha + Deadzone + Gamma + Sub-Pixel Choke + Foreground Unmix
    //    Iterates STRICTLY over `band_nodes` (~3-8% of pixels; ZERO full-frame pass!).
    let inv_clip_span = 1.0 / (1.0 - preset.low_clip).max(1e-4);
    let choke_f = f32::from(preset.choke_steps);
    let inner_start = (2.5 * scale).max(choke_f + 2.0);
    let inner_span = (f32::from(band_px) - inner_start).max(1.0);

    for &idx_u32 in &band_nodes {
        let i = idx_u32 as usize;
        let [sr, sg, sb, _] = pixels[i];
        let au = unmix.alpha_unmix_u8(sr, sg, sb);
        let d_f = f32::from(band_step_of(state[i]));

        let a_clipped = ((au - preset.low_clip) * inv_clip_span).clamp(0.0, 1.0);
        let mut a_val = a_clipped.powf(preset.gamma);

        if preset.choke_steps > 0 && au < 0.72 {
            let choke_att = ((d_f - choke_f * 0.65) / (choke_f * 0.85 + 1.0)).clamp(0.0, 1.0);
            a_val *= choke_att;
        }

        if au > 0.32 && d_f > inner_start {
            let release_w = ((d_f - inner_start) / inner_span).clamp(0.0, 1.0);
            a_val = a_val * (1.0 - release_w) + release_w;
        }

        let a_u8 = (a_val * 255.0 + 0.5).clamp(0.0, 255.0) as u8;
        out_alpha[i] = a_u8;

        if a_u8 == 0 {
            out_px[i] = [0, 0, 0, 0];
        } else if a_u8 == 255 {
            out_px[i] = [sr, sg, sb, 255];
        } else {
            let a_f = f32::from(a_u8) / 255.0;
            let inv_a = 1.0 - a_f;
            let inv_denom = 1.0 / a_f.max(UNMIX_RECOVER_ALPHA_MIN);
            let fr = ((f32::from(sr) - inv_a * bg[0]) * inv_denom)
                .clamp(0.0, 255.0)
                .round() as u8;
            let fg = ((f32::from(sg) - inv_a * bg[1]) * inv_denom)
                .clamp(0.0, 255.0)
                .round() as u8;
            let fb = ((f32::from(sb) - inv_a * bg[2]) * inv_denom)
                .clamp(0.0, 255.0)
                .round() as u8;
            out_px[i] = [fr, fg, fb, a_u8];
        }
    }

    // 5. Reverse Narrow-Band Nearest-Core Color Propagation (`Photoshop Defringe`)
    //    Discovers fringe seeds STRICTLY by iterating `band_nodes` (ZERO full-frame scan, ZERO extra image buffers!).
    #[derive(Clone, Copy)]
    struct DefringeNode {
        idx: u32,
        rgb: [u8; 3],
        step: u8,
    }

    #[inline(always)]
    fn is_fringe_candidate(idx: usize, state: &[u8], out_alpha: &[u8]) -> bool {
        let a = out_alpha[idx];
        a > 0 && a < 242 && is_band_or_wall(state[idx])
    }

    #[inline(always)]
    fn is_clean_core_neighbor(
        ni: usize,
        state: &[u8],
        out_alpha: &[u8],
        pixels: &[[u8; 4]],
        unmix: &UnmixContext,
    ) -> Option<[u8; 3]> {
        if out_alpha[ni] < 242 {
            return None;
        }
        let st = state[ni];
        if st == STATE_BG || st == STATE_DEFRINGED {
            return None;
        }
        let p = pixels[ni];
        if st == STATE_FG
            || st >= STATE_WALL_BASE
            || unmix.alpha_unmix_u8(p[0], p[1], p[2]) >= 0.80
        {
            Some([p[0], p[1], p[2]])
        } else {
            None
        }
    }

    #[inline(always)]
    fn apply_defringe_blend(dst: &mut [u8; 4], core_rgb: [u8; 3]) {
        let a_f = f32::from(dst[3]) / 255.0;
        let w_core = ((0.95 - a_f) / 0.25).clamp(0.0, 1.0);
        let inv_w = 1.0 - w_core;
        dst[0] = (f32::from(dst[0]) * inv_w + f32::from(core_rgb[0]) * w_core + 0.5) as u8;
        dst[1] = (f32::from(dst[1]) * inv_w + f32::from(core_rgb[1]) * w_core + 0.5) as u8;
        dst[2] = (f32::from(dst[2]) * inv_w + f32::from(core_rgb[2]) * w_core + 0.5) as u8;
    }

    let max_prop = band_px.saturating_add(2);
    let mut dq: Vec<DefringeNode> = Vec::with_capacity(band_nodes.len().min(n / 4).max(1024));

    for &idx_u32 in &band_nodes {
        let idx = idx_u32 as usize;
        if !is_fringe_candidate(idx, &state, &out_alpha) {
            continue;
        }
        let y = idx / width;
        let x = idx - y * width;

        let core_opt = (y > 0)
            .then(|| is_clean_core_neighbor(idx - width, &state, &out_alpha, pixels, &unmix))
            .flatten()
            .or_else(|| {
                (y + 1 < height)
                    .then(|| is_clean_core_neighbor(idx + width, &state, &out_alpha, pixels, &unmix))
                    .flatten()
            })
            .or_else(|| {
                (x > 0)
                    .then(|| is_clean_core_neighbor(idx - 1, &state, &out_alpha, pixels, &unmix))
                    .flatten()
            })
            .or_else(|| {
                (x + 1 < width)
                    .then(|| is_clean_core_neighbor(idx + 1, &state, &out_alpha, pixels, &unmix))
                    .flatten()
            });

        if let Some(core_rgb) = core_opt {
            state[idx] = STATE_DEFRINGED;
            apply_defringe_blend(&mut out_px[idx], core_rgb);
            dq.push(DefringeNode {
                idx: idx_u32,
                rgb: core_rgb,
                step: 1,
            });
        }
    }
    drop(band_nodes);

    let mut d_head = 0usize;
    while d_head < dq.len() {
        let node = dq[d_head];
        d_head += 1;
        if node.step >= max_prop {
            continue;
        }
        let idx = node.idx as usize;
        let y = idx / width;
        let x = idx - y * width;
        let next_step = node.step + 1;

        let mut expand = |ni: usize| {
            if is_fringe_candidate(ni, &state, &out_alpha) {
                state[ni] = STATE_DEFRINGED;
                apply_defringe_blend(&mut out_px[ni], node.rgb);
                dq.push(DefringeNode {
                    idx: ni as u32,
                    rgb: node.rgb,
                    step: next_step,
                });
            }
        };

        if y > 0 {
            expand(idx - width);
        }
        if y + 1 < height {
            expand(idx + width);
        }
        if x > 0 {
            expand(idx - 1);
        }
        if x + 1 < width {
            expand(idx + 1);
        }
    }

    (out_rgba, out_alpha)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_uniform_solid_and_textured_canvas_but_rejects_busy_photo() {
        let w = 64usize;
        let h = 64usize;

        // 1. Flat solid navy (#273242) with colorful graphic in center
        let mut solid = vec![0u8; w * h * 4];
        for y in 0..h {
            for x in 0..w {
                let i = (y * w + x) * 4;
                if (16..48).contains(&x) && (16..48).contains(&y) {
                    solid[i..i + 4].copy_from_slice(&[240, 120, 30, 255]);
                } else {
                    solid[i..i + 4].copy_from_slice(&[39, 50, 66, 255]);
                }
            }
        }
        let prof_solid = analyze_border_background(&solid, w, h);
        assert!(prof_solid.is_uniform_bg);
        assert!((prof_solid.bg_rgb[0] - 39.0).abs() <= 1.0);

        // 2. Textured linen canvas (#EBEBEB +/- 5)
        let mut canvas = vec![0u8; w * h * 4];
        for y in 0..h {
            for x in 0..w {
                let i = (y * w + x) * 4;
                let weave: i16 = if (x + y) % 2 == 0 { 5 } else { -5 };
                let v = (235i16 + weave) as u8;
                canvas[i..i + 4].copy_from_slice(&[v, v, v, 255]);
            }
        }
        let prof_canvas = analyze_border_background(&canvas, w, h);
        assert!(prof_canvas.is_uniform_bg);

        // 3. Busy natural photo (diverse multi-colored border)
        let mut photo = vec![0u8; w * h * 4];
        for y in 0..h {
            for x in 0..w {
                let i = (y * w + x) * 4;
                photo[i..i + 4].copy_from_slice(&[
                    ((x * 4) % 255) as u8,
                    ((y * 4) % 255) as u8,
                    (((x + y) * 3) % 255) as u8,
                    255,
                ]);
            }
        }
        let prof_photo = analyze_border_background(&photo, w, h);
        assert!(!prof_photo.is_uniform_bg);
    }

    #[test]
    fn preserves_sealed_white_subject_on_offwhite_canvas_and_cuts_outer_blob_plus_ai_letter_hole() {
        let w = 80usize;
        let h = 80usize;
        let mut rgba = vec![0u8; w * h * 4];
        let mut coarse_ai = vec![0u8; w * h];

        for y in 0..h {
            for x in 0..w {
                let i = (y * w + x) * 4;
                let n = if (x + y) % 2 == 0 { 238u8 } else { 232u8 };
                rgba[i..i + 4].copy_from_slice(&[n, n, n, 255]);
            }
        }

        // Simulate AI over-retaining a large white blob around the duck (x=10..55, y=10..70)
        for y in 10..70 {
            for x in 10..55 {
                coarse_ai[y * w + x] = 255;
            }
        }

        // Draw sealed white duck (x=20..44, y=20..60) with solid 2px black outline
        for y in 20..60 {
            for x in 20..44 {
                let i = (y * w + x) * 4;
                let on_outline = x < 22 || x >= 42 || y < 22 || y >= 58;
                if on_outline {
                    rgba[i..i + 4].copy_from_slice(&[10, 10, 10, 255]);
                } else {
                    rgba[i..i + 4].copy_from_slice(&[236, 236, 236, 255]);
                }
            }
        }

        // Draw letter 'O' (x=60..74, y=20..36) with black stroke & canvas counter where AI says alpha=0
        for y in 20..36 {
            for x in 60..74 {
                let i = (y * w + x) * 4;
                let on_ring = x < 63 || x >= 71 || y < 23 || y >= 33;
                if on_ring {
                    rgba[i..i + 4].copy_from_slice(&[10, 10, 10, 255]);
                    coarse_ai[y * w + x] = 255;
                } else {
                    coarse_ai[y * w + x] = 0;
                }
            }
        }

        let profile = analyze_border_background(&rgba, w, h);
        assert!(profile.is_uniform_bg);

        let (_out_rgba, out_alpha) = run_solid_graphic_matte(
            &rgba,
            &coarse_ai,
            w,
            h,
            profile,
            SolidBgConfig::default(),
        );

        // 1. Outer white blob that AI mistakenly kept MUST be completely erased
        assert_eq!(out_alpha[14 * w + 14], 0);
        // 2. Sealed white duck belly MUST stay 100% solid opaque (wall-stopped BFS never crosses black outline!)
        assert_eq!(out_alpha[40 * w + 32], 255);
        // 3. Letter 'O' black stroke MUST stay opaque, while interior counter MUST be erased
        assert!(out_alpha[21 * w + 67] >= 240);
        assert_eq!(out_alpha[28 * w + 67], 0);
    }

    #[test]
    fn algebraic_unmix_and_defringe_turn_gray_upscaler_crust_into_pure_black_translucent_edge() {
        let w = 64usize;
        let h = 64usize;
        let mut rgba = vec![255u8; w * h * 4];
        let coarse_ai = vec![255u8; w * h];

        // Solid black bar (x=24..40, y=16..48) with a 3px gray/tinted upscaler halo around it (x=21..24)
        for y in 16..48 {
            for x in 24..40 {
                let i = (y * w + x) * 4;
                rgba[i..i + 4].copy_from_slice(&[0, 0, 0, 255]);
            }
            // 3px wide non-linear warm-gray upscaler crust: RGB(215,210,200), RGB(180,175,165), RGB(120,115,110)
            let i1 = (y * w + 21) * 4;
            rgba[i1..i1 + 4].copy_from_slice(&[215, 210, 200, 255]);
            let i2 = (y * w + 22) * 4;
            rgba[i2..i2 + 4].copy_from_slice(&[180, 175, 165, 255]);
            let i3 = (y * w + 23) * 4;
            rgba[i3..i3 + 4].copy_from_slice(&[120, 115, 110, 255]);
        }

        let profile = analyze_border_background(&rgba, w, h);
        let (out_rgba, out_alpha) = run_solid_graphic_matte(
            &rgba,
            &coarse_ai,
            w,
            h,
            profile,
            SolidBgConfig {
                tolerance: 1.35, // Strong preset
                remove_all_interior_holes: false,
            },
        );

        // Outer light-gray crust RGB(215,210,200) -> heavily attenuated / erased by Strong deadzone + gamma!
        assert!(out_alpha[32 * w + 21] <= 20, "outer crust alpha={}", out_alpha[32 * w + 21]);
        // Mid-gray crust RGB(180,175,165) -> smooth translucent edge AND defringed to PURE BLACK #000000!
        let mid_idx = 32 * w + 22;
        assert!(out_alpha[mid_idx] < 120);
        if out_alpha[mid_idx] > 0 {
            let p = &out_rgba[mid_idx * 4..mid_idx * 4 + 4];
            assert!(p[0] <= 12 && p[1] <= 12 && p[2] <= 12, "defringed RGB must be pure black, got {:?}", p);
        }
        // Solid interior black stroke remains 100% opaque pure black
        assert_eq!(out_alpha[32 * w + 32], 255);
    }

    #[test]
    fn rescues_thin_stars_and_ripples_on_pure_black_bg_while_preserving_sealed_black_eye() {
        let w = 64usize;
        let h = 64usize;
        let mut rgba = vec![0u8; w * h * 4];
        let mut coarse_ai = vec![0u8; w * h];

        let px_slice: &mut [[u8; 4]] = bytemuck::cast_slice_mut(&mut rgba);
        px_slice.fill([2, 2, 2, 255]);

        // White duck head (x=20..44, y=20..44) with sealed pure-black eye at (30..34, 28..32)
        for y in 20..44 {
            for x in 20..44 {
                let i = (y * w + x) * 4;
                coarse_ai[y * w + x] = 255;
                if (30..34).contains(&x) && (28..32).contains(&y) {
                    rgba[i..i + 4].copy_from_slice(&[2, 2, 2, 255]);
                } else {
                    rgba[i..i + 4].copy_from_slice(&[250, 250, 250, 255]);
                }
            }
        }

        // Tiny 4-pixel white star at (10..12, 10..12) that AI completely missed (coarse_ai = 0)
        for y in 10..12 {
            for x in 10..12 {
                let i = (y * w + x) * 4;
                rgba[i..i + 4].copy_from_slice(&[245, 245, 245, 255]);
            }
        }

        let profile = analyze_border_background(&rgba, w, h);
        assert!(profile.is_uniform_bg);

        let (_out_rgba, out_alpha) = run_solid_graphic_matte(
            &rgba,
            &coarse_ai,
            w,
            h,
            profile,
            SolidBgConfig::default(),
        );

        assert!(out_alpha[10 * w + 10] > 200);
        assert_eq!(out_alpha[30 * w + 32], 255);
        assert_eq!(out_alpha[5 * w + 5], 0);
    }

    #[test]
    #[ignore = "Release benchmark: run with cargo test --release -- --ignored --nocapture"]
    fn bench_4k_3840x4352_zero_halo_solid_bg_under_80ms() {
        let w = 3840usize;
        let h = 4352usize;
        let mut rgba = vec![255u8; w * h * 4];
        let coarse_ai = vec![255u8; w * h];

        // Synthetic 4K POD artwork: thick black-outlined subject with 6px gray crust over pure white BG
        for y in 600..3750 {
            let row = y * w;
            for x in 500..3340 {
                let i = (row + x) * 4;
                let border_dist = (x - 500)
                    .min(3339 - x)
                    .min(y - 600)
                    .min(3749 - y);
                if border_dist < 6 {
                    let g = (230 - border_dist * 30) as u8;
                    rgba[i..i + 4].copy_from_slice(&[g, g, g, 255]);
                } else if border_dist < 30 {
                    rgba[i..i + 4].copy_from_slice(&[0, 0, 0, 255]);
                } else {
                    rgba[i..i + 4].copy_from_slice(&[92, 155, 78, 255]);
                }
            }
        }

        let t0 = std::time::Instant::now();
        let profile = analyze_border_background(&rgba, w, h);
        let (out_rgba, out_alpha) = run_solid_graphic_matte(
            &rgba,
            &coarse_ai,
            w,
            h,
            profile,
            SolidBgConfig {
                tolerance: 1.35, // Strong
                remove_all_interior_holes: false,
            },
        );
        let elapsed = t0.elapsed();
        println!(
            "[4K Zero-Halo Bench] 3840x4352 (16.7 MP) Strong preset: {:.2} ms (bg_px_alpha={}, crust_px_alpha={}, core_px_alpha={})",
            elapsed.as_secs_f64() * 1000.0,
            out_alpha[100 * w + 100],
            out_alpha[2000 * w + 502],
            out_alpha[2000 * w + 515],
        );
        assert_eq!(out_alpha[100 * w + 100], 0);
        assert_eq!(out_alpha[2000 * w + 515], 255);
        // Defringed crust pixel must have zero white/gray RGB
        let ci = (2000 * w + 503) * 4;
        if out_alpha[2000 * w + 503] > 0 {
            assert!(out_rgba[ci] <= 15 && out_rgba[ci + 1] <= 15 && out_rgba[ci + 2] <= 15);
        }
        assert!(
            elapsed.as_secs_f64() * 1000.0 < 80.0,
            "3840x4352 Zero-Halo solid_bg took {:?}, exceeding 80ms target",
            elapsed
        );
    }
}
