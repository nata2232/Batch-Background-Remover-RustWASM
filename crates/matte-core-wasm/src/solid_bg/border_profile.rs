//! Perimeter background color analysis, symmetry/vignette detection, and algebraic
//! Color-to-Alpha (`Photoshop Remove Matte`) helper context.

const BORDER_RING_PX: usize = 3;
/// Minimum denominator floor for algebraic channel unmixing (`max(B_c, 0.15)` and `max(1 - B_c, 0.15)`)
/// so 1-level compression noise near pure white (`254 -> 255`) or pure black (`2 -> 0`) never blows up `alpha`.
const UNMIX_DENOM_FLOOR: f32 = 0.15;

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

#[inline(always)]
pub(super) fn rgb_dist_sq_i32(r: u8, g: u8, b: u8, bg: [i32; 3]) -> i32 {
    let dr = i32::from(r) - bg[0];
    let dg = i32::from(g) - bg[1];
    let db = i32::from(b) - bg[2];
    dr * dr + dg * dg + db * db
}

#[inline(always)]
pub(super) fn rgb_chroma_u8(r: u8, g: u8, b: u8) -> u8 {
    r.max(g).max(b) - r.min(g).min(b)
}

#[inline(always)]
pub(super) fn rgb_dist_sq_u8(r: u8, g: u8, b: u8, bg: [f32; 3]) -> f32 {
    let dr = f32::from(r) - bg[0];
    let dg = f32::from(g) - bg[1];
    let db = f32::from(b) - bg[2];
    dr * dr + dg * dg + db * db
}

#[inline(always)]
pub(super) fn rgb_dist_u8(r: u8, g: u8, b: u8, bg: [f32; 3]) -> f32 {
    rgb_dist_sq_u8(r, g, b, bg).sqrt()
}

/// Precomputed reciprocals for branch-light inline Algebraic Color-to-Alpha (`Photoshop Remove Matte`).
#[derive(Clone, Copy)]
pub(super) struct UnmixContext {
    bg_norm: [f32; 3],
    inv_bg: [f32; 3],
    inv_1m_bg: [f32; 3],
    noise_dead: f32,
}

impl UnmixContext {
    pub(super) fn new(bg_rgb_255: [f32; 3], ch_noise_p99: f32) -> Self {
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
    pub(super) fn alpha_unmix_u8(&self, r: u8, g: u8, b: u8) -> f32 {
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

    let Some(expected_rgba) = width.checked_mul(height).and_then(|n| n.checked_mul(4)) else {
        return default_false;
    };
    if width < 8 || height < 8 || rgba.len() != expected_rgba {
        return default_false;
    }

    let pixels: &[[u8; 4]] = bytemuck::cast_slice(rgba);
    let inset = if width >= 32 && height >= 32 { 2usize } else { 0usize };
    let ring = BORDER_RING_PX
        .min((width - inset * 2) / 2)
        .min((height - inset * 2) / 2)
        .max(1);
    let step_x = (width / 1024).max(1);
    let step_y = (height / 1024).max(1);
    let est_h = (width / step_x + 1)
        .saturating_mul(ring)
        .min(width.saturating_mul(height));
    let est_v = (height / step_y + 1)
        .saturating_mul(ring)
        .min(width.saturating_mul(height));

    let mut top_s: Vec<[u8; 3]> = Vec::with_capacity(est_h);
    let mut bot_s: Vec<[u8; 3]> = Vec::with_capacity(est_h);
    let mut left_s: Vec<[u8; 3]> = Vec::with_capacity(est_v);
    let mut right_s: Vec<[u8; 3]> = Vec::with_capacity(est_v);

    for dy in 0..ring {
        let top_row = (inset + dy) * width;
        let bot_row = (height - 1 - inset - dy) * width;
        let mut x = inset;
        while x + inset < width {
            let t = pixels[top_row + x];
            top_s.push([t[0], t[1], t[2]]);
            let b = pixels[bot_row + x];
            bot_s.push([b[0], b[1], b[2]]);
            x += step_x;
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
        y += step_y;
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
