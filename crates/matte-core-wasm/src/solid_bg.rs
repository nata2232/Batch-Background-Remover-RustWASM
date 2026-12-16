/// Matting pipeline mode selectable per batch or per image.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MattingMode {
    /// Natural photo pipeline: AI mask + Trimap-Constrained Guided Filter + Blur-Fusion Decontamination
    /// (+ automatic gentle Studio Zero-Halo Defringe when a uniform backdrop is detected).
    PhotoAi = 0,
    /// Hybrid AI + 2-Color Core-Guided Zero-Halo Solid/Canvas Background pipeline for POD designs,
    /// logos, stickers & illustrations.
    SolidGraphic = 1,
    /// Smart per-image auto-classifier: analyzes 4-edge symmetry/vignette, studio cast shadows,
    /// subject flatness/sharpness, AI fuzzy hair transitions, and AI-missed crisp graphic elements
    /// in < 1.5ms to route each image automatically to `SolidGraphic` or `PhotoAi`.
    Auto = 2,
}

impl MattingMode {
    pub fn from_code(code: u8) -> Self {
        match code {
            1 => Self::SolidGraphic,
            2 => Self::Auto,
            _ => Self::PhotoAi,
        }
    }

    pub fn to_resolved_code(self) -> u8 {
        match self {
            Self::SolidGraphic => 1,
            Self::PhotoAi | Self::Auto => 0,
        }
    }
}

/// Typed diagnostic code explaining how the final matting engine was selected.
/// Worker passes ONLY this numeric code to UI (`src/core/i18n.ts`), never display text.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AutoModeReason {
    /// User explicitly chose `Photo / AI` or `POD & Logos` (and solid BG matched when requested).
    Manual = 0,
    /// Auto selected `POD & Logos`: uniform multi-edge solid/canvas BG + sharp flat graphic artwork.
    AutoSolidGraphic = 1,
    /// Auto selected `Photo / AI`: border is non-uniform, asymmetric, or has strong vignette/sky gradient.
    AutoPhotoNonUniformBorder = 2,
    /// Auto selected `Photo / AI`: smooth low-chroma cast shadow detected in exterior studio backdrop.
    AutoPhotoStudioShadow = 3,
    /// Auto selected `Photo / AI`: subject exhibits continuous photographic shading or wispy hair edges.
    AutoPhotoPhotographic = 4,
    /// Auto selected `POD & Logos`: clean 4-edge solid BG with crisp high-contrast elements missed by AI.
    AutoSolidRescuedAiMissed = 5,
    /// User manually requested `POD & Logos`, but border was non-uniform so pipeline safely fell back to `Photo / AI`.
    ManualSolidFallbackPhoto = 6,
}

impl AutoModeReason {
    pub fn to_code(self) -> u8 {
        self as u8
    }
}

/// Configuration for the Solid / Graphic BG Zero-Halo Unmixing & Defringe engine.
#[derive(Debug, Clone, Copy)]
pub struct SolidBgConfig {
    /// Edge cleanup / choke strength (strictly affects boundary unmixing/choke, NEVER bloats BG color matching):
    /// - `<= 1.15`: **Balanced** (`low_clip = 0.08`, `gamma = 1.15`, `choke = 0`)
    /// - `1.15..=1.50`: **Strong** (`low_clip = 0.18`, `gamma = 1.45`, `choke = floor(0.5 * scale)`)
    /// - `> 1.50`: **Tight** (`low_clip = 0.28`, `gamma = 1.80`, `choke = ceil(1.0 * scale)`)
    pub tolerance: f32,
    /// When false (default), removes outer border-connected BG + strongly AI-confirmed interior counters (O/P/R/A)
    /// while safely protecting sealed same-color interiors (e.g. white duck body, black eyes).
    /// When true, also removes all enclosed pockets that strictly match BG color & chroma (protects cream/pastel fills!).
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

/// Robust perimeter color & uniformity profile of an image's outer border ring.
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
    /// 99th percentile of chroma (`max(r,g,b) - min(r,g,b)`) on border inliers (for Chroma Guard).
    pub border_chroma_p99: f32,
    pub max_channel_std: f32,
    /// Number of perimeter sides (0..=4: top, bottom, left, right) matching `bg_rgb`.
    pub sides_matching_bg: u8,
    /// Maximum Euclidean RGB distance between the medians of matching sides (detects studio vignette / sky gradient).
    pub max_side_med_diff: f32,
}

#[derive(Debug, Clone, Copy)]
struct SolidPresetParams {
    low_clip: f32,
    gamma: f32,
    choke_steps: u8,
}

const BORDER_RING_PX: usize = 3;
const MIN_INTERIOR_HOLE_PX: usize = 2;
const MIN_AI_HOLE_PX: usize = 4;

/// Minimum denominator floor for algebraic channel unmixing (`max(B_c, 0.15)` and `max(1 - B_c, 0.15)`)
/// so 1-level compression noise near pure white (`254 -> 255`) or pure black (`2 -> 0`) never blows up `alpha`.
const UNMIX_DENOM_FLOOR: f32 = 0.15;
const UNMIX_RECOVER_ALPHA_MIN: f32 = 0.05;
/// Solid opaque ink wall threshold (`0.92` -> `RGB <= 20` on white):
/// prevents premature wall-stop on mid-dark gray edge pixels (`RGB 40..50`) while still halting
/// cleanly at solid dark outlines so sealed same-color interiors (white duck belly) are never touched.
const SOLID_WALL_ALPHA_THRESH: f32 = 0.92;
/// Maximum perpendicular RGB distance (squared) from the `B -> F_core` color segment to accept
/// exact 2-color projection (`44^2 = 1936`). Pixels with higher residual belong to a distinct
/// foreground hue and keep their own unmixed color instead of inheriting an adjacent stroke color.
const TWO_COLOR_RESIDUAL_MAX_SQ: f32 = 44.0 * 44.0;
const TWO_COLOR_VEC_MIN_SQ: f32 = 20.0 * 20.0;

// Compact 1-byte/pixel state encoding (zero separate band_dist buffer -> strictly 1 byte/px O(N)!)
// - 0            : STATE_FG (deep unvisited interior foreground — primary clean core RGB seed!)
// - 1..=30       : STATE_BAND pixel at inward step distance `d = state`
// - 128..=158    : STATE_WALL pixel (solid ink stop) at inward step distance `d = state - 128`
// - 254          : STATE_HOLE_VISITED (temporary BFS marker for component-level interior holes)
// - 255          : STATE_BG (definite background)
const STATE_FG: u8 = 0;
const STATE_BAND_MAX: u8 = 30;
const STATE_WALL_BASE: u8 = 128;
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
fn rgb_chroma_u8(r: u8, g: u8, b: u8) -> u8 {
    r.max(g).max(b) - r.min(g).min(b)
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
            choke_steps: 0,
        }
    } else if tolerance <= 1.50 {
        // Strong: strips stubborn JPEG / AI-upscaler gray haze cleanly
        SolidPresetParams {
            low_clip: 0.18,
            gamma: 1.45,
            choke_steps: (0.5 * scale).floor().clamp(0.0, 4.0) as u8,
        }
    } else {
        // Tight: maximum inward choke + crisp dark-outline cleanup
        SolidPresetParams {
            low_clip: 0.28,
            gamma: 1.80,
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

/// Analyzes the perimeter ring of `rgba` (inset by 2px on images >= 32px so accidental 1–2px
/// screenshot crop lines never poison detection) to measure background uniformity, per-side
/// symmetry, and studio lighting vignette.
pub fn analyze_border_background(rgba: &[u8], width: usize, height: usize) -> BorderBgProfile {
    let default_false = BorderBgProfile {
        is_uniform_bg: false,
        bg_rgb: [0.0, 0.0, 0.0],
        inlier_ratio: 0.0,
        p90_inlier: 255.0,
        p95_inlier: 255.0,
        p99_inlier: 255.0,
        ch_noise_p99: 1.0,
        border_chroma_p99: 255.0,
        max_channel_std: 255.0,
        sides_matching_bg: 0,
        max_side_med_diff: 255.0,
    };

    if width < 8 || height < 8 || rgba.len() != width * height * 4 {
        return default_false;
    }

    let pixels: &[[u8; 4]] = bytemuck::cast_slice(rgba);
    let inset = if width >= 32 && height >= 32 { 2usize } else { 0usize };
    let ring = BORDER_RING_PX
        .min((width - inset * 2) / 2)
        .min((height - inset * 2) / 2)
        .max(1);
    let step = (width.max(height) / 1024).max(1);
    let est_side = ((width.max(height) / step + 1) * ring).min(width * height);

    let mut top_s: Vec<[u8; 3]> = Vec::with_capacity(est_side);
    let mut bot_s: Vec<[u8; 3]> = Vec::with_capacity(est_side);
    let mut left_s: Vec<[u8; 3]> = Vec::with_capacity(est_side);
    let mut right_s: Vec<[u8; 3]> = Vec::with_capacity(est_side);

    for dy in 0..ring {
        let top_row = (inset + dy) * width;
        let bot_row = (height - 1 - inset - dy) * width;
        let mut x = inset;
        while x + inset < width {
            let t = pixels[top_row + x];
            top_s.push([t[0], t[1], t[2]]);
            let b = pixels[bot_row + x];
            bot_s.push([b[0], b[1], b[2]]);
            x += step;
        }
    }
    let mut y = inset + ring;
    while y + inset + ring < height {
        let row = y * width;
        for dx in 0..ring {
            let l = pixels[row + inset + dx];
            left_s.push([l[0], l[1], l[2]]);
            let r = pixels[row + (width - 1 - inset - dx)];
            right_s.push([r[0], r[1], r[2]]);
        }
        y += step;
    }

    let total_samples = top_s.len() + bot_s.len() + left_s.len() + right_s.len();
    if total_samples < 16 {
        return default_false;
    }

    let mut samples: Vec<[u8; 3]> = Vec::with_capacity(total_samples);
    samples.extend_from_slice(&top_s);
    samples.extend_from_slice(&bot_s);
    samples.extend_from_slice(&left_s);
    samples.extend_from_slice(&right_s);

    let mut rs: Vec<u8> = samples.iter().map(|p| p[0]).collect();
    let mut gs: Vec<u8> = samples.iter().map(|p| p[1]).collect();
    let mut bs: Vec<u8> = samples.iter().map(|p| p[2]).collect();
    let rough_med = [
        median_u8_channel(&mut rs),
        median_u8_channel(&mut gs),
        median_u8_channel(&mut bs),
    ];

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
            border_chroma_p99: 255.0,
            max_channel_std: 255.0,
            sides_matching_bg: 0,
            max_side_med_diff: 255.0,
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

    // Per-side symmetry & lighting vignette probe
    let mut side_meds: [[f32; 3]; 4] = [[0.0; 3]; 4];
    let mut sides_matching_bg = 0usize;
    for side in [&top_s, &bot_s, &left_s, &right_s] {
        if side.is_empty() {
            continue;
        }
        let mut s_r: Vec<u8> = Vec::with_capacity(side.len());
        let mut s_g: Vec<u8> = Vec::with_capacity(side.len());
        let mut s_b: Vec<u8> = Vec::with_capacity(side.len());
        for &p in side {
            if rgb_dist_u8(p[0], p[1], p[2], bg_rgb) <= 32.0 {
                s_r.push(p[0]);
                s_g.push(p[1]);
                s_b.push(p[2]);
            }
        }
        let s_ratio = s_r.len() as f32 / side.len() as f32;
        if s_ratio >= 0.55 && !s_r.is_empty() {
            let smed = [
                median_u8_channel(&mut s_r),
                median_u8_channel(&mut s_g),
                median_u8_channel(&mut s_b),
            ];
            let d_side = ((smed[0] - bg_rgb[0]).powi(2)
                + (smed[1] - bg_rgb[1]).powi(2)
                + (smed[2] - bg_rgb[2]).powi(2))
            .sqrt();
            if d_side <= 18.0 {
                side_meds[sides_matching_bg] = smed;
                sides_matching_bg += 1;
            }
        }
    }
    let mut max_side_med_diff = 0.0f32;
    for i in 0..sides_matching_bg {
        for j in (i + 1)..sides_matching_bg {
            let d = ((side_meds[i][0] - side_meds[j][0]).powi(2)
                + (side_meds[i][1] - side_meds[j][1]).powi(2)
                + (side_meds[i][2] - side_meds[j][2]).powi(2))
            .sqrt();
            if d > max_side_med_diff {
                max_side_med_diff = d;
            }
        }
    }

    let mut sum_r = 0.0f64;
    let mut sum_g = 0.0f64;
    let mut sum_b = 0.0f64;
    let mut dists: Vec<f32> = Vec::with_capacity(inliers.len());
    let mut ch_devs: Vec<f32> = Vec::with_capacity(inliers.len());
    let mut chromas: Vec<f32> = Vec::with_capacity(inliers.len());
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
        chromas.push(f32::from(rgb_chroma_u8(p[0], p[1], p[2])));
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
    chromas.sort_unstable_by(|a, b| a.total_cmp(b));
    let p90_inlier = percentile_sorted(&dists, 0.90);
    let p95_inlier = percentile_sorted(&dists, 0.95);
    let p99_inlier = percentile_sorted(&dists, 0.99);
    let ch_noise_p99 = percentile_sorted(&ch_devs, 0.99);
    let border_chroma_p99 = percentile_sorted(&chromas, 0.99);

    let is_uniform_bg = inlier_ratio >= 0.65 && p90_inlier <= 26.0 && max_channel_std <= 16.0;

    BorderBgProfile {
        is_uniform_bg,
        bg_rgb,
        inlier_ratio,
        p90_inlier,
        p95_inlier,
        p99_inlier,
        ch_noise_p99,
        border_chroma_p99,
        max_channel_std,
        sides_matching_bg: sides_matching_bg as u8,
        max_side_med_diff,
    }
}

/// Multi-signal Smart Auto classifier (`< 1ms` at 4K, strictly O(1) stack memory via 128x128 strided probe).
/// Routes POD graphics, logos, stickers, canvas illustrations, and AI-missed solid-BG typography to
/// `MattingMode::SolidGraphic`, while routing natural photos, portraits with hair/vignette, outdoor
/// sky photos, and studio product shots with soft drop shadows to `MattingMode::PhotoAi`.
pub fn classify_auto_matting_mode(
    rgba_in: &[u8],
    coarse_u8: &[u8],
    width: usize,
    height: usize,
    profile: BorderBgProfile,
) -> (MattingMode, AutoModeReason) {
    // Gate 0 & Gate 1: Require rock-solid, symmetric, vignette-free border background
    if !profile.is_uniform_bg
        || profile.sides_matching_bg < 3
        || profile.inlier_ratio < 0.80
        || profile.max_side_med_diff > 14.0
        || profile.p90_inlier > 24.0
        || profile.max_channel_std > 14.0
    {
        return (
            MattingMode::PhotoAi,
            AutoModeReason::AutoPhotoNonUniformBorder,
        );
    }

    let n = width * height;
    if n == 0 || rgba_in.len() != n * 4 || coarse_u8.len() != n || width < 8 || height < 8 {
        return (
            MattingMode::PhotoAi,
            AutoModeReason::AutoPhotoNonUniformBorder,
        );
    }

    let pixels: &[[u8; 4]] = bytemuck::cast_slice(rgba_in);
    let bg = profile.bg_rgb;
    let tight_tol = (profile.p99_inlier * 1.15 + 5.0).clamp(12.0, 32.0);
    let shadow_lo = tight_tol + 6.0;
    let fg_lo = tight_tol + 12.0;
    let missed_lo = (tight_tol * 2.5).max(70.0);

    let inset = if width >= 32 && height >= 32 { 2usize } else { 0usize };
    let usable_w = (width - inset * 2).max(2);
    let usable_h = (height - inset * 2).max(2);
    let grid_w = usable_w.min(128);
    let grid_h = usable_h.min(128);
    let dx = (width / 256).max(1);
    let dy = (height / 256).max(1);

    let mut total_samples = 0u32;
    let mut ext_samples = 0u32;
    let mut smooth_shadow_samples = 0u32;
    let mut missed_graphic_samples = 0u32;
    let mut fg_samples = 0u32;
    let mut fg_flat_or_sharp_samples = 0u32;
    let mut ai_fg_samples = 0u32;
    let mut ai_fuzzy_samples = 0u32;

    for gy in 0..grid_h {
        let y = inset + (gy * (usable_h - 1)) / grid_h.saturating_sub(1).max(1);
        let y1 = (y + dy).min(height - 1);
        let row = y * width;
        let row1 = y1 * width;

        for gx in 0..grid_w {
            let x = inset + (gx * (usable_w - 1)) / grid_w.saturating_sub(1).max(1);
            let x1 = (x + dx).min(width - 1);

            let p0 = pixels[row + x];
            let px1 = pixels[row + x1];
            let py1 = pixels[row1 + x];

            let gx_diff = p0[0]
                .abs_diff(px1[0])
                .max(p0[1].abs_diff(px1[1]))
                .max(p0[2].abs_diff(px1[2]));
            let gy_diff = p0[0]
                .abs_diff(py1[0])
                .max(p0[1].abs_diff(py1[1]))
                .max(p0[2].abs_diff(py1[2]));
            let grad = gx_diff.max(gy_diff);

            let dist = rgb_dist_u8(p0[0], p0[1], p0[2], bg);
            let chroma = rgb_chroma_u8(p0[0], p0[1], p0[2]);
            let ai_a = coarse_u8[row + x];

            total_samples += 1;

            if ai_a >= 20 {
                ai_fg_samples += 1;
                if (25..=230).contains(&ai_a) {
                    ai_fuzzy_samples += 1;
                }
            } else {
                ext_samples += 1;
                // Smooth low-chroma cast shadow / studio floor falloff in AI-predicted background
                if dist > shadow_lo && dist <= 120.0 && chroma <= 26 && grad <= 12 {
                    smooth_shadow_samples += 1;
                }
                // Crisp high-contrast graphic element missed by AI (e.g. POD typography/stars/ripples)
                if dist > missed_lo && (grad >= 22 || chroma >= 45 || dist > 130.0) {
                    missed_graphic_samples += 1;
                }
            }

            if dist > fg_lo {
                fg_samples += 1;
                if grad <= 7 || grad >= 45 {
                    fg_flat_or_sharp_samples += 1;
                }
            }
        }
    }

    let shadow_ratio = f32::from(smooth_shadow_samples as u16) / ext_samples.max(1) as f32;
    let missed_ratio = f32::from(missed_graphic_samples as u16) / total_samples.max(1) as f32;
    let fg_flat_ratio = if fg_samples >= 24 {
        fg_flat_or_sharp_samples as f32 / fg_samples as f32
    } else {
        0.0
    };
    let ai_fuzzy_ratio = if ai_fg_samples >= 24 {
        ai_fuzzy_samples as f32 / ai_fg_samples as f32
    } else {
        0.0
    };

    // Rule 1: Studio product / portrait soft floor shadow veto -> keep on Photo/AI so AI removes shadow cleanly
    if shadow_ratio >= 0.015 && fg_flat_ratio < 0.65 {
        return (MattingMode::PhotoAi, AutoModeReason::AutoPhotoStudioShadow);
    }

    // Rule 2: Strong crisp/flat graphic signature (POD designs, logos, stickers, canvas illustrations)
    // Measured separation: real POD graphics = 74–84% vs real/synthetic photos = 2–42%
    if fg_flat_ratio >= 0.56 && shadow_ratio < 0.025 {
        return (MattingMode::SolidGraphic, AutoModeReason::AutoSolidGraphic);
    }

    // Rule 3: Shaded/watercolor clipart rescue when 4-edge solid BG is pristine & AI dropped crisp elements
    if profile.sides_matching_bg == 4
        && profile.p90_inlier <= 8.0
        && profile.max_side_med_diff <= 6.0
        && shadow_ratio < 0.01
        && fg_flat_ratio >= 0.42
        && missed_ratio >= 0.012
        && ai_fuzzy_ratio < 0.20
    {
        return (
            MattingMode::SolidGraphic,
            AutoModeReason::AutoSolidRescuedAiMissed,
        );
    }

    // Default safe fallback: Photo/AI (with automatic gentle Studio Defringe since border is uniform)
    (MattingMode::PhotoAi, AutoModeReason::AutoPhotoPhotographic)
}

/// Gentle Studio Zero-Halo Unmixing pass for `Photo / AI` mode when a uniform solid backdrop
/// is detected (`profile.is_uniform_bg == true`).
/// Never modifies the AI mask shape (preserving soft-shadow removal), but strictly strips
/// residual backdrop color spill on semi-transparent boundary pixels (`1..=234`).
pub fn refine_photo_ai_studio_edges_in_place(
    work_rgba: &mut [u8],
    alpha: &[u8],
    profile: BorderBgProfile,
) {
    if !profile.is_uniform_bg || work_rgba.len() != alpha.len() * 4 {
        return;
    }
    let bg = profile.bg_rgb;
    let out_px: &mut [[u8; 4]] = bytemuck::cast_slice_mut(work_rgba);

    for (px, &a_u8) in out_px.iter_mut().zip(alpha.iter()) {
        if a_u8 == 0 || a_u8 >= 235 {
            continue;
        }
        let a = f32::from(a_u8) / 255.0;
        let strength = ((235.0 - f32::from(a_u8)) / 235.0) * 0.65;
        let inv_denom = 1.0 / a.max(0.18);
        let inv_a = 1.0 - a;

        let sr = f32::from(px[0]);
        let sg = f32::from(px[1]);
        let sb = f32::from(px[2]);

        let ur = ((sr - inv_a * bg[0]) * inv_denom).clamp(0.0, 255.0);
        let ug = ((sg - inv_a * bg[1]) * inv_denom).clamp(0.0, 255.0);
        let ub = ((sb - inv_a * bg[2]) * inv_denom).clamp(0.0, 255.0);

        px[0] = (sr * (1.0 - strength) + ur * strength + 0.5) as u8;
        px[1] = (sg * (1.0 - strength) + ug * strength + 0.5) as u8;
        px[2] = (sb * (1.0 - strength) + ub * strength + 0.5) as u8;
    }
}

/// Compact open-addressed power-of-two map storing discovered `F_core` RGB strictly for
/// narrow-band pixels (`band_nodes`, typically 1–5% of image area), eliminating the full-frame
/// 144 MB `out_rgba` duplicate buffer at 36 MP while preserving O(1) lookup speed.
struct BandCoreMap {
    keys: Vec<u32>,
    vals: Vec<[u8; 3]>,
    mask: usize,
}

impl BandCoreMap {
    const EMPTY: u32 = u32::MAX;

    fn with_expected_len(expected_nodes: usize) -> Self {
        let cap = expected_nodes
            .saturating_mul(2)
            .max(64)
            .next_power_of_two();
        Self {
            keys: vec![Self::EMPTY; cap],
            vals: vec![[0, 0, 0]; cap],
            mask: cap - 1,
        }
    }

    #[inline(always)]
    fn hash_slot(&self, key: u32) -> usize {
        (key.wrapping_mul(0x9E37_79B1) as usize) & self.mask
    }

    #[inline(always)]
    fn contains(&self, key: u32) -> bool {
        let mut slot = self.hash_slot(key);
        loop {
            let k = self.keys[slot];
            if k == key {
                return true;
            }
            if k == Self::EMPTY {
                return false;
            }
            slot = (slot + 1) & self.mask;
        }
    }

    #[inline(always)]
    fn get(&self, key: u32) -> Option<[u8; 3]> {
        let mut slot = self.hash_slot(key);
        loop {
            let k = self.keys[slot];
            if k == key {
                return Some(self.vals[slot]);
            }
            if k == Self::EMPTY {
                return None;
            }
            slot = (slot + 1) & self.mask;
        }
    }

    #[inline(always)]
    fn insert_if_absent(&mut self, key: u32, rgb: [u8; 3]) -> bool {
        let mut slot = self.hash_slot(key);
        loop {
            let k = self.keys[slot];
            if k == key {
                return false;
            }
            if k == Self::EMPTY {
                self.keys[slot] = key;
                self.vals[slot] = rgb;
                return true;
            }
            slot = (slot + 1) & self.mask;
        }
    }
}

/// Runs the full-resolution **Vector-Grade 2-Color Core-Guided Zero-Halo** pipeline (`1 byte/px` state)
/// returning a newly allocated RGBA output buffer (convenience wrapper over `run_solid_graphic_matte_in_place`).
pub fn run_solid_graphic_matte(
    rgba_in: &[u8],
    coarse_alpha: &[u8],
    width: usize,
    height: usize,
    profile: BorderBgProfile,
    cfg: SolidBgConfig,
) -> (Vec<u8>, Vec<u8>) {
    let mut work = rgba_in.to_vec();
    let alpha =
        run_solid_graphic_matte_in_place(&mut work, coarse_alpha, width, height, profile, cfg);
    (work, alpha)
}

/// Runs the full-resolution **Vector-Grade 2-Color Core-Guided Zero-Halo** pipeline **in-place**
/// on `rgba` (`1 byte/px` state + compact `BandCoreMap` for narrow-band pixels only), cutting peak
/// RAM by 1 full RGBA frame (`-67 MB` at 4K, `-144 MB` at 36 MP).
pub fn run_solid_graphic_matte_in_place(
    rgba: &mut [u8],
    coarse_alpha: &[u8],
    width: usize,
    height: usize,
    profile: BorderBgProfile,
    cfg: SolidBgConfig,
) -> Vec<u8> {
    let n = width * height;
    if n == 0 || rgba.len() != n * 4 || coarse_alpha.len() != n {
        return coarse_alpha.to_vec();
    }

    let scale = (width.max(height) as f32 / 1024.0).clamp(1.0, 6.0);
    let preset = preset_params(cfg.tolerance, scale);
    let bg = profile.bg_rgb;
    let bg_i32 = [
        bg[0].round() as i32,
        bg[1].round() as i32,
        bg[2].round() as i32,
    ];
    let unmix = UnmixContext::new(bg, profile.ch_noise_p99);

    // Strict background color matching decoupled from edge-choke preset (`Balanced / Strong / Tight`):
    // Driven purely by measured border noise `p99_inlier`, capped at 32 so warm cream (`dist=63`),
    // pastel yellow/pink, and light skin tones are NEVER mistaken for white background!
    let tight_bg_tol = (profile.p99_inlier * 1.15 + 5.0).clamp(12.0, 32.0);
    let tight_bg_tol_sq_i32 = (tight_bg_tol * tight_bg_tol).ceil() as i32;

    // Chroma Guard: when border background is light/mid neutral (white/off-white/light gray,
    // chroma <= 10 & luma >= 100), reject any chromatic pastel/cream pixel whose chroma exceeds
    // the border's chroma noise + 14. Disabled on dark/pure-black BGs (`luma < 100`) where dark
    // anti-aliased fringe pixels like `[17, 0, 0]` (chroma=17) are 93% black background, not pastel.
    // Mathematical fast path: since `max(r,g,b) - min(r,g,b) <= sqrt(2) * dist(px, neutral_bg)`,
    // when `tight_bg_tol * 1.415 <= raw_max_chroma` the distance check ALREADY guarantees the chroma bound!
    let bg_chroma = bg[0].max(bg[1]).max(bg[2]) - bg[0].min(bg[1]).min(bg[2]);
    let bg_luma = 0.299 * bg[0] + 0.587 * bg[1] + 0.114 * bg[2];
    let enforce_chroma_guard = bg_chroma <= 10.0 && bg_luma >= 100.0;
    let raw_max_chroma = (profile.border_chroma_p99 + 14.0).clamp(16.0, 26.0);
    let max_bg_chroma_u8 = if enforce_chroma_guard && (tight_bg_tol * 1.415 > raw_max_chroma) {
        raw_max_chroma.round() as u8
    } else {
        255u8
    };
    let pastel_chroma_u8 = raw_max_chroma.round() as u8;

    let pixels: &[[u8; 4]] = bytemuck::cast_slice(rgba);

    // Strictly 1 byte/px state buffer (`16.7 MB` at 3840x4352).
    // Defer `out_rgba` / `out_alpha` writes until after Flood Fill so Flood Fill keeps L1/L2 cache hot
    // and never double-writes background pixels!
    let mut state = vec![STATE_FG; n];

    #[inline(always)]
    fn is_strict_bg_pixel(
        px: [u8; 4],
        bg_i32: [i32; 3],
        tight_bg_tol_sq_i32: i32,
        max_bg_chroma_u8: u8,
    ) -> bool {
        if rgb_dist_sq_i32(px[0], px[1], px[2], bg_i32) > tight_bg_tol_sq_i32 {
            return false;
        }
        if max_bg_chroma_u8 < 255 && rgb_chroma_u8(px[0], px[1], px[2]) > max_bg_chroma_u8 {
            return false;
        }
        true
    }

    let mut band_queue: Vec<u32> = Vec::with_capacity((width + height) * 8);
    let mut band_nodes: Vec<u32> = Vec::with_capacity((width + height) * 16);

    #[inline(always)]
    fn seed_band_pixel(
        ni: usize,
        state: &mut [u8],
        band_queue: &mut Vec<u32>,
        band_nodes: &mut Vec<u32>,
    ) {
        if state[ni] != STATE_FG {
            return;
        }
        // Step 1 is never prematurely wall-stopped so diagonal dark noise can't shield outer crust
        state[ni] = 1;
        band_queue.push(ni as u32);
        band_nodes.push(ni as u32);
    }

    // 1. High-speed Scanline Span Flood Fill from all 4 borders at full native resolution.
    //    Const-generic `CHECK_CHROMA` + slice-zipped neighbor scans eliminate per-pixel bounds
    //    checks across the 16.7M pixel loop (< 70ms at 3840x4352!).
    #[inline(never)]
    fn scanline_flood_fill<const CHECK_CHROMA: bool>(
        width: usize,
        height: usize,
        pixels: &[[u8; 4]],
        state: &mut [u8],
        bg_i32: [i32; 3],
        tight_bg_tol_sq_i32: i32,
        max_bg_chroma_u8: u8,
    ) -> Vec<(u32, u32, u32, u8)> {
        let n = width * height;
        assert!(pixels.len() >= n && state.len() >= n);

        #[inline(always)]
        fn matches_bg<const CHK: bool>(
            px: [u8; 4],
            bg_i32: [i32; 3],
            tol_sq: i32,
            max_ch: u8,
        ) -> bool {
            if rgb_dist_sq_i32(px[0], px[1], px[2], bg_i32) > tol_sq {
                return false;
            }
            if CHK && rgb_chroma_u8(px[0], px[1], px[2]) > max_ch {
                return false;
            }
            true
        }

        let mut span_stack: Vec<(u32, u32)> = Vec::with_capacity(height * 4);
        let mut top_hits = 0usize;
        let mut bot_hits = 0usize;
        let mut left_hits = 0usize;
        let mut right_hits = 0usize;

        for x in 0..width {
            if state[x] == STATE_FG
                && matches_bg::<CHECK_CHROMA>(pixels[x], bg_i32, tight_bg_tol_sq_i32, max_bg_chroma_u8)
            {
                span_stack.push((0, x as u32));
                top_hits += 1;
            }
            let bot = (height - 1) * width + x;
            if state[bot] == STATE_FG
                && matches_bg::<CHECK_CHROMA>(
                    pixels[bot],
                    bg_i32,
                    tight_bg_tol_sq_i32,
                    max_bg_chroma_u8,
                )
            {
                span_stack.push(((height - 1) as u32, x as u32));
                bot_hits += 1;
            }
        }
        for y in 1..height.saturating_sub(1) {
            let left = y * width;
            if state[left] == STATE_FG
                && matches_bg::<CHECK_CHROMA>(
                    pixels[left],
                    bg_i32,
                    tight_bg_tol_sq_i32,
                    max_bg_chroma_u8,
                )
            {
                span_stack.push((y as u32, 0));
                left_hits += 1;
            }
            let right = left + width - 1;
            if state[right] == STATE_FG
                && matches_bg::<CHECK_CHROMA>(
                    pixels[right],
                    bg_i32,
                    tight_bg_tol_sq_i32,
                    max_bg_chroma_u8,
                )
            {
                span_stack.push((y as u32, (width - 1) as u32));
                right_hits += 1;
            }
        }

        // Crop-frame rescue: if an outer edge is almost completely blocked (<15% BG hits — e.g.
        // a 1-2px screenshot/export border frame) while the inset=2 line is >=75% solid BG,
        // also seed from inset=2 so Flood Fill isn't locked out by a 1px outer frame.
        if width >= 32 && height >= 32 {
            let inset = 2usize;
            if top_hits * 20 < width * 3 {
                let row = inset * width;
                let hits = (inset..width - inset)
                    .filter(|&x| {
                        matches_bg::<CHECK_CHROMA>(
                            pixels[row + x],
                            bg_i32,
                            tight_bg_tol_sq_i32,
                            max_bg_chroma_u8,
                        )
                    })
                    .count();
                if hits * 4 >= (width - inset * 2) * 3 {
                    for x in inset..width - inset {
                        if matches_bg::<CHECK_CHROMA>(
                            pixels[row + x],
                            bg_i32,
                            tight_bg_tol_sq_i32,
                            max_bg_chroma_u8,
                        ) {
                            span_stack.push((inset as u32, x as u32));
                        }
                    }
                }
            }
            if bot_hits * 20 < width * 3 {
                let by = height - 1 - inset;
                let row = by * width;
                let hits = (inset..width - inset)
                    .filter(|&x| {
                        matches_bg::<CHECK_CHROMA>(
                            pixels[row + x],
                            bg_i32,
                            tight_bg_tol_sq_i32,
                            max_bg_chroma_u8,
                        )
                    })
                    .count();
                if hits * 4 >= (width - inset * 2) * 3 {
                    for x in inset..width - inset {
                        if matches_bg::<CHECK_CHROMA>(
                            pixels[row + x],
                            bg_i32,
                            tight_bg_tol_sq_i32,
                            max_bg_chroma_u8,
                        ) {
                            span_stack.push((by as u32, x as u32));
                        }
                    }
                }
            }
            if left_hits * 20 < height * 3 {
                let hits = (inset..height - inset)
                    .filter(|&y| {
                        matches_bg::<CHECK_CHROMA>(
                            pixels[y * width + inset],
                            bg_i32,
                            tight_bg_tol_sq_i32,
                            max_bg_chroma_u8,
                        )
                    })
                    .count();
                if hits * 4 >= (height - inset * 2) * 3 {
                    for y in inset..height - inset {
                        if matches_bg::<CHECK_CHROMA>(
                            pixels[y * width + inset],
                            bg_i32,
                            tight_bg_tol_sq_i32,
                            max_bg_chroma_u8,
                        ) {
                            span_stack.push((y as u32, inset as u32));
                        }
                    }
                }
            }
            if right_hits * 20 < height * 3 {
                let rx = width - 1 - inset;
                let hits = (inset..height - inset)
                    .filter(|&y| {
                        matches_bg::<CHECK_CHROMA>(
                            pixels[y * width + rx],
                            bg_i32,
                            tight_bg_tol_sq_i32,
                            max_bg_chroma_u8,
                        )
                    })
                    .count();
                if hits * 4 >= (height - inset * 2) * 3 {
                    for y in inset..height - inset {
                        if matches_bg::<CHECK_CHROMA>(
                            pixels[y * width + rx],
                            bg_i32,
                            tight_bg_tol_sq_i32,
                            max_bg_chroma_u8,
                        ) {
                            span_stack.push((y as u32, rx as u32));
                        }
                    }
                }
            }
        }

        let mut bg_spans: Vec<(u32, u32, u32, u8)> = Vec::with_capacity(height);

        while let Some((y_u32, sx_u32)) = span_stack.pop() {
            let y = y_u32 as usize;
            let row = y * width;
            let sx = sx_u32 as usize;
            if state[row + sx] == STATE_BG {
                continue;
            }
            if !matches_bg::<CHECK_CHROMA>(
                pixels[row + sx],
                bg_i32,
                tight_bg_tol_sq_i32,
                max_bg_chroma_u8,
            ) {
                continue;
            }

            let row_state = &state[row..row + width];
            let row_px = &pixels[row..row + width];

            let mut xl = sx;
            while xl > 0
                && row_state[xl - 1] == STATE_FG
                && matches_bg::<CHECK_CHROMA>(
                    row_px[xl - 1],
                    bg_i32,
                    tight_bg_tol_sq_i32,
                    max_bg_chroma_u8,
                )
            {
                xl -= 1;
            }
            let mut xr = sx;
            while xr + 1 < width
                && row_state[xr + 1] == STATE_FG
                && matches_bg::<CHECK_CHROMA>(
                    row_px[xr + 1],
                    bg_i32,
                    tight_bg_tol_sq_i32,
                    max_bg_chroma_u8,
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

            state[row + xl..=row + xr].fill(STATE_BG);

            if y > 0 {
                let up_start = row - width + xl;
                let up_end = row - width + xr;
                let up_y = (y - 1) as u32;
                let mut in_run = false;
                let mut saw_non_bg = false;
                for (x_cur, (&st, &px)) in (xl as u32..).zip(
                    state[up_start..=up_end]
                        .iter()
                        .zip(&pixels[up_start..=up_end]),
                ) {
                    if st == STATE_BG {
                        in_run = false;
                    } else if st == STATE_FG
                        && matches_bg::<CHECK_CHROMA>(px, bg_i32, tight_bg_tol_sq_i32, max_bg_chroma_u8)
                    {
                        if !in_run {
                            span_stack.push((up_y, x_cur));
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
                let dn_start = row + width + xl;
                let dn_end = row + width + xr;
                let dn_y = (y + 1) as u32;
                let mut in_run = false;
                let mut saw_non_bg = false;
                for (x_cur, (&st, &px)) in (xl as u32..).zip(
                    state[dn_start..=dn_end]
                        .iter()
                        .zip(&pixels[dn_start..=dn_end]),
                ) {
                    if st == STATE_BG {
                        in_run = false;
                    } else if st == STATE_FG
                        && matches_bg::<CHECK_CHROMA>(px, bg_i32, tight_bg_tol_sq_i32, max_bg_chroma_u8)
                    {
                        if !in_run {
                            span_stack.push((dn_y, x_cur));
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

        bg_spans
    }

    let bg_spans = if max_bg_chroma_u8 == 255 {
        scanline_flood_fill::<false>(
            width,
            height,
            pixels,
            &mut state,
            bg_i32,
            tight_bg_tol_sq_i32,
            max_bg_chroma_u8,
        )
    } else {
        scanline_flood_fill::<true>(
            width,
            height,
            pixels,
            &mut state,
            bg_i32,
            tight_bg_tol_sq_i32,
            max_bg_chroma_u8,
        )
    };

    // 2. Component-Level Interior Holes (strictly matching `is_strict_bg_pixel` + Chroma Guard!)
    //    Extracted cold BFS helper keeps the 16.7M fast scan tight and SIMD-friendly (< 5ms at 4K!).
    #[inline(never)]
    #[allow(clippy::too_many_arguments)]
    fn flood_interior_hole_component(
        start: usize,
        width: usize,
        height: usize,
        pixels: &[[u8; 4]],
        coarse_alpha: &[u8],
        state: &mut [u8],
        bg_i32: [i32; 3],
        tight_bg_tol_sq_i32: i32,
        max_bg_chroma_u8: u8,
        remove_all_interior_holes: bool,
        is_light_bg: bool,
        scale: f32,
        comp: &mut Vec<u32>,
        hq: &mut Vec<u32>,
        interior_bg_pixels: &mut Vec<u32>,
        kept_interior_markers: &mut Vec<u32>,
    ) {
        comp.clear();
        hq.clear();
        let mut h_head = 0usize;
        let mut ai_sum = 0u64;
        state[start] = STATE_HOLE_VISITED;
        hq.push(start as u32);

        while h_head < hq.len() {
            let idx = hq[h_head] as usize;
            h_head += 1;
            comp.push(idx as u32);
            ai_sum += u64::from(coarse_alpha[idx]);

            let y = idx / width;
            let x = idx - y * width;

            if y > 0 {
                let ni = idx - width;
                if state[ni] == STATE_FG
                    && is_strict_bg_pixel(
                        pixels[ni],
                        bg_i32,
                        tight_bg_tol_sq_i32,
                        max_bg_chroma_u8,
                    )
                {
                    state[ni] = STATE_HOLE_VISITED;
                    hq.push(ni as u32);
                }
            }
            if y + 1 < height {
                let ni = idx + width;
                if state[ni] == STATE_FG
                    && is_strict_bg_pixel(
                        pixels[ni],
                        bg_i32,
                        tight_bg_tol_sq_i32,
                        max_bg_chroma_u8,
                    )
                {
                    state[ni] = STATE_HOLE_VISITED;
                    hq.push(ni as u32);
                }
            }
            if x > 0 {
                let ni = idx - 1;
                if state[ni] == STATE_FG
                    && is_strict_bg_pixel(
                        pixels[ni],
                        bg_i32,
                        tight_bg_tol_sq_i32,
                        max_bg_chroma_u8,
                    )
                {
                    state[ni] = STATE_HOLE_VISITED;
                    hq.push(ni as u32);
                }
            }
            if x + 1 < width {
                let ni = idx + 1;
                if state[ni] == STATE_FG
                    && is_strict_bg_pixel(
                        pixels[ni],
                        bg_i32,
                        tight_bg_tol_sq_i32,
                        max_bg_chroma_u8,
                    )
                {
                    state[ni] = STATE_HOLE_VISITED;
                    hq.push(ni as u32);
                }
            }
        }

        let mut should_cut = if remove_all_interior_holes {
            comp.len() >= MIN_INTERIOR_HOLE_PX
        } else {
            // Strict AI background consensus (`mean_ai < 15`, i.e. > 94% background certainty):
            // True background holes (letter O/A/R counters, net squares, diamond gaps) measure
            // `mean_ai = 0.0..14.4`, while AI-uncertain white subject parts (shoe toes, white
            // shoelaces, dark headphone earcups) leak `mean_ai = 19..55` and are safely protected!
            let mean_ai = ai_sum / comp.len().max(1) as u64;
            comp.len() >= MIN_AI_HOLE_PX && mean_ai < 15
        };

        // Shaded-white specular highlight guard (e.g. bright `#FFFFFF` highlight on a cool-gray
        // shaded white sock `[186..220]`): real background holes on white are walled by dark ink
        // or vivid colored strokes, never multi-pixel smooth light-gray shading!
        if should_cut && !remove_all_interior_holes && is_light_bg {
            let max_highlight_px = (220.0 * scale * scale) as usize;
            if comp.len() <= max_highlight_px {
                let probe_off = (2.0 * scale).round().clamp(2.0, 8.0) as usize;
                let mut border_probes = 0u32;
                let mut shaded_gray_hits = 0u32;

                #[inline(always)]
                fn is_shaded_white_gray(px: [u8; 4], bg_i32: [i32; 3], tol_sq: i32) -> bool {
                    px[0] >= 145
                        && px[1] >= 145
                        && px[2] >= 145
                        && rgb_chroma_u8(px[0], px[1], px[2]) <= 26
                        && rgb_dist_sq_i32(px[0], px[1], px[2], bg_i32) > tol_sq
                }

                for &c_idx in comp.iter() {
                    let idx = c_idx as usize;
                    let y = idx / width;
                    let x = idx - y * width;

                    if y >= probe_off && state[idx - width] == STATE_FG {
                        border_probes += 1;
                        if is_shaded_white_gray(
                            pixels[idx - probe_off * width],
                            bg_i32,
                            tight_bg_tol_sq_i32,
                        ) {
                            shaded_gray_hits += 1;
                        }
                    }
                    if y + probe_off < height && state[idx + width] == STATE_FG {
                        border_probes += 1;
                        if is_shaded_white_gray(
                            pixels[idx + probe_off * width],
                            bg_i32,
                            tight_bg_tol_sq_i32,
                        ) {
                            shaded_gray_hits += 1;
                        }
                    }
                    if x >= probe_off && state[idx - 1] == STATE_FG {
                        border_probes += 1;
                        if is_shaded_white_gray(
                            pixels[idx - probe_off],
                            bg_i32,
                            tight_bg_tol_sq_i32,
                        ) {
                            shaded_gray_hits += 1;
                        }
                    }
                    if x + probe_off < width && state[idx + 1] == STATE_FG {
                        border_probes += 1;
                        if is_shaded_white_gray(
                            pixels[idx + probe_off],
                            bg_i32,
                            tight_bg_tol_sq_i32,
                        ) {
                            shaded_gray_hits += 1;
                        }
                    }
                }

                if border_probes >= 4 && shaded_gray_hits * 10 >= border_probes * 3 {
                    should_cut = false;
                }
            }
        }

        if should_cut {
            for &c_idx in comp.iter() {
                state[c_idx as usize] = STATE_BG;
                interior_bg_pixels.push(c_idx);
            }
        } else {
            kept_interior_markers.extend_from_slice(comp);
        }
    }

    let is_light_bg = bg_luma >= 180.0;
    let mut interior_bg_pixels: Vec<u32> = Vec::new();
    let mut comp: Vec<u32> = Vec::new();
    let mut hq: Vec<u32> = Vec::new();
    let mut kept_interior_markers: Vec<u32> = Vec::new();

    if cfg.remove_all_interior_holes {
        for start in 0..n {
            if state[start] == STATE_FG
                && is_strict_bg_pixel(
                    pixels[start],
                    bg_i32,
                    tight_bg_tol_sq_i32,
                    max_bg_chroma_u8,
                )
            {
                flood_interior_hole_component(
                    start,
                    width,
                    height,
                    pixels,
                    coarse_alpha,
                    &mut state,
                    bg_i32,
                    tight_bg_tol_sq_i32,
                    max_bg_chroma_u8,
                    true,
                    is_light_bg,
                    scale,
                    &mut comp,
                    &mut hq,
                    &mut interior_bg_pixels,
                    &mut kept_interior_markers,
                );
            }
        }
    } else {
        // Fast SIMD-friendly pre-filter: collect only rare indices where `state == 0 && coarse_alpha < 24`
        let mut hole_seeds: Vec<u32> = Vec::new();
        for (i, (&st, &ca)) in state.iter().zip(coarse_alpha.iter()).enumerate() {
            if st == STATE_FG
                && ca < 24
                && is_strict_bg_pixel(pixels[i], bg_i32, tight_bg_tol_sq_i32, max_bg_chroma_u8)
            {
                hole_seeds.push(i as u32);
            }
        }
        for start_u32 in hole_seeds {
            let start = start_u32 as usize;
            if state[start] != STATE_FG {
                continue;
            }
            flood_interior_hole_component(
                start,
                width,
                height,
                pixels,
                coarse_alpha,
                &mut state,
                bg_i32,
                tight_bg_tol_sq_i32,
                max_bg_chroma_u8,
                false,
                is_light_bg,
                scale,
                &mut comp,
                &mut hq,
                &mut interior_bg_pixels,
                &mut kept_interior_markers,
            );
        }
    }
    for &k_idx in &kept_interior_markers {
        state[k_idx as usize] = STATE_FG;
    }
    drop(kept_interior_markers);
    drop(comp);
    drop(hq);

    // 3. Seed Wall-Stopped Narrow-Band Multi-Source BFS directly from BG span perimeters & interior holes
    for &(y_u32, xl_u32, xr_u32, flags) in &bg_spans {
        let y = y_u32 as usize;
        let xl = xl_u32 as usize;
        let xr = xr_u32 as usize;
        let row = y * width;

        if (flags & 1) != 0 {
            seed_band_pixel(row + xl - 1, &mut state, &mut band_queue, &mut band_nodes);
        }
        if (flags & 2) != 0 {
            seed_band_pixel(row + xr + 1, &mut state, &mut band_queue, &mut band_nodes);
        }
        if (flags & 4) != 0 {
            let up_row = row - width;
            for x in xl..=xr {
                if state[up_row + x] == STATE_FG {
                    seed_band_pixel(up_row + x, &mut state, &mut band_queue, &mut band_nodes);
                }
            }
        }
        if (flags & 8) != 0 {
            let dn_row = row + width;
            for x in xl..=xr {
                if state[dn_row + x] == STATE_FG {
                    seed_band_pixel(dn_row + x, &mut state, &mut band_queue, &mut band_nodes);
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
            seed_band_pixel(idx - width, &mut state, &mut band_queue, &mut band_nodes);
        }
        if y + 1 < height {
            seed_band_pixel(idx + width, &mut state, &mut band_queue, &mut band_nodes);
        }
        if x > 0 {
            seed_band_pixel(idx - 1, &mut state, &mut band_queue, &mut band_nodes);
        }
        if x + 1 < width {
            seed_band_pixel(idx + 1, &mut state, &mut band_queue, &mut band_nodes);
        }
    }
    drop(interior_bg_pixels);

    // Slightly extended band reach (`4.5 * scale + choke_steps`, capped at 30) so strict Flood Fill
    // still allows the narrow band to span every pixel of 4K anti-aliased & upscaler haze into solid core.
    let band_px = ((4.5 * scale).ceil() as u8)
        .saturating_add(preset.choke_steps)
        .min(STATE_BAND_MAX);

    // Solid opaque wall test: stops narrow-band BFS at solid ink (`a_unmix >= 0.92` AND either
    // `dist >= 130` or true near-black ink `rgb <= [18,18,22]` so dark-BG single-channel JPEG
    // chroma bleed like `[43,33,0]` never triggers a fake wall!) OR vivid chromatic strokes
    // (`chroma >= 60` & `dist >= 130`, e.g. orange beak on black, cyan/orange/yellow rings on navy).
    #[inline(always)]
    fn is_solid_wall_pixel(px: [u8; 4], unmix: &UnmixContext, bg_i32: [i32; 3]) -> bool {
        let d2 = rgb_dist_sq_i32(px[0], px[1], px[2], bg_i32);
        if d2 >= 130 * 130 {
            if unmix.alpha_unmix_u8(px[0], px[1], px[2]) >= SOLID_WALL_ALPHA_THRESH
                || rgb_chroma_u8(px[0], px[1], px[2]) >= 60
            {
                return true;
            }
        } else if px[0] <= 18
            && px[1] <= 18
            && px[2] <= 22
            && unmix.alpha_unmix_u8(px[0], px[1], px[2]) >= SOLID_WALL_ALPHA_THRESH
        {
            return true;
        }
        false
    }

    let mut b_head = 0usize;
    while b_head < band_queue.len() {
        let idx = band_queue[b_head] as usize;
        b_head += 1;
        let cur_step = state[idx];
        let nd = cur_step + 1;
        if nd > band_px {
            continue;
        }
        let cur_px = pixels[idx];
        if cur_step >= 2 && is_solid_wall_pixel(cur_px, &unmix, bg_i32) {
            state[idx] = STATE_WALL_BASE + cur_step;
            continue;
        }

        let y = idx / width;
        let x = idx - y * width;

        let mut try_visit = |ni: usize| {
            if state[ni] == STATE_FG {
                let px = pixels[ni];
                if nd >= 2 && is_solid_wall_pixel(px, &unmix, bg_i32) {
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

    // 4. Compact `BandCoreMap` for narrow-band `F_core` discovery (avoids 144 MB full-frame copy!)
    let mut band_cores = BandCoreMap::with_expected_len(band_nodes.len());

    #[derive(Clone, Copy)]
    struct CoreNode {
        idx: u32,
        rgb: [u8; 3],
        step: u8,
    }

    let max_core_prop = band_px.saturating_add(3);
    let mut cq: Vec<CoreNode> = Vec::with_capacity(band_nodes.len().max(1024));

    // Phase 4a (Primary): Seed STRICTLY from deep interior `STATE_FG` pixels distinct from BG (`dist >= 20`).
    #[inline(always)]
    fn deep_fg_seed_rgb(
        ni: usize,
        state: &[u8],
        pixels: &[[u8; 4]],
        bg_i32: [i32; 3],
    ) -> Option<[u8; 3]> {
        if state[ni] != STATE_FG {
            return None;
        }
        let p = pixels[ni];
        if rgb_dist_sq_i32(p[0], p[1], p[2], bg_i32) >= 400 {
            Some([p[0], p[1], p[2]])
        } else {
            None
        }
    }

    for &idx_u32 in &band_nodes {
        if band_cores.contains(idx_u32) {
            continue;
        }
        let idx = idx_u32 as usize;
        let y = idx / width;
        let x = idx - y * width;

        let seed_opt = (y > 0)
            .then(|| deep_fg_seed_rgb(idx - width, &state, pixels, bg_i32))
            .flatten()
            .or_else(|| {
                (y + 1 < height)
                    .then(|| deep_fg_seed_rgb(idx + width, &state, pixels, bg_i32))
                    .flatten()
            })
            .or_else(|| {
                (x > 0)
                    .then(|| deep_fg_seed_rgb(idx - 1, &state, pixels, bg_i32))
                    .flatten()
            })
            .or_else(|| {
                (x + 1 < width)
                    .then(|| deep_fg_seed_rgb(idx + 1, &state, pixels, bg_i32))
                    .flatten()
            });

        if let Some(rgb) = seed_opt {
            band_cores.insert_if_absent(idx_u32, rgb);
            cq.push(CoreNode {
                idx: idx_u32,
                rgb,
                step: 1,
            });
        }
    }

    // Phase 4b (Secondary for thin dark strokes/stars with no `STATE_FG` core):
    // Seed from solid ink walls (`STATE_WALL`, `a_unmix >= 0.92`) not already seeded by `STATE_FG`.
    for &idx_u32 in &band_nodes {
        let idx = idx_u32 as usize;
        if state[idx] >= STATE_WALL_BASE && !band_cores.contains(idx_u32) {
            let p = pixels[idx];
            let rgb = [p[0], p[1], p[2]];
            band_cores.insert_if_absent(idx_u32, rgb);
            cq.push(CoreNode {
                idx: idx_u32,
                rgb,
                step: 1,
            });
        }
    }

    let mut c_head = 0usize;
    while c_head < cq.len() {
        let node = cq[c_head];
        c_head += 1;
        if node.step >= max_core_prop {
            continue;
        }
        let idx = node.idx as usize;
        let y = idx / width;
        let x = idx - y * width;
        let next_step = node.step + 1;

        let mut expand = |ni: usize| {
            let ni_u32 = ni as u32;
            if is_band_or_wall(state[ni]) && band_cores.insert_if_absent(ni_u32, node.rgb) {
                cq.push(CoreNode {
                    idx: ni_u32,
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

    // Phase 4c (Thin Pastel / Un-outlined Soft-Color Medial-Axis Ridge Fallback):
    // Extracted `#[inline(never)]` helper so LLVM keeps register allocation tight in the 16.7M
    // Scanline Flood Fill hot loop (< 80ms at 4K!). Seeds `F_core` STRICTLY from local medial-axis
    // ridge pixels so dim anti-aliased fringe pixels like `[0,58,92]` or `[49,17,0]` never seed themselves.
    #[inline(never)]
    #[allow(clippy::too_many_arguments)]
    fn seed_phase4c_medial_ridge(
        band_nodes: &[u32],
        width: usize,
        height: usize,
        state: &[u8],
        pixels: &[[u8; 4]],
        band_cores: &mut BandCoreMap,
        bg_i32: [i32; 3],
        unmix: &UnmixContext,
        enforce_chroma_guard: bool,
        pastel_chroma_u8: u8,
        pastel_dist_sq: i32,
        cq: &mut Vec<CoreNode>,
    ) {
        for &idx_u32 in band_nodes {
            let idx = idx_u32 as usize;
            let cur_step = band_step_of(state[idx]);
            if cur_step < 2 || band_cores.contains(idx_u32) {
                continue;
            }
            let p = pixels[idx];
            let d2 = rgb_dist_sq_i32(p[0], p[1], p[2], bg_i32);
            let distinct_chroma =
                enforce_chroma_guard && rgb_chroma_u8(p[0], p[1], p[2]) > pastel_chroma_u8;
            let strong_neutral_contrast =
                d2 >= pastel_dist_sq && unmix.alpha_unmix_u8(p[0], p[1], p[2]) >= 0.30;
            if !(strong_neutral_contrast || (distinct_chroma && d2 >= 400)) {
                continue;
            }

            let y = idx / width;
            let x = idx - y * width;
            let mut max_nb_d2 = d2;
            let mut nb_allows_ridge = |ni: usize| -> bool {
                let nst = state[ni];
                if nst == STATE_FG || nst >= STATE_WALL_BASE {
                    return false;
                }
                if nst != STATE_BG {
                    if nst > cur_step {
                        return false;
                    }
                    let np = pixels[ni];
                    let nd2 = rgb_dist_sq_i32(np[0], np[1], np[2], bg_i32);
                    if nd2 > max_nb_d2 {
                        max_nb_d2 = nd2;
                    }
                }
                true
            };
            let is_local_ridge = (y == 0 || nb_allows_ridge(idx - width))
                && (y + 1 >= height || nb_allows_ridge(idx + width))
                && (x == 0 || nb_allows_ridge(idx - 1))
                && (x + 1 >= width || nb_allows_ridge(idx + 1));

            if is_local_ridge && d2 * 10 >= max_nb_d2 * 7 {
                let rgb = [p[0], p[1], p[2]];
                band_cores.insert_if_absent(idx_u32, rgb);
                cq.push(CoreNode {
                    idx: idx_u32,
                    rgb,
                    step: 1,
                });
            }
        }
    }

    let pastel_dist_sq = ((tight_bg_tol * 1.6).max(26.0)).powi(2) as i32;
    let pastel_start = cq.len();
    seed_phase4c_medial_ridge(
        &band_nodes,
        width,
        height,
        &state,
        pixels,
        &mut band_cores,
        bg_i32,
        &unmix,
        enforce_chroma_guard,
        pastel_chroma_u8,
        pastel_dist_sq,
        &mut cq,
    );
    let mut p_head = pastel_start;
    while p_head < cq.len() {
        let node = cq[p_head];
        p_head += 1;
        if node.step >= max_core_prop {
            continue;
        }
        let idx = node.idx as usize;
        let y = idx / width;
        let x = idx - y * width;
        let next_step = node.step + 1;

        let mut expand = |ni: usize| {
            let ni_u32 = ni as u32;
            if is_band_or_wall(state[ni]) && band_cores.insert_if_absent(ni_u32, node.rgb) {
                cq.push(CoreNode {
                    idx: ni_u32,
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
    drop(cq);

    // 5. In-place Finalization + Exact 2-Color Core-Guided Alpha Projection (`B -> F_core`)
    let out_px: &mut [[u8; 4]] = bytemuck::cast_slice_mut(rgba);
    let mut out_alpha = vec![0u8; n];

    // Zero `STATE_BG` runs in-place and mark `STATE_FG` runs opaque (`alpha = 255`) with fast 8-byte scans
    for y in 0..height {
        let row = y * width;
        let row_st = &state[row..row + width];
        let mut x = 0usize;
        while x < width {
            if row_st[x] == STATE_BG {
                let x0 = x;
                x += 1;
                while x + 8 <= width && row_st[x..x + 8] == [STATE_BG; 8] {
                    x += 8;
                }
                while x < width && row_st[x] == STATE_BG {
                    x += 1;
                }
                out_px[row + x0..row + x].fill([0, 0, 0, 0]);
            } else if row_st[x] == STATE_FG {
                let x0 = x;
                x += 1;
                while x + 8 <= width && row_st[x..x + 8] == [STATE_FG; 8] {
                    x += 8;
                }
                while x < width && row_st[x] == STATE_FG {
                    x += 1;
                }
                out_alpha[row + x0..row + x].fill(255);
                for px in &mut out_px[row + x0..row + x] {
                    px[3] = 255;
                }
            } else {
                x += 1;
            }
        }
    }

    let choke_f = f32::from(preset.choke_steps);
    let inner_start = (2.5 * scale).max(choke_f + 2.0);
    let inner_span = (f32::from(band_px) - inner_start).max(1.0);

    for &idx_u32 in &band_nodes {
        let i = idx_u32 as usize;
        let [sr, sg, sb, _] = out_px[i];
        let core_opt = band_cores.get(idx_u32);
        let d_f = f32::from(band_step_of(state[i]));
        let ai_a = coarse_alpha[i];

        let eff_low_clip = (preset.low_clip + if ai_a < 80 { 0.05 } else { 0.0 }).min(0.42);
        let inv_clip_span = 1.0 / (1.0 - eff_low_clip).max(1e-4);

        let mut used_two_color = false;
        let mut raw_alpha = 0.0f32;
        let mut pure_core_rgb = [sr, sg, sb];

        if let Some(core_rgb) = core_opt {
            let fr = f32::from(core_rgb[0]);
            let fg = f32::from(core_rgb[1]);
            let fb = f32::from(core_rgb[2]);
            let vr = fr - bg[0];
            let vg = fg - bg[1];
            let vb = fb - bg[2];
            let v_len_sq = vr * vr + vg * vg + vb * vb;

            if v_len_sq >= TWO_COLOR_VEC_MIN_SQ {
                let dr = f32::from(sr) - bg[0];
                let dg = f32::from(sg) - bg[1];
                let db = f32::from(sb) - bg[2];
                let dot_pv = dr * vr + dg * vg + db * vb;
                let t = (dot_pv / v_len_sq).clamp(0.0, 1.0);

                let rr = dr - t * vr;
                let rg = dg - t * vg;
                let rb = db - t * vb;
                let res_sq = rr * rr + rg * rg + rb * rb;

                // On the outermost 1–2px fringe, JPEG 4:2:0 chroma subsampling can pull a dark-BG
                // pixel off the linear `B -> F_core` chord while still moving toward `F_core`
                // (`dot_pv > 0`). Relaxing the residual cap up to `min(70, 0.28 * |V|)` for low-t
                // chroma bleed (`t < 0.25`) removes 1px dark-brown fringe around yellow/orange shapes
                // without ever swallowing genuine dark outlines (where `dot_pv <= 0` or `res >> 70`).
                let res_limit_sq = if dot_pv > 0.0 && d_f <= 2.0 {
                    if t < 0.25 {
                        (v_len_sq * 0.08).clamp(TWO_COLOR_RESIDUAL_MAX_SQ, 4900.0)
                    } else {
                        (v_len_sq * 0.05).clamp(TWO_COLOR_RESIDUAL_MAX_SQ, 3600.0)
                    }
                } else {
                    TWO_COLOR_RESIDUAL_MAX_SQ
                };

                if res_sq <= res_limit_sq {
                    used_two_color = true;
                    raw_alpha = t;
                    pure_core_rgb = core_rgb;
                } else if d_f <= 2.0 && dot_pv < 0.0 {
                    // Classic JPEG DCT Gibbs dark ringing / chroma undershoot on the outermost 1–2px
                    // fringe of a high-contrast bright edge over a dark non-black BG (e.g. `[19,23,22]`
                    // outside cream letters or `[43,33,0]` outside yellow triangle on navy `[38,50,66]`):
                    // scaled cleanly to `|F_core - B|` so genuine dark outlines next to cyan/helmet
                    // (`p_len_sq = 4532 > 1590`) or dark-core strokes (`dot_pv > 0`) are never touched.
                    let p_len_sq = dr * dr + dg * dg + db * db;
                    let gibbs_cap_sq = if v_len_sq >= 210.0 * 210.0 {
                        (v_len_sq * 0.09).min(5200.0)
                    } else {
                        (v_len_sq * 0.045).min(3850.0)
                    };
                    if p_len_sq <= gibbs_cap_sq {
                        used_two_color = true;
                        raw_alpha = 0.0;
                    }
                }
            }
        }

        if !used_two_color {
            raw_alpha = unmix.alpha_unmix_u8(sr, sg, sb);
        }

        let a_clipped = ((raw_alpha - eff_low_clip) * inv_clip_span).clamp(0.0, 1.0);
        let mut a_val = a_clipped.powf(preset.gamma);

        if preset.choke_steps > 0 && raw_alpha < 0.80 {
            let choke_att = ((d_f - choke_f * 0.65) / (choke_f * 0.85 + 1.0)).clamp(0.0, 1.0);
            a_val *= choke_att;
        }

        if d_f > inner_start && ((!used_two_color && raw_alpha > 0.32) || raw_alpha > 0.50) {
            let release_w = ((d_f - inner_start) / inner_span).clamp(0.0, 1.0);
            a_val = a_val * (1.0 - release_w) + release_w;
        }

        let a_u8 = (a_val * 255.0 + 0.5).clamp(0.0, 255.0) as u8;
        out_alpha[i] = a_u8;

        if a_u8 == 0 {
            out_px[i] = [0, 0, 0, 0];
        } else if used_two_color {
            if raw_alpha < 0.96 || a_u8 < 252 {
                out_px[i] = [pure_core_rgb[0], pure_core_rgb[1], pure_core_rgb[2], a_u8];
            } else {
                out_px[i] = [sr, sg, sb, a_u8];
            }
        } else if a_u8 == 255 {
            out_px[i] = [sr, sg, sb, 255];
        } else {
            let a_f = f32::from(a_u8) / 255.0;
            let inv_a = 1.0 - a_f;
            let inv_denom = 1.0 / a_f.max(UNMIX_RECOVER_ALPHA_MIN);
            let ur = ((f32::from(sr) - inv_a * bg[0]) * inv_denom)
                .clamp(0.0, 255.0)
                .round() as u8;
            let ug = ((f32::from(sg) - inv_a * bg[1]) * inv_denom)
                .clamp(0.0, 255.0)
                .round() as u8;
            let ub = ((f32::from(sb) - inv_a * bg[2]) * inv_denom)
                .clamp(0.0, 255.0)
                .round() as u8;
            out_px[i] = [ur, ug, ub, a_u8];
        }
    }

    drop(band_cores);

    // 6. Post-Unmix Outer Boundary Floating Halo-Dust Cleanup (`band_nodes` ONLY, < 1ms)
    //    Checks any low-alpha pixel (`1..110`) touching a transparent (`0`) pixel with zero solid
    //    neighbor (`>= 165`) — removes stray faint dust while preserving tiny solid stars (`>= 200`).
    for &idx_u32 in &band_nodes {
        let i = idx_u32 as usize;
        let a = out_alpha[i];
        if a == 0 || a >= 110 {
            continue;
        }
        let y = i / width;
        let x = i - y * width;
        let touches_zero = (y > 0 && out_alpha[i - width] == 0)
            || (y + 1 < height && out_alpha[i + width] == 0)
            || (x > 0 && out_alpha[i - 1] == 0)
            || (x + 1 < width && out_alpha[i + 1] == 0);
        if !touches_zero {
            continue;
        }
        let has_solid_neighbor = (y > 0 && out_alpha[i - width] >= 165)
            || (y + 1 < height && out_alpha[i + width] >= 165)
            || (x > 0 && out_alpha[i - 1] >= 165)
            || (x + 1 < width && out_alpha[i + 1] >= 165);
        if !has_solid_neighbor {
            out_alpha[i] = 0;
            out_px[i] = [0, 0, 0, 0];
        }
    }

    out_alpha
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_uniform_solid_and_textured_canvas_but_rejects_busy_photo() {
        let w = 64usize;
        let h = 64usize;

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

        for y in 10..70 {
            for x in 10..55 {
                coarse_ai[y * w + x] = 255;
            }
        }

        // Draw sealed white duck (x=20..44, y=20..60) with solid 3px pure-black outline
        for y in 20..60 {
            for x in 20..44 {
                let i = (y * w + x) * 4;
                let on_outline = !(23..41).contains(&x) || !(23..57).contains(&y);
                if on_outline {
                    rgba[i..i + 4].copy_from_slice(&[4, 4, 4, 255]);
                } else {
                    rgba[i..i + 4].copy_from_slice(&[236, 236, 236, 255]);
                }
            }
        }

        // Draw letter 'O' (x=60..74, y=20..36) with black stroke & canvas counter where AI says alpha=0
        for y in 20..36 {
            for x in 60..74 {
                let i = (y * w + x) * 4;
                let on_ring = !(63..71).contains(&x) || !(23..33).contains(&y);
                if on_ring {
                    rgba[i..i + 4].copy_from_slice(&[4, 4, 4, 255]);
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

        assert_eq!(out_alpha[14 * w + 14], 0);
        assert_eq!(out_alpha[40 * w + 32], 255);
        assert!(out_alpha[21 * w + 67] >= 240);
        assert_eq!(out_alpha[28 * w + 67], 0);
    }

    #[test]
    fn protects_cream_duck_wing_and_unoutlined_pastel_even_on_tight_with_ai_miss_and_inner_holes_on() {
        // Exact regression test for the straw-hat duck screenshot:
        // - Background: pure white [255, 255, 255]
        // - Sealed cream right wing: [236, 223, 204] inside black outline, where AI mistakenly gave alpha = 0!
        // - Trapped pure-white gap between hat & leaf: [253, 253, 252] inside black outline (AI = 255)
        // - Un-outlined thin pastel cream/yellow shape: [242, 230, 198] directly touching white BG (AI = 0)
        let w = 96usize;
        let h = 96usize;
        let mut rgba = vec![255u8; w * h * 4];
        let mut coarse_ai = vec![0u8; w * h];

        // 1. Sealed cream duck wing at x=12..34, y=20..50 (AI mistakenly says 0!)
        for y in 20..50 {
            for x in 12..34 {
                let i = (y * w + x) * 4;
                let outline = !(15..31).contains(&x) || !(23..47).contains(&y);
                if outline {
                    rgba[i..i + 4].copy_from_slice(&[5, 5, 5, 255]);
                } else {
                    rgba[i..i + 4].copy_from_slice(&[236, 223, 204, 255]);
                }
            }
        }

        // 2. Trapped pure-white gap at x=42..64, y=20..42 (AI mistakenly says 255!)
        for y in 20..42 {
            for x in 42..64 {
                let i = (y * w + x) * 4;
                coarse_ai[y * w + x] = 255;
                let outline = !(45..61).contains(&x) || !(23..39).contains(&y);
                if outline {
                    rgba[i..i + 4].copy_from_slice(&[5, 5, 5, 255]);
                } else {
                    rgba[i..i + 4].copy_from_slice(&[253, 253, 252, 255]);
                }
            }
        }

        // 3. Un-outlined thin pastel ribbon directly on white BG at x=70..84, y=20..50 (AI says 0!)
        for y in 20..50 {
            for x in 70..84 {
                let i = (y * w + x) * 4;
                rgba[i..i + 4].copy_from_slice(&[242, 230, 198, 255]);
            }
        }

        let profile = analyze_border_background(&rgba, w, h);
        assert!(profile.is_uniform_bg);

        // Run with MOST aggressive settings: Tight (`1.7`) + `remove_all_interior_holes = true`!
        let (out_rgba, out_alpha) = run_solid_graphic_matte(
            &rgba,
            &coarse_ai,
            w,
            h,
            profile,
            SolidBgConfig {
                tolerance: 1.7,
                remove_all_interior_holes: true,
            },
        );

        // 1. Cream duck wing MUST remain 100% solid opaque with exact original cream RGB!
        let wing_idx = 35 * w + 23;
        assert_eq!(out_alpha[wing_idx], 255, "cream wing must NEVER be erased!");
        assert_eq!(&out_rgba[wing_idx * 4..wing_idx * 4 + 3], &[236, 223, 204]);

        // 2. Trapped pure-white gap MUST be 100% erased when `remove_all_interior_holes = true`!
        assert_eq!(out_alpha[31 * w + 53], 0, "trapped white gap must be erased!");

        // 3. Un-outlined thin pastel shape center MUST remain 100% solid opaque!
        let pastel_idx = 35 * w + 77;
        assert_eq!(out_alpha[pastel_idx], 255, "un-outlined pastel fill must stay opaque!");
    }

    #[test]
    fn two_color_projection_eliminates_forensic_s_edge_gray_rim_to_pure_black() {
        // Reproduces the exact forensic vertical slice captured on letter 'S':
        // BG [255,255,255] -> [190] -> [122] -> [45] -> [12] -> pure ink core [0,0,0]
        let w = 64usize;
        let h = 64usize;
        let mut rgba = vec![255u8; w * h * 4];
        let coarse_ai = vec![255u8; w * h];

        for y in 16..48 {
            rgba[(y * w + 20) * 4..(y * w + 20) * 4 + 4].copy_from_slice(&[190, 192, 195, 255]);
            rgba[(y * w + 21) * 4..(y * w + 21) * 4 + 4].copy_from_slice(&[118, 123, 127, 255]);
            rgba[(y * w + 22) * 4..(y * w + 22) * 4 + 4].copy_from_slice(&[41, 45, 48, 255]);
            rgba[(y * w + 23) * 4..(y * w + 23) * 4 + 4].copy_from_slice(&[11, 12, 14, 255]);
            for x in 24..44 {
                let i = (y * w + x) * 4;
                rgba[i..i + 4].copy_from_slice(&[0, 0, 0, 255]);
            }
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

        for x in 20..24 {
            let idx = 32 * w + x;
            let px = &out_rgba[idx * 4..idx * 4 + 4];
            if out_alpha[idx] > 0 {
                assert!(
                    px[0] <= 3 && px[1] <= 3 && px[2] <= 3,
                    "x={x} still had gray RGB crust {:?} (alpha={})",
                    px,
                    out_alpha[idx]
                );
            }
        }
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
    fn eliminates_dark_bg_gibbs_dots_and_vivid_beak_fringe_while_sealing_inner_groove() {
        // 1) Dark Navy BG (`[38,50,66]`): thin 5px cyan arc `[11,160,216]` with 1px dark-blue
        //    fringe `[0,58,92]` + bright cream block `[246,243,188]` with 1px JPEG Gibbs dark
        //    undershoot `[19,23,22]` -> fringe & Gibbs dots must vanish (`alpha == 0`) while vivid
        //    cyan arc & cream core remain solid (`255`).
        let w = 64usize;
        let h = 64usize;
        let mut navy = vec![0u8; w * h * 4];
        let coarse_ai = vec![255u8; w * h];
        for i in 0..w * h {
            navy[i * 4..i * 4 + 4].copy_from_slice(&[38, 50, 66, 255]);
        }
        // Thin 5px cyan bar (y = 14..19) with 1px dark-blue fringe at y = 13
        for x in 12..52 {
            let f = (13 * w + x) * 4;
            navy[f..f + 4].copy_from_slice(&[0, 58, 92, 255]);
            for y in 14..19 {
                let c = (y * w + x) * 4;
                navy[c..c + 4].copy_from_slice(&[11, 160, 216, 255]);
            }
        }
        // Cream letter block (y = 32..48) with 1px JPEG Gibbs dark undershoot `[19,23,22]` at y = 31
        for x in 16..48 {
            let g = (31 * w + x) * 4;
            navy[g..g + 4].copy_from_slice(&[19, 23, 22, 255]);
            for y in 32..48 {
                let c = (y * w + x) * 4;
                navy[c..c + 4].copy_from_slice(&[246, 243, 188, 255]);
            }
        }
        let prof_navy = analyze_border_background(&navy, w, h);
        assert!(prof_navy.is_uniform_bg);
        let (_out_n, alpha_n) = run_solid_graphic_matte(
            &navy,
            &coarse_ai,
            w,
            h,
            prof_navy,
            SolidBgConfig {
                tolerance: 1.35, // Strong
                remove_all_interior_holes: false,
            },
        );
        assert_eq!(alpha_n[13 * w + 30], 0, "dark-blue fringe on cyan arc must be erased");
        assert_eq!(alpha_n[16 * w + 30], 255, "vivid cyan arc core must stay solid");
        assert_eq!(alpha_n[31 * w + 30], 0, "1px JPEG Gibbs dark dot on cream edge must be erased");
        assert_eq!(alpha_n[40 * w + 30], 255, "cream letter core must stay solid");

        // 2) Pure Black BG (`[2,2,2]`): thin 3px orange lower beak `[225,125,45]` sealing a 2px
        //    interior black mouth groove `[0,0,0]` + outer dark-brown fringe `[49,17,0]` + 1px
        //    anti-aliased pinch `[17,0,0]` opening into an exterior black mouth gap `[7,0,0]`.
        let mut blk = vec![0u8; w * h * 4];
        for i in 0..w * h {
            blk[i * 4..i * 4 + 4].copy_from_slice(&[2, 2, 2, 255]);
        }
        // Closed orange box (x=14..50, y=14..34) with 3px orange walls enclosing black groove (x=17..47, y=17..31)
        for y in 14..34 {
            for x in 14..50 {
                let is_wall = !(17..47).contains(&x) || !(17..31).contains(&y);
                let px = if is_wall { [225, 125, 45, 255] } else { [0, 0, 0, 255] };
                let i = (y * w + x) * 4;
                blk[i..i + 4].copy_from_slice(&px);
            }
        }
        // Outer dark-brown fringe pixel right under orange lip (y=34)
        for x in 20..44 {
            let i = (34 * w + x) * 4;
            blk[i..i + 4].copy_from_slice(&[49, 17, 0, 255]);
        }
        // Separate open mouth pocket (x=24..36, y=46..52) with 1px `[17,0,0]` chroma pinch on its left wall
        for y in 45..53 {
            for x in 22..38 {
                let is_wall = y == 45 || y == 52 || x == 37 || x == 22;
                let px = if x == 22 && y == 48 {
                    [17, 0, 0, 255] // 1px orange-on-black pinch (chroma=17)
                } else if is_wall {
                    [225, 125, 45, 255]
                } else {
                    [7, 0, 0, 255] // open black mouth cavity
                };
                let i = (y * w + x) * 4;
                blk[i..i + 4].copy_from_slice(&px);
            }
        }
        let prof_blk = analyze_border_background(&blk, w, h);
        assert!(prof_blk.is_uniform_bg);
        let (_out_b, alpha_b) = run_solid_graphic_matte(
            &blk,
            &coarse_ai,
            w,
            h,
            prof_blk,
            SolidBgConfig {
                tolerance: 1.35, // Strong
                remove_all_interior_holes: false,
            },
        );
        assert_eq!(alpha_b[24 * w + 30], 255, "3px orange beak must seal interior black mouth groove");
        assert!(alpha_b[34 * w + 30] <= 25, "dark-brown outer beak fringe must be suppressed, got {}", alpha_b[34 * w + 30]);
        assert_eq!(alpha_b[48 * w + 30], 0, "open black mouth behind [17,0,0] pinch must be erased");
    }

    #[test]
    fn auto_classifier_routes_pod_graphics_to_solid_and_photos_with_shadows_or_vignette_to_photo_ai()
    {
        let w = 128usize;
        let h = 128usize;

        // Case 1: Clean POD graphic with flat yellow/black typography even if AI missed ALL text (`coarse = 0`)
        let mut pod = vec![255u8; w * h * 4];
        for y in 20..108 {
            for x in 20..108 {
                let i = (y * w + x) * 4;
                let border = !(24..104).contains(&x) || !(24..104).contains(&y);
                let px = if border { [0, 0, 0, 255] } else { [255, 210, 0, 255] };
                pod[i..i + 4].copy_from_slice(&px);
            }
        }
        // Add a 1px dark accidental screenshot crop line on top and left edges to test inset resilience
        for x in 0..w {
            pod[x * 4..x * 4 + 4].copy_from_slice(&[40, 40, 40, 255]);
        }
        for y in 0..h {
            let i = y * w * 4;
            pod[i..i + 4].copy_from_slice(&[35, 35, 35, 255]);
        }
        let zero_ai = vec![0u8; w * h];
        let prof_pod = analyze_border_background(&pod, w, h);
        assert!(prof_pod.is_uniform_bg, "inset border must ignore 1px dirty crop frame");
        assert_eq!(prof_pod.sides_matching_bg, 4);
        let (mode_pod, reason_pod) =
            classify_auto_matting_mode(&pod, &zero_ai, w, h, prof_pod);
        assert_eq!(mode_pod, MattingMode::SolidGraphic);
        assert_eq!(reason_pod, AutoModeReason::AutoSolidGraphic);

        // Case 2: E-commerce studio product photo on pure #FFFFFF with soft gray cast shadow + photographic shading
        let mut studio = vec![255u8; w * h * 4];
        let mut ai_studio = vec![0u8; w * h];
        for y in 0..h {
            for x in 0..w {
                let i = (y * w + x) * 4;
                let dx = (x as f32 - 64.0) / 28.0;
                let dy = (y as f32 - 58.0) / 30.0;
                if dx * dx + dy * dy <= 1.0 {
                    // Continuous photographic 3D shading + micro-texture (grad in 8..30)
                    let wave = ((x * 7 + y * 13) % 19) as f32 - 9.0;
                    let r = (140.0 + 40.0 * dx + wave).clamp(0.0, 255.0) as u8;
                    let g = (105.0 + 35.0 * dy - wave * 0.8).clamp(0.0, 255.0) as u8;
                    let b = (95.0 + 30.0 * (dx + dy) + wave * 0.6).clamp(0.0, 255.0) as u8;
                    studio[i..i + 4].copy_from_slice(&[r, g, b, 255]);
                    ai_studio[y * w + x] = 255;
                } else {
                    // Smooth low-chroma floor drop shadow right beneath product (y=82..106)
                    let sx = (x as f32 - 64.0) / 36.0;
                    let sy = (y as f32 - 94.0) / 12.0;
                    let sd = (sx * sx + sy * sy).sqrt();
                    if sd < 1.0 {
                        let shade = (255.0 - (1.0 - sd) * 58.0).round() as u8;
                        studio[i..i + 4].copy_from_slice(&[shade, shade, shade, 255]);
                    }
                }
            }
        }
        let prof_studio = analyze_border_background(&studio, w, h);
        assert!(prof_studio.is_uniform_bg);
        let (mode_studio, reason_studio) =
            classify_auto_matting_mode(&studio, &ai_studio, w, h, prof_studio);
        assert_eq!(mode_studio, MattingMode::PhotoAi);
        assert_eq!(reason_studio, AutoModeReason::AutoPhotoStudioShadow);

        // Case 3: Studio portrait on white paper with lighting vignette & torso touching bottom edge
        let mut portrait = vec![0u8; w * h * 4];
        let mut ai_port = vec![0u8; w * h];
        for y in 0..h {
            for x in 0..w {
                let i = (y * w + x) * 4;
                let vign = (248.0 - 32.0 * (y as f32 / h as f32)).round() as u8;
                portrait[i..i + 4].copy_from_slice(&[vign, vign.saturating_sub(2), vign.saturating_sub(4), 255]);
                let in_torso = y >= 72 && (24..104).contains(&x);
                let in_head = ((x as f32 - 64.0).powi(2) + (y as f32 - 48.0).powi(2)) <= 22.0 * 22.0;
                if in_torso || in_head {
                    let wave = ((x * 11 + y * 5) % 21) as u8;
                    portrait[i..i + 4].copy_from_slice(&[170 + wave, 125 + wave, 100 + wave, 255]);
                    ai_port[y * w + x] = 255;
                }
            }
        }
        let prof_port = analyze_border_background(&portrait, w, h);
        let (mode_port, _reason_port) =
            classify_auto_matting_mode(&portrait, &ai_port, w, h, prof_port);
        assert_eq!(mode_port, MattingMode::PhotoAi);
    }

    #[test]
    fn protects_ai_uncertain_white_shoe_toe_and_shaded_sock_while_cutting_letter_counter() {
        let w = 96usize;
        let h = 96usize;
        let mut rgba = vec![255u8; w * h * 4];
        let mut coarse_ai = vec![255u8; w * h];

        // 1) Letter O (x=10..34, y=10..34): black ring enclosing white counter (x=16..28, y=16..28)
        //    with confident AI background (`mean_ai = 3`) -> MUST BE CUT (`0`).
        for y in 10..34 {
            for x in 10..34 {
                let inside = (16..28).contains(&x) && (16..28).contains(&y);
                let i = (y * w + x) * 4;
                if inside {
                    coarse_ai[y * w + x] = 3;
                } else {
                    rgba[i..i + 4].copy_from_slice(&[0, 0, 0, 255]);
                }
            }
        }

        // 2) White shoe toe cap (x=48..84, y=10..38): black outline enclosing white toe (x=54..78, y=16..32)
        //    where BiRefNet is uncertain (`mean_ai = 20`) -> MUST STAY OPAQUE (`255`).
        for y in 10..38 {
            for x in 48..84 {
                let inside = (54..78).contains(&x) && (16..32).contains(&y);
                let i = (y * w + x) * 4;
                if inside {
                    coarse_ai[y * w + x] = 20;
                } else {
                    rgba[i..i + 4].copy_from_slice(&[0, 0, 0, 255]);
                }
            }
        }

        // 3) Shaded white sock highlight (x=48..84, y=50..82): cool-gray shaded sock `[195,200,208]`
        //    with small pure-white specular highlight (x=60..70, y=60..66) even if AI says `1` -> MUST STAY OPAQUE (`255`).
        for y in 50..82 {
            for x in 48..84 {
                let i = (y * w + x) * 4;
                let outer_ring = !(52..80).contains(&x) || !(54..78).contains(&y);
                let highlight = (60..70).contains(&x) && (60..66).contains(&y);
                if outer_ring {
                    rgba[i..i + 4].copy_from_slice(&[0, 0, 0, 255]);
                } else if highlight {
                    rgba[i..i + 4].copy_from_slice(&[255, 255, 255, 255]);
                    coarse_ai[y * w + x] = 1;
                } else {
                    rgba[i..i + 4].copy_from_slice(&[195, 200, 208, 255]);
                }
            }
        }

        let profile = analyze_border_background(&rgba, w, h);
        let (_out_rgba, out_alpha) = run_solid_graphic_matte(
            &rgba,
            &coarse_ai,
            w,
            h,
            profile,
            SolidBgConfig {
                tolerance: 1.35,
                remove_all_interior_holes: false,
            },
        );
        assert_eq!(out_alpha[22 * w + 22], 0, "confident AI letter O counter must be cut");
        assert_eq!(out_alpha[24 * w + 66], 255, "uncertain AI white shoe toe cap must be preserved");
        assert_eq!(out_alpha[63 * w + 65], 255, "shaded white sock highlight must be preserved");
    }

    #[test]
    #[ignore = "Release benchmark: run with cargo test --release -- --ignored --nocapture"]
    fn bench_4k_3840x4352_zero_halo_solid_bg_under_80ms() {
        let w = 3840usize;
        let h = 4352usize;
        let mut rgba = vec![255u8; w * h * 4];
        let coarse_ai = vec![255u8; w * h];

        for y in 600..3750 {
            let row = y * w;
            for x in 500..3340 {
                let i = (row + x) * 4;
                let border_dist = (x - 500).min(3339 - x).min(y - 600).min(3749 - y);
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

        let cfg = SolidBgConfig {
            tolerance: 1.35, // Strong
            remove_all_interior_holes: false,
        };
        let mut work_cold = rgba.clone();
        let t_cold = std::time::Instant::now();
        let profile = analyze_border_background(&work_cold, w, h);
        let _warmup = run_solid_graphic_matte_in_place(&mut work_cold, &coarse_ai, w, h, profile, cfg);
        let cold_ms = t_cold.elapsed().as_secs_f64() * 1000.0;
        drop(work_cold);

        let mut out_rgba = rgba;
        let t_warm = std::time::Instant::now();
        let profile = analyze_border_background(&out_rgba, w, h);
        let out_alpha = run_solid_graphic_matte_in_place(&mut out_rgba, &coarse_ai, w, h, profile, cfg);
        let elapsed = t_warm.elapsed();
        println!(
            "[4K Zero-Halo v4 Bench] 3840x4352 (16.7 MP) Strong preset: warm={:.2} ms (cold={:.2} ms) | bg_alpha={}, crust_rgb={:?}, core_alpha={}",
            elapsed.as_secs_f64() * 1000.0,
            cold_ms,
            out_alpha[100 * w + 100],
            &out_rgba[(2000 * w + 503) * 4..(2000 * w + 503) * 4 + 4],
            out_alpha[2000 * w + 515],
        );
        assert_eq!(out_alpha[100 * w + 100], 0);
        assert_eq!(out_alpha[2000 * w + 515], 255);
        let ci = (2000 * w + 503) * 4;
        if out_alpha[2000 * w + 503] > 0 {
            assert!(out_rgba[ci] <= 3 && out_rgba[ci + 1] <= 3 && out_rgba[ci + 2] <= 3);
        }
        assert!(
            elapsed.as_secs_f64() * 1000.0 < 80.0,
            "3840x4352 Zero-Halo v4 solid_bg took {:?}, exceeding 80ms target",
            elapsed
        );
    }
}
