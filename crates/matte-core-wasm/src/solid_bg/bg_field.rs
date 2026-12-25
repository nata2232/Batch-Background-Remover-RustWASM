//! Smoothly varying studio backdrop field `B(x, y)` (U4):
//! - Tier A: 6-coefficient 2D Quadratic Polynomial fit via ridge-regularized 3-step Huber IRLS
//!   with asymmetric cast-shadow outlier rejection (`< 0.1ms`, `~1 KB` stack, `0 bytes/px` RAM).
//! - Tier B: `<= 128x128` Coarse-Grid Laplace Harmonic (`Delta B = 0`) interpolation solved with
//!   40 Red-Black SOR (`omega = 1.65`) sweeps (`< 3ms`, `<= 196 KB` fixed `O(1)` RAM) for
//!   cyclorama floor/wall seams that a quadratic polynomial cannot capture exactly.
//!
//! Strictly gated against outdoor/busy non-studio photos (e.g. blue sky + green grass) via
//! exterior local spatial smoothness and hue-family consistency checks.

use super::border_profile::{rgb_chroma_u8, BorderBgProfile};

const POLY_HUBER_DELTA: f64 = 6.0;
const POLY_SHADOW_RESIDUAL: f64 = -12.0;
const POLY_ACCEPT_P90: f32 = 8.5;
const HARMONIC_ACCEPT_P90: f32 = 7.5;
const HARMONIC_GRID_MAX: usize = 128;
const HARMONIC_SOR_ITERS: usize = 40;
const HARMONIC_SOR_OMEGA: f32 = 1.65;

/// Spatially varying (or constant) background color model `B(x, y)` in `0..=255` RGB.
#[derive(Debug, Clone)]
pub enum StudioBgField {
    /// Zero-overhead constant background color (flat POD / uniform solid backdrop).
    Constant([f32; 3]),
    /// 6-coefficient 2D quadratic polynomial per RGB channel on normalized `[-1, 1]^2`.
    QuadraticPoly {
        coeffs: [[f64; 6]; 3],
        inv_w: f64,
        inv_h: f64,
        mean_rgb: [f32; 3],
    },
    /// Bilinearly interpolated `<= 128x128` coarse Laplace harmonic grid (`<= 196 KB` fixed RAM).
    HarmonicGrid {
        gw: usize,
        gh: usize,
        width: usize,
        height: usize,
        rgb: Vec<[f32; 3]>,
        mean_rgb: [f32; 3],
    },
    /// Periodic 2-tone neutral fake PNG transparency checkerboard (`M3`, `0 bytes/px` RAM).
    /// Detected via masked 1D border autocorrelation + fundamental DFT phase extraction
    /// (`c_1 = -(2 i P / pi) * exp(-i 2 pi phi / P)`), handling occluded borders and non-integer
    /// tile periods (e.g. `40.98 px`) with seamless segment-`B1..B2` matching on tile seams.
    Checkerboard {
        b1: [f32; 3],
        b2: [f32; 3],
        b1_i32: [i32; 3],
        b2_i32: [i32; 3],
        px: f64,
        py: f64,
        phi_x: f64,
        phi_y: f64,
        flip: bool,
        /// `true` for exact screenshot/digital PNG checkerboards; `false` for AI-generated
        /// fake checkerboards that contain local tile phase slips (`M3`).
        phase_locked: bool,
        mean_rgb: [f32; 3],
    },
}

/// Fitted smooth studio backdrop profile returned when a non-flat studio backdrop is detected.
#[derive(Debug, Clone)]
pub struct SmoothStudioBgFit {
    pub field: StudioBgField,
    pub residual_p90: f32,
    pub residual_p99: f32,
    pub ch_noise_p99: f32,
    pub border_chroma_p99: f32,
    pub max_bg_span: f32,
}

impl StudioBgField {
    /// Evaluates `B(x, y)` in `0..=255` RGB at full-resolution pixel coordinate `(x, y)`.
    #[inline(always)]
    pub fn eval(&self, x: usize, y: usize) -> [f32; 3] {
        match self {
            Self::Constant(rgb) => *rgb,
            Self::QuadraticPoly {
                coeffs,
                inv_w,
                inv_h,
                ..
            } => {
                let xn = (x as f64) * (*inv_w) - 1.0;
                let yn = (y as f64) * (*inv_h) - 1.0;
                let xx = xn * xn;
                let xy = xn * yn;
                let yy = yn * yn;
                let eval_c = |c: &[f64; 6]| -> f32 {
                    (c[0] + c[1] * xn + c[2] * yn + c[3] * xx + c[4] * xy + c[5] * yy)
                        .clamp(0.0, 255.0) as f32
                };
                [eval_c(&coeffs[0]), eval_c(&coeffs[1]), eval_c(&coeffs[2])]
            }
            Self::HarmonicGrid {
                gw,
                gh,
                width,
                height,
                rgb,
                ..
            } => {
                let fx = if *width > 1 {
                    (x as f64 * (*gw - 1) as f64) / (*width - 1) as f64
                } else {
                    0.0
                };
                let fy = if *height > 1 {
                    (y as f64 * (*gh - 1) as f64) / (*height - 1) as f64
                } else {
                    0.0
                };
                let x0 = (fx.floor() as usize).min(*gw - 1);
                let y0 = (fy.floor() as usize).min(*gh - 1);
                let x1 = (x0 + 1).min(*gw - 1);
                let y1 = (y0 + 1).min(*gh - 1);
                let wx = (fx - x0 as f64) as f32;
                let wy = (fy - y0 as f64) as f32;
                let inv_wx = 1.0 - wx;
                let inv_wy = 1.0 - wy;

                let c00 = rgb[y0 * *gw + x0];
                let c10 = rgb[y0 * *gw + x1];
                let c01 = rgb[y1 * *gw + x0];
                let c11 = rgb[y1 * *gw + x1];
                let w00 = inv_wx * inv_wy;
                let w10 = wx * inv_wy;
                let w01 = inv_wx * wy;
                let w11 = wx * wy;
                [
                    (c00[0] * w00 + c10[0] * w10 + c01[0] * w01 + c11[0] * w11).clamp(0.0, 255.0),
                    (c00[1] * w00 + c10[1] * w10 + c01[1] * w01 + c11[1] * w11).clamp(0.0, 255.0),
                    (c00[2] * w00 + c10[2] * w10 + c01[2] * w01 + c11[2] * w11).clamp(0.0, 255.0),
                ]
            }
            Self::Checkerboard {
                b1,
                b2,
                px,
                py,
                phi_x,
                phi_y,
                flip,
                ..
            } => {
                let half_px = 0.5 * (*px);
                let half_py = 0.5 * (*py);
                let ux = ((x as f64 - *phi_x) / half_px).rem_euclid(2.0);
                let uy = ((y as f64 - *phi_y) / half_py).rem_euclid(2.0);
                let is_b1 = ((ux >= 1.0) ^ (uy >= 1.0)) ^ *flip;
                // Smooth 1px anti-aliased transition across tile seam so edge unmixing stays clean
                let dx_seam = ux.fract().min(1.0 - ux.fract()) * half_px;
                let dy_seam = uy.fract().min(1.0 - uy.fract()) * half_py;
                if dx_seam < 0.75 || dy_seam < 0.75 {
                    [
                        0.5 * (b1[0] + b2[0]),
                        0.5 * (b1[1] + b2[1]),
                        0.5 * (b1[2] + b2[2]),
                    ]
                } else if is_b1 {
                    *b1
                } else {
                    *b2
                }
            }
        }
    }

    #[inline(always)]
    pub fn eval_i32(&self, x: usize, y: usize) -> [i32; 3] {
        let [r, g, b] = self.eval(x, y);
        [r.round() as i32, g.round() as i32, b.round() as i32]
    }

    #[inline(always)]
    pub fn is_checkerboard(&self) -> bool {
        matches!(self, Self::Checkerboard { .. })
    }

    #[inline(always)]
    pub fn is_unphased_checkerboard(&self) -> bool {
        matches!(self, Self::Checkerboard { phase_locked: false, .. })
    }

    /// Resolves the exact local checkerboard tile color (`B1` or `B2`) for a narrow-band fringe
    /// pixel at `(x, y)` on an AI phase-slipped checkerboard by inspecting the nearest original
    /// `STATE_BG` neighbor within radius `<= 6`.
    #[inline(never)]
    #[allow(clippy::too_many_arguments)]
    pub fn eval_checker_near_bg(
        &self,
        x: usize,
        y: usize,
        width: usize,
        height: usize,
        state: &[u8],
        orig_px: &[[u8; 4]],
        state_bg: u8,
    ) -> [f32; 3] {
        let Self::Checkerboard {
            b1,
            b2,
            b1_i32,
            b2_i32,
            phase_locked,
            ..
        } = self
        else {
            return self.eval(x, y);
        };
        if *phase_locked {
            return self.eval(x, y);
        }
        let mut vote_b1 = 0u32;
        let mut vote_b2 = 0u32;
        for r in 1usize..=6 {
            let candidates = [
                (x >= r).then(|| (x - r, y)),
                (x + r < width).then(|| (x + r, y)),
                (y >= r).then(|| (x, y - r)),
                (y + r < height).then(|| (x, y + r)),
                (x >= r && y >= r).then(|| (x - r, y - r)),
                (x + r < width && y >= r).then(|| (x + r, y - r)),
                (x >= r && y + r < height).then(|| (x - r, y + r)),
                (x + r < width && y + r < height).then(|| (x + r, y + r)),
            ];
            for (nx, ny) in candidates.into_iter().flatten() {
                let ni = ny * width + nx;
                if state[ni] != state_bg {
                    continue;
                }
                let p = orig_px[ni];
                let d1 = (i32::from(p[0]) - b1_i32[0]).pow(2)
                    + (i32::from(p[1]) - b1_i32[1]).pow(2)
                    + (i32::from(p[2]) - b1_i32[2]).pow(2);
                let d2 = (i32::from(p[0]) - b2_i32[0]).pow(2)
                    + (i32::from(p[1]) - b2_i32[1]).pow(2)
                    + (i32::from(p[2]) - b2_i32[2]).pow(2);
                if d1 + 144 < d2 {
                    vote_b1 += 1;
                } else if d2 + 144 < d1 {
                    vote_b2 += 1;
                }
            }
            if vote_b1 > 0 || vote_b2 > 0 {
                break;
            }
        }
        if vote_b1 > vote_b2 {
            *b1
        } else if vote_b2 > vote_b1 {
            *b2
        } else {
            self.mean_rgb()
        }
    }

    /// Returns squared RGB distance from `px` to this backdrop field at `(x, y)`.
    /// For phase-locked `Checkerboard`, enforces exact global tile parity inside tiles and
    /// segment `B1 -- B2` matching on seams; for AI phase-slipped `Checkerboard`, matches
    /// neutral pixels along segment `B1 -- B2` cleanly across phase slips.
    #[inline(always)]
    pub fn bg_dist_sq_i32(&self, x: usize, y: usize, px: [u8; 4]) -> i32 {
        match self {
            Self::Checkerboard {
                b1,
                b2,
                b1_i32,
                b2_i32,
                px: per_x,
                py: per_y,
                phi_x,
                phi_y,
                flip,
                phase_locked,
                ..
            } => {
                if !*phase_locked {
                    return dist_sq_to_segment_u8(px, *b1, *b2);
                }
                let half_px = 0.5 * (*per_x);
                let half_py = 0.5 * (*per_y);
                let ux = ((x as f64 - *phi_x) / half_px).rem_euclid(2.0);
                let uy = ((y as f64 - *phi_y) / half_py).rem_euclid(2.0);
                let dx_seam = ux.fract().min(1.0 - ux.fract()) * half_px;
                let dy_seam = uy.fract().min(1.0 - uy.fract()) * half_py;
                let seam_tol = (0.09 * half_px.min(half_py)).clamp(1.6, 2.5);
                if dx_seam <= seam_tol || dy_seam <= seam_tol {
                    dist_sq_to_segment_u8(px, *b1, *b2)
                } else {
                    let is_b1 = ((ux >= 1.0) ^ (uy >= 1.0)) ^ *flip;
                    let target = if is_b1 { *b1_i32 } else { *b2_i32 };
                    let dr = i32::from(px[0]) - target[0];
                    let dg = i32::from(px[1]) - target[1];
                    let db = i32::from(px[2]) - target[2];
                    dr * dr + dg * dg + db * db
                }
            }
            _ => {
                let target = self.eval_i32(x, y);
                let dr = i32::from(px[0]) - target[0];
                let dg = i32::from(px[1]) - target[1];
                let db = i32::from(px[2]) - target[2];
                dr * dr + dg * dg + db * db
            }
        }
    }

    /// For `Checkerboard`, returns `Some(true)` on dark tiles (`B1`), `Some(false)` on light
    /// tiles (`B2`), and `None` on seams or non-checkerboard fields.
    /// When `phase_locked == false` (AI phase-slipped checkerboard), classifies directly by
    /// tight endpoint membership (`d <= 16 RGB` to `B1` vs `B2`).
    #[inline(always)]
    pub fn checkerboard_tile_parity(&self, x: usize, y: usize, px: [u8; 4]) -> Option<bool> {
        let Self::Checkerboard {
            b1_i32,
            b2_i32,
            px: per_x,
            py: per_y,
            phi_x,
            phi_y,
            flip,
            phase_locked,
            ..
        } = self
        else {
            return None;
        };
        if !*phase_locked {
            let d1 = (i32::from(px[0]) - b1_i32[0]).pow(2)
                + (i32::from(px[1]) - b1_i32[1]).pow(2)
                + (i32::from(px[2]) - b1_i32[2]).pow(2);
            let d2 = (i32::from(px[0]) - b2_i32[0]).pow(2)
                + (i32::from(px[1]) - b2_i32[1]).pow(2)
                + (i32::from(px[2]) - b2_i32[2]).pow(2);
            if d1 <= 16 * 16 && d1 + 144 < d2 {
                return Some(true);
            }
            if d2 <= 16 * 16 && d2 + 144 < d1 {
                return Some(false);
            }
            return None;
        }
        let half_px = 0.5 * (*per_x);
        let half_py = 0.5 * (*per_y);
        let ux = ((x as f64 - *phi_x) / half_px).rem_euclid(2.0);
        let uy = ((y as f64 - *phi_y) / half_py).rem_euclid(2.0);
        let dx_seam = ux.fract().min(1.0 - ux.fract()) * half_px;
        let dy_seam = uy.fract().min(1.0 - uy.fract()) * half_py;
        let seam_tol = (0.09 * half_px.min(half_py)).clamp(1.6, 2.5);
        if dx_seam <= seam_tol || dy_seam <= seam_tol {
            return None;
        }
        Some(((ux >= 1.0) ^ (uy >= 1.0)) ^ *flip)
    }

    #[inline(always)]
    pub fn mean_rgb(&self) -> [f32; 3] {
        match self {
            Self::Constant(rgb) => *rgb,
            Self::QuadraticPoly { mean_rgb, .. }
            | Self::HarmonicGrid { mean_rgb, .. }
            | Self::Checkerboard { mean_rgb, .. } => *mean_rgb,
        }
    }
}

#[inline(always)]
fn dist_sq_to_segment_u8(px: [u8; 4], a: [f32; 3], b: [f32; 3]) -> i32 {
    let vr = b[0] - a[0];
    let vg = b[1] - a[1];
    let vb = b[2] - a[2];
    let vv = vr * vr + vg * vg + vb * vb;
    let dr = f32::from(px[0]) - a[0];
    let dg = f32::from(px[1]) - a[1];
    let db = f32::from(px[2]) - a[2];
    let t = if vv > 1e-4 {
        ((dr * vr + dg * vg + db * vb) / vv).clamp(0.0, 1.0)
    } else {
        0.0
    };
    let rr = dr - t * vr;
    let rg = dg - t * vg;
    let rb = db - t * vb;
    (rr * rr + rg * rg + rb * rb).round() as i32
}

/// Solves a 6x6 symmetric positive-definite system `A * x = b` via Cholesky `L * L^T` in `f64`.
fn solve_spd_6x6(a: &[[f64; 6]; 6], b: &[f64; 6]) -> Option<[f64; 6]> {
    let mut l = [[0.0f64; 6]; 6];
    for i in 0..6 {
        for j in 0..=i {
            let mut sum = a[i][j];
            for (&lik, &ljk) in l[i].iter().zip(&l[j]).take(j) {
                sum -= lik * ljk;
            }
            if i == j {
                if sum <= 1e-12 || !sum.is_finite() {
                    return None;
                }
                l[i][j] = sum.sqrt();
            } else {
                l[i][j] = sum / l[j][j];
            }
        }
    }

    // Forward substitution: L * y = b
    let mut y = [0.0f64; 6];
    for i in 0..6 {
        let mut sum = b[i];
        for k in 0..i {
            sum -= l[i][k] * y[k];
        }
        y[i] = sum / l[i][i];
    }

    // Backward substitution: L^T * x = y
    let mut x = [0.0f64; 6];
    for i in (0..6).rev() {
        let mut sum = y[i];
        for k in (i + 1)..6 {
            sum -= l[k][i] * x[k];
        }
        x[i] = sum / l[i][i];
        if !x[i].is_finite() {
            return None;
        }
    }
    Some(x)
}

fn percentile_sorted_f32(sorted: &[f32], q: f32) -> f32 {
    if sorted.is_empty() {
        return 0.0;
    }
    let idx = ((sorted.len() - 1) as f32 * q.clamp(0.0, 1.0)).round() as usize;
    sorted[idx.min(sorted.len() - 1)]
}

#[inline(always)]
fn eval_poly_channel(c: &[f64; 6], xn: f64, yn: f64) -> f64 {
    c[0] + c[1] * xn + c[2] * yn + c[3] * xn * xn + c[4] * xn * yn + c[5] * yn * yn
}

fn median_u8(vals: &mut [u8]) -> f32 {
    if vals.is_empty() {
        return 0.0;
    }
    let mid = vals.len() / 2;
    let (_, m, _) = vals.select_nth_unstable(mid);
    f32::from(*m)
}

/// Estimates exact sub-pixel period `P in [8, 128]` and phase `phi in [0, P)` from a masked 1D
/// border luma strip using normalized autocorrelation (requiring a genuine negative half-period
/// valley `r <= -0.45` followed by a strong positive peak `r >= 0.65`) + SymPy-proven fundamental
/// DFT phase extraction `c1 = -(2 i P / pi) exp(-i 2 pi phi / P)` + local fine-period polish.
/// Returns `(period, phi, global_square_corr, local_ac_score)`.
fn estimate_1d_checker_axis(strip: &[(f64, bool)]) -> Option<(f64, f64, f64, f64)> {
    let len = strip.len();
    if len < 32 {
        return None;
    }
    let valid_cnt = strip.iter().filter(|&&(_, m)| m).count();
    if valid_cnt * 10 < len * 4 {
        return None;
    }

    let max_lag = 128usize.min(len / 3);
    if max_lag < 10 {
        return None;
    }

    let autocorr_at = |lag: usize| -> Option<f64> {
        let mut sum_ab = 0.0f64;
        let mut sum_a2 = 0.0f64;
        let mut sum_b2 = 0.0f64;
        let mut pairs = 0usize;
        for k in 0..(len - lag) {
            let (sa, ma) = strip[k];
            let (sb, mb) = strip[k + lag];
            if ma && mb {
                sum_ab += sa * sb;
                sum_a2 += sa * sa;
                sum_b2 += sb * sb;
                pairs += 1;
            }
        }
        if pairs < 16 || sum_a2 <= 1e-6 || sum_b2 <= 1e-6 {
            return None;
        }
        Some(sum_ab / (sum_a2 * sum_b2).sqrt())
    };

    let mut ac = vec![0.0f64; max_lag + 1];
    let mut ac_ok = vec![false; max_lag + 1];
    for lag in 3..=max_lag {
        if let Some(r) = autocorr_at(lag) {
            ac[lag] = r;
            ac_ok[lag] = true;
        }
    }

    // 1. Find the FIRST strong negative valley (half-period P/2, alternating dark/light tile!)
    let mut valley_lag = 0usize;
    let mut valley_val = 0.0f64;
    for lag in 4..=(max_lag / 2).max(4) {
        if !ac_ok[lag] {
            continue;
        }
        if ac[lag] < valley_val {
            valley_val = ac[lag];
            valley_lag = lag;
        }
        // Stop once we clearly climb out of the first deep negative valley
        if valley_val <= -0.45 && ac[lag] > valley_val + 0.35 && lag >= valley_lag + 2 {
            break;
        }
    }
    if valley_lag < 4 || valley_val > -0.45 {
        return None;
    }

    // 2. Find strongest positive full-period peak near `2 * valley_lag`
    let p_lo = (valley_lag * 2).saturating_sub(4).max(valley_lag + 3);
    let p_hi = (valley_lag * 2 + 5).min(max_lag);
    let mut peak_lag = 0usize;
    let mut peak_val = -1.0f64;
    for lag in p_lo..=p_hi {
        if ac_ok[lag] && ac[lag] > peak_val {
            peak_val = ac[lag];
            peak_lag = lag;
        }
    }
    if peak_lag < 8 || peak_val < 0.65 {
        return None;
    }

    // 3. Parabolic sub-pixel interpolation around `peak_lag`
    let mut period = peak_lag as f64;
    if peak_lag > 1 && peak_lag < max_lag && ac_ok[peak_lag - 1] && ac_ok[peak_lag + 1] {
        let y0 = ac[peak_lag - 1];
        let y1 = ac[peak_lag];
        let y2 = ac[peak_lag + 1];
        let denom = y0 - 2.0 * y1 + y2;
        if denom.abs() > 1e-6 {
            let delta = (0.5 * (y0 - y2) / denom).clamp(-0.5, 0.5);
            period += delta;
        }
    }

    // 4. Fundamental DFT phase extraction + fine period polish (+/-0.45 px in 0.05 px steps)
    //    SymPy-proven identity: c1 = -(2 i P / pi) exp(-i 2 pi phi / P) => phi = -(P / 2pi) arg(i * c1)
    let eval_period = |p_cand: f64| -> (f64, f64) {
        let omega = std::f64::consts::TAU / p_cand;
        let mut re = 0.0f64;
        let mut im = 0.0f64;
        for (k, &(s_val, mask)) in strip.iter().enumerate() {
            if !mask {
                continue;
            }
            let ang = omega * (k as f64);
            re += s_val * ang.cos();
            im -= s_val * ang.sin();
        }
        // i * (re + i * im) = (-im) + i * re
        let phi = (-p_cand / std::f64::consts::TAU * re.atan2(-im)).rem_euclid(p_cand);
        // Measure masked correlation against square wave sgn(sin(2pi*(k - phi)/P))
        let mut dot = 0.0f64;
        let mut norm_s = 0.0f64;
        let mut cnt = 0.0f64;
        for (k, &(s_val, mask)) in strip.iter().enumerate() {
            if !mask {
                continue;
            }
            let sq = if (omega * (k as f64 - phi)).sin() >= 0.0 {
                1.0
            } else {
                -1.0
            };
            dot += s_val * sq;
            norm_s += s_val * s_val;
            cnt += 1.0;
        }
        let corr = if norm_s > 1e-6 && cnt > 0.0 {
            (dot / (norm_s * cnt).sqrt()).abs()
        } else {
            0.0
        };
        (phi, corr)
    };

    let mut best_p = period;
    let (mut best_phi, mut best_corr) = eval_period(period);
    for step in -9..=9i32 {
        let p_cand = period + f64::from(step) * 0.05;
        if !(7.5..=130.0).contains(&p_cand) {
            continue;
        }
        let (phi_c, corr_c) = eval_period(p_cand);
        if corr_c > best_corr {
            best_corr = corr_c;
            best_p = p_cand;
            best_phi = phi_c;
        }
    }

    // Return local autocorrelation score (`peak_val - valley_val`) alongside global DFT phase
    // so AI-generated checkerboards with 1-tile phase slips still pass 1D periodicity cleanly!
    let local_score = peak_val - valley_val;
    Some((best_p, best_phi, best_corr, local_score))
}

/// Detects a periodic 2-tone neutral fake PNG transparency checkerboard backdrop (`M3`) in
/// `< 0.5 ms` (`0 bytes/px` RAM) by analyzing the 4 inset perimeter lines via Otsu bimodal luma
/// clustering, masked 1D autocorrelation (negative half-period valley + positive peak), and
/// SymPy-verified fundamental DFT phase extraction.
///
/// Immediately returns `None` on already-uniform solid backdrops, colorful outdoor borders,
/// 1D stripes, or smooth vignettes.
pub fn fit_checkerboard_bg_field(
    rgba: &[u8],
    width: usize,
    height: usize,
    profile: BorderBgProfile,
) -> Option<SmoothStudioBgFit> {
    if profile.is_uniform_bg || width < 48 || height < 48 {
        return None;
    }
    let n = width.checked_mul(height)?;
    let expected_rgba = n.checked_mul(4)?;
    if rgba.len() != expected_rgba {
        return None;
    }

    let pixels: &[[u8; 4]] = bytemuck::cast_slice(rgba);
    let inset = 3usize.min(width / 8).min(height / 8);

    // 1. Collect neutral perimeter samples along the 4 inset lines & run Otsu 1D luma split
    let mut hist = [0u32; 256];
    let mut neutral_total = 0u32;
    let mut border_total = 0u32;

    let mut visit_border = |p: [u8; 4]| {
        border_total += 1;
        if rgb_chroma_u8(p[0], p[1], p[2]) <= 18 {
            let y = ((77 * u32::from(p[0]) + 150 * u32::from(p[1]) + 29 * u32::from(p[2]) + 128)
                >> 8) as usize;
            hist[y.min(255)] += 1;
            neutral_total += 1;
        }
    };

    let top_y = inset;
    let bot_y = height - 1 - inset;
    let left_x = inset;
    let right_x = width - 1 - inset;
    for x in inset..=right_x {
        visit_border(pixels[top_y * width + x]);
        visit_border(pixels[bot_y * width + x]);
    }
    for y in (inset + 1)..bot_y {
        visit_border(pixels[y * width + left_x]);
        visit_border(pixels[y * width + right_x]);
    }

    if border_total < 64 || neutral_total.saturating_mul(100) < border_total.saturating_mul(65) {
        return None;
    }

    // Exact 1D Otsu threshold over `hist`
    let total_f = f64::from(neutral_total);
    let mut sum_all = 0.0f64;
    for (v, &c) in hist.iter().enumerate() {
        sum_all += (v as f64) * f64::from(c);
    }
    let mut w_b = 0.0f64;
    let mut sum_b = 0.0f64;
    let mut best_var = -1.0f64;
    let mut best_t = 128usize;
    for (t_idx, &c) in hist.iter().enumerate().take(255) {
        w_b += f64::from(c);
        if w_b <= 0.0 {
            continue;
        }
        let w_f = total_f - w_b;
        if w_f <= 0.0 {
            break;
        }
        sum_b += (t_idx as f64) * f64::from(c);
        let m_b = sum_b / w_b;
        let m_f = (sum_all - sum_b) / w_f;
        let diff = m_b - m_f;
        let between_var = w_b * w_f * diff * diff;
        if between_var > best_var {
            best_var = between_var;
            best_t = t_idx;
        }
    }

    // Gather RGB medians for cluster 1 (dark tile B1) and cluster 2 (light tile B2)
    let mut c1_r = Vec::new();
    let mut c1_g = Vec::new();
    let mut c1_b = Vec::new();
    let mut c2_r = Vec::new();
    let mut c2_g = Vec::new();
    let mut c2_b = Vec::new();
    let mut push_cluster = |p: [u8; 4]| {
        if rgb_chroma_u8(p[0], p[1], p[2]) <= 18 {
            let y = ((77 * u32::from(p[0]) + 150 * u32::from(p[1]) + 29 * u32::from(p[2]) + 128)
                >> 8) as usize;
            if y <= best_t {
                c1_r.push(p[0]);
                c1_g.push(p[1]);
                c1_b.push(p[2]);
            } else {
                c2_r.push(p[0]);
                c2_g.push(p[1]);
                c2_b.push(p[2]);
            }
        }
    };
    for x in inset..=right_x {
        push_cluster(pixels[top_y * width + x]);
        push_cluster(pixels[bot_y * width + x]);
    }
    for y in (inset + 1)..bot_y {
        push_cluster(pixels[y * width + left_x]);
        push_cluster(pixels[y * width + right_x]);
    }

    // Both dark & light checkerboard tiles must represent >= 22% of neutral border samples
    if c1_r.len() * 100 < (neutral_total as usize) * 22
        || c2_r.len() * 100 < (neutral_total as usize) * 22
    {
        return None;
    }

    let b1 = [median_u8(&mut c1_r), median_u8(&mut c1_g), median_u8(&mut c1_b)];
    let b2 = [median_u8(&mut c2_r), median_u8(&mut c2_g), median_u8(&mut c2_b)];
    let sep_rgb = ((b2[0] - b1[0]).powi(2) + (b2[1] - b1[1]).powi(2) + (b2[2] - b1[2]).powi(2))
        .sqrt();
    let ch1 = b1[0].max(b1[1]).max(b1[2]) - b1[0].min(b1[1]).min(b1[2]);
    let ch2 = b2[0].max(b2[1]).max(b2[2]) - b2[0].min(b2[1]).min(b2[2]);
    if !(14.0..=115.0).contains(&sep_rgb) || ch1 > 16.0 || ch2 > 16.0 {
        return None;
    }

    let y1 = 0.299 * f64::from(b1[0]) + 0.587 * f64::from(b1[1]) + 0.114 * f64::from(b1[2]);
    let y2 = 0.299 * f64::from(b2[0]) + 0.587 * f64::from(b2[1]) + 0.114 * f64::from(b2[2]);
    let y_mid = 0.5 * (y1 + y2);
    let y_half = (0.5 * (y2 - y1)).abs().max(4.0);

    // 2. Build masked 1D strips for all 4 sides (handles foreground touching 1-2 sides!)
    let make_strip_sample = |p: [u8; 4]| -> (f64, bool) {
        let d_seg = dist_sq_to_segment_u8(p, b1, b2);
        let ok = d_seg <= 20 * 20 && rgb_chroma_u8(p[0], p[1], p[2]) <= 22;
        let yv = 0.299 * f64::from(p[0]) + 0.587 * f64::from(p[1]) + 0.114 * f64::from(p[2]);
        let s = ((yv - y_mid) / y_half).clamp(-1.25, 1.25);
        (s, ok)
    };

    let build_row_strip = |y_row: usize| -> Vec<(f64, bool)> {
        let base = y_row * width;
        (0..width).map(|x| make_strip_sample(pixels[base + x])).collect()
    };
    let build_col_strip = |x_col: usize| -> Vec<(f64, bool)> {
        (0..height)
            .map(|y| make_strip_sample(pixels[y * width + x_col]))
            .collect()
    };

    // Probe top & bottom (plus slight inner offset) and pick cleanest X axis; same for Y axis
    let mut best_x: Option<(f64, f64, f64, f64)> = None;
    for &ry in &[top_y, (top_y + 4).min(height - 1), bot_y, bot_y.saturating_sub(4)] {
        let strip = build_row_strip(ry);
        if let Some(cand) = estimate_1d_checker_axis(&strip) {
            if best_x.is_none_or(|b| cand.3 > b.3) {
                best_x = Some(cand);
            }
        }
    }
    let mut best_y: Option<(f64, f64, f64, f64)> = None;
    for &cx in &[left_x, (left_x + 4).min(width - 1), right_x, right_x.saturating_sub(4)] {
        let strip = build_col_strip(cx);
        if let Some(cand) = estimate_1d_checker_axis(&strip) {
            if best_y.is_none_or(|b| cand.3 > b.3) {
                best_y = Some(cand);
            }
        }
    }

    let (px, phi_x, corr_x, _) = best_x?;
    let (py, phi_y, corr_y, _) = best_y?;

    // Checkerboard tiles must be square (within 14% aspect tolerance, blocking 1D stripes)
    if (px - py).abs() / px.max(py) > 0.14 {
        return None;
    }

    // 2D Orthogonal & Diagonal Checkerboard Verification (immune to AI phase slips!):
    // Shifting inward by `half_p` MUST flip dark<->light (`corr_orth <= -0.45`) while shifting
    // diagonally by `(half_p, half_p)` MUST preserve tile polarity (`corr_diag >= +0.45`).
    let half_p = (0.25 * (px + py)).round().clamp(4.0, 64.0) as usize;
    let mut orth_ab = 0.0f64;
    let mut orth_a2 = 0.0f64;
    let mut orth_b2 = 0.0f64;
    let mut orth_cnt = 0usize;
    let mut diag_ab = 0.0f64;
    let mut diag_a2 = 0.0f64;
    let mut diag_b2 = 0.0f64;
    let mut diag_cnt = 0usize;

    let mut acc_2d_pair = |x0: usize, y0: usize, xo: usize, yo: usize, xd: usize, yd: usize| {
        let (s0, m0) = make_strip_sample(pixels[y0 * width + x0]);
        if !m0 {
            return;
        }
        let (so, mo) = make_strip_sample(pixels[yo * width + xo]);
        if mo {
            orth_ab += s0 * so;
            orth_a2 += s0 * s0;
            orth_b2 += so * so;
            orth_cnt += 1;
        }
        let (sd, md) = make_strip_sample(pixels[yd * width + xd]);
        if md {
            diag_ab += s0 * sd;
            diag_a2 += s0 * s0;
            diag_b2 += sd * sd;
            diag_cnt += 1;
        }
    };

    if top_y + half_p < height && width > half_p + inset + 1 {
        for x in inset..(width - half_p) {
            acc_2d_pair(x, top_y, x, top_y + half_p, x + half_p, top_y + half_p);
        }
    }
    if bot_y >= half_p && width > half_p + inset + 1 {
        for x in inset..(width - half_p) {
            acc_2d_pair(x, bot_y, x, bot_y - half_p, x + half_p, bot_y - half_p);
        }
    }
    if left_x + half_p < width && height > half_p + inset + 1 {
        for y in inset..(height - half_p) {
            acc_2d_pair(left_x, y, left_x + half_p, y, left_x + half_p, y + half_p);
        }
    }
    if right_x >= half_p && height > half_p + inset + 1 {
        for y in inset..(height - half_p) {
            acc_2d_pair(right_x, y, right_x - half_p, y, right_x - half_p, y + half_p);
        }
    }

    if orth_cnt < 48 || diag_cnt < 48 || orth_a2 <= 1e-6 || orth_b2 <= 1e-6 || diag_a2 <= 1e-6 || diag_b2 <= 1e-6 {
        return None;
    }
    let corr_orth = orth_ab / (orth_a2 * orth_b2).sqrt();
    let corr_diag = diag_ab / (diag_a2 * diag_b2).sqrt();
    if corr_orth > -0.45 || corr_diag < 0.45 {
        return None;
    }

    let b1_i32 = [b1[0].round() as i32, b1[1].round() as i32, b1[2].round() as i32];
    let b2_i32 = [b2[0].round() as i32, b2[1].round() as i32, b2[2].round() as i32];
    let mean_rgb = [
        0.5 * (b1[0] + b2[0]),
        0.5 * (b1[1] + b2[1]),
        0.5 * (b1[2] + b2[2]),
    ];

    // 3. Test whether global phase is locked across all 4 borders (`phase_locked = true`)
    //    vs locally phase-slipped AI checkerboard (`phase_locked = false`).
    let eval_mode = |phase_locked: bool, flip: bool| -> (StudioBgField, Vec<f32>, Vec<f32>, Vec<f32>, f32, f32) {
        let field = StudioBgField::Checkerboard {
            b1,
            b2,
            b1_i32,
            b2_i32,
            px,
            py,
            phi_x,
            phi_y,
            flip,
            phase_locked,
            mean_rgb,
        };
        let mut all_dists = Vec::with_capacity((width + height) * 2);
        let mut inlier_dists = Vec::with_capacity((width + height) * 2);
        let mut ch_devs = Vec::with_capacity((width + height) * 2);
        let mut endpoint_hits = 0usize;
        let mut check_pt = |x: usize, y: usize| {
            let p = pixels[y * width + x];
            let d = (field.bg_dist_sq_i32(x, y, p) as f32).sqrt();
            all_dists.push(d);
            let d1 = (i32::from(p[0]) - b1_i32[0]).pow(2)
                + (i32::from(p[1]) - b1_i32[1]).pow(2)
                + (i32::from(p[2]) - b1_i32[2]).pow(2);
            let d2 = (i32::from(p[0]) - b2_i32[0]).pow(2)
                + (i32::from(p[1]) - b2_i32[1]).pow(2)
                + (i32::from(p[2]) - b2_i32[2]).pow(2);
            if d1.min(d2) <= 16 * 16 {
                endpoint_hits += 1;
            }
            if d <= 22.0 {
                inlier_dists.push(d);
                ch_devs.push(d / 255.0);
            }
        };
        for x in inset..=right_x {
            check_pt(x, top_y);
            check_pt(x, bot_y);
        }
        for y in (inset + 1)..bot_y {
            check_pt(left_x, y);
            check_pt(right_x, y);
        }
        let inlier_ratio = inlier_dists.len() as f32 / all_dists.len().max(1) as f32;
        let endpoint_ratio = endpoint_hits as f32 / all_dists.len().max(1) as f32;
        all_dists.sort_unstable_by(|a, b| a.total_cmp(b));
        inlier_dists.sort_unstable_by(|a, b| a.total_cmp(b));
        ch_devs.sort_unstable_by(|a, b| a.total_cmp(b));
        (field, all_dists, inlier_dists, ch_devs, inlier_ratio, endpoint_ratio)
    };

    let locked_candidate = if corr_x >= 0.72 && corr_y >= 0.72 {
        let res_f = eval_mode(true, false);
        let res_t = eval_mode(true, true);
        let best_locked = if res_f.4 >= res_t.4 { res_f } else { res_t };
        let med_locked = percentile_sorted_f32(&best_locked.1, 0.50);
        if best_locked.4 >= 0.84 && med_locked <= 10.0 && best_locked.2.len() >= 48 {
            Some(best_locked)
        } else {
            None
        }
    } else {
        None
    };

    let (field, all_dists, inlier_dists, ch_devs, inlier_ratio, endpoint_ratio) =
        if let Some(locked) = locked_candidate {
            locked
        } else {
            eval_mode(false, false)
        };

    let med_all = percentile_sorted_f32(&all_dists, 0.50);
    if inlier_ratio < 0.72 || endpoint_ratio < 0.60 || med_all > 10.0 || inlier_dists.len() < 48 {
        return None;
    }

    let residual_p90 = percentile_sorted_f32(&inlier_dists, 0.90);
    // Sharp B1<->B2 checkerboard corners exhibit ~20% bicubic/JPEG Gibbs ringing overshoot
    // (e.g. [234..236] next to B2=[225]), which 1D border lines rarely intersect directly.
    let corner_ringing_floor = (sep_rgb * 0.21).clamp(8.0, 18.0);
    let residual_p99 = percentile_sorted_f32(&inlier_dists, 0.99).max(corner_ringing_floor);
    let ch_noise_p99 = percentile_sorted_f32(&ch_devs, 0.99);
    let border_chroma_p99 = ch1.max(ch2);

    Some(SmoothStudioBgFit {
        field,
        residual_p90,
        residual_p99,
        ch_noise_p99,
        border_chroma_p99,
        max_bg_span: sep_rgb,
    })
}

/// Attempts to fit a smooth spatially varying studio backdrop `B(x, y)` (softbox gradient,
/// vignette, or cyclorama floor/wall seam) when `border_profile` rejected flat uniformity
/// (or detected notable side vignette `max_side_med_diff > 10.0`).
///
/// Returns `None` immediately for already-flat backdrops (`0` overhead on standard POD) and
/// rejects outdoor/busy multi-region photos (e.g. blue sky + green grass).
pub fn fit_smooth_studio_bg_field(
    rgba: &[u8],
    coarse_u8: &[u8],
    width: usize,
    height: usize,
    profile: BorderBgProfile,
) -> Option<SmoothStudioBgFit> {
    // Fast skip: already clean flat uniform backdrop with negligible vignette -> keep Constant fast path
    if profile.is_uniform_bg
        && profile.sides_matching_bg >= 3
        && profile.max_side_med_diff <= 6.0
        && profile.p90_inlier <= 5.0
        && profile.p99_inlier <= 10.0
    {
        return None;
    }

    let n = width.checked_mul(height)?;
    let expected_rgba = n.checked_mul(4)?;
    if width < 24 || height < 24 || rgba.len() != expected_rgba || coarse_u8.len() != n {
        return None;
    }

    let pixels: &[[u8; 4]] = bytemuck::cast_slice(rgba);
    let inset = if width >= 32 && height >= 32 { 2usize } else { 0usize };
    let usable_w = width - inset * 2;
    let usable_h = height - inset * 2;
    if usable_w < 16 || usable_h < 16 {
        return None;
    }

    // Collect up to ~2,600 strided exterior samples (coarse_u8 < 5) + perimeter samples (coarse_u8 < 20)
    let grid = 52usize;
    let inv_w = 2.0 / (width - 1) as f64;
    let inv_h = 2.0 / (height - 1) as f64;
    let step_dx = (width / 128).max(1);
    let step_dy = (height / 128).max(1);

    let mut samples: Vec<(f64, f64, [f64; 3])> = Vec::with_capacity(grid * grid + 256);
    let mut local_grads: Vec<f32> = Vec::with_capacity(grid * grid);
    let mut ext_chromas: Vec<f32> = Vec::with_capacity(grid * grid);
    let mut rs: Vec<f32> = Vec::with_capacity(grid * grid + 256);
    let mut gs: Vec<f32> = Vec::with_capacity(grid * grid + 256);
    let mut bs: Vec<f32> = Vec::with_capacity(grid * grid + 256);
    let mut sum_rgb = [0.0f64; 3];

    let mut push_sample = |x: usize, y: usize, p: [u8; 4]| {
        let xn = x as f64 * inv_w - 1.0;
        let yn = y as f64 * inv_h - 1.0;
        let rf = f64::from(p[0]);
        let gf = f64::from(p[1]);
        let bf = f64::from(p[2]);
        samples.push((xn, yn, [rf, gf, bf]));
        sum_rgb[0] += rf;
        sum_rgb[1] += gf;
        sum_rgb[2] += bf;
        rs.push(f32::from(p[0]));
        gs.push(f32::from(p[1]));
        bs.push(f32::from(p[2]));
        ext_chromas.push(f32::from(rgb_chroma_u8(p[0], p[1], p[2])));

        let x1 = (x + step_dx).min(width - 1);
        let y1 = (y + step_dy).min(height - 1);
        let px1 = pixels[y * width + x1];
        let py1 = pixels[y1 * width + x];
        let gx = p[0]
            .abs_diff(px1[0])
            .max(p[1].abs_diff(px1[1]))
            .max(p[2].abs_diff(px1[2]));
        let gy = p[0]
            .abs_diff(py1[0])
            .max(p[1].abs_diff(py1[1]))
            .max(p[2].abs_diff(py1[2]));
        local_grads.push(f32::from(gx.max(gy)));
    };

    let denom = (grid - 1) as u64;
    for gy in 0..grid {
        let y = inset + ((gy as u64 * (usable_h - 1) as u64) / denom) as usize;
        let row = y * width;
        let on_border_y = gy == 0 || gy + 1 == grid;
        for gx in 0..grid {
            let x = inset + ((gx as u64 * (usable_w - 1) as u64) / denom) as usize;
            let ai = coarse_u8[row + x];
            let on_border = on_border_y || gx == 0 || gx + 1 == grid;
            if ai < 5 || (on_border && ai < 20) {
                push_sample(x, y, pixels[row + x]);
            }
        }
    }

    if samples.len() < 48 {
        return None;
    }

    // Smoothness gate: reject busy outdoor textures (grass, foliage, city walls)
    local_grads.sort_unstable_by(|a, b| a.total_cmp(b));
    let grad_p80 = percentile_sorted_f32(&local_grads, 0.80);
    if grad_p80 > 10.5 {
        return None;
    }

    // Robust P05..P95 exterior span (consistent with rg_iqr90/bg_iqr90; immune to up to 5%
    // AI-missed exterior logos/stars/rims while capturing studio vignettes and rejecting >130).
    rs.sort_unstable_by(|a, b| a.total_cmp(b));
    gs.sort_unstable_by(|a, b| a.total_cmp(b));
    bs.sort_unstable_by(|a, b| a.total_cmp(b));
    let span_r = percentile_sorted_f32(&rs, 0.95) - percentile_sorted_f32(&rs, 0.05);
    let span_g = percentile_sorted_f32(&gs, 0.95) - percentile_sorted_f32(&gs, 0.05);
    let span_b = percentile_sorted_f32(&bs, 0.95) - percentile_sorted_f32(&bs, 0.05);
    let max_bg_span = span_r.max(span_g).max(span_b);
    // Pure constant (no meaningful gradient to model) or extreme multi-scene contrast (> 130)
    if !(8.0..=130.0).contains(&max_bg_span) {
        return None;
    }
    // Check opponent-channel `(R-G)` and `(B-G)` ranges on exterior samples to block sky+grass!
    let mut rg_diffs: Vec<f32> = Vec::with_capacity(samples.len());
    let mut bg_diffs: Vec<f32> = Vec::with_capacity(samples.len());
    for &(_, _, rgb) in &samples {
        rg_diffs.push((rgb[0] - rgb[1]) as f32);
        bg_diffs.push((rgb[2] - rgb[1]) as f32);
    }
    rg_diffs.sort_unstable_by(|a, b| a.total_cmp(b));
    bg_diffs.sort_unstable_by(|a, b| a.total_cmp(b));
    let rg_iqr90 =
        percentile_sorted_f32(&rg_diffs, 0.95) - percentile_sorted_f32(&rg_diffs, 0.05);
    let bg_iqr90 =
        percentile_sorted_f32(&bg_diffs, 0.95) - percentile_sorted_f32(&bg_diffs, 0.05);
    if rg_iqr90 > 38.0 || bg_iqr90 > 38.0 {
        return None;
    }

    // Stage A: Ridge-regularized 3-step Huber IRLS 2D Quadratic Polynomial fit (f64)
    let ridge = [0.0f64, 1e-3, 1e-3, 1e-2, 1e-2, 1e-2];
    let mut weights = vec![1.0f64; samples.len()];
    let mut coeffs = [[0.0f64; 6]; 3];

    for _iter in 0..3 {
        let mut ata = [[0.0f64; 6]; 6];
        let mut aty = [[0.0f64; 6]; 3];
        for (idx, &(xn, yn, rgb)) in samples.iter().enumerate() {
            let w = weights[idx];
            let phi = [1.0, xn, yn, xn * xn, xn * yn, yn * yn];
            for r in 0..6 {
                let wp = w * phi[r];
                for c in r..6 {
                    ata[r][c] += wp * phi[c];
                }
                aty[0][r] += wp * rgb[0];
                aty[1][r] += wp * rgb[1];
                aty[2][r] += wp * rgb[2];
            }
        }
        for r in 0..6 {
            ata[r][r] += ridge[r];
            let (upper, rest) = ata.split_at_mut(r);
            for (c, upper_row) in upper.iter().enumerate() {
                rest[0][c] = upper_row[r];
            }
        }
        for ch in 0..3 {
            coeffs[ch] = solve_spd_6x6(&ata, &aty[ch])?;
        }

        // Update Huber weights with asymmetric shadow rejection (`luma_res < -12` -> weight 0.02)
        for (idx, &(xn, yn, rgb)) in samples.iter().enumerate() {
            let pr = eval_poly_channel(&coeffs[0], xn, yn);
            let pg = eval_poly_channel(&coeffs[1], xn, yn);
            let pb = eval_poly_channel(&coeffs[2], xn, yn);
            let dr = rgb[0] - pr;
            let dg = rgb[1] - pg;
            let db = rgb[2] - pb;
            let luma_res = 0.299 * dr + 0.587 * dg + 0.114 * db;
            let err = (dr * dr + dg * dg + db * db).sqrt();
            weights[idx] = if luma_res < POLY_SHADOW_RESIDUAL {
                0.02
            } else if err <= POLY_HUBER_DELTA {
                1.0
            } else {
                POLY_HUBER_DELTA / err
            };
        }
    }

    // Evaluate polynomial residuals on non-shadow exterior samples
    let mut res_dists: Vec<f32> = Vec::with_capacity(samples.len());
    let mut const_dists: Vec<f32> = Vec::with_capacity(samples.len());
    let mut ch_devs: Vec<f32> = Vec::with_capacity(samples.len());
    let mut non_shadow_cnt = 0usize;
    let ref_bg = [
        f64::from(profile.bg_rgb[0]),
        f64::from(profile.bg_rgb[1]),
        f64::from(profile.bg_rgb[2]),
    ];
    for &(xn, yn, rgb) in &samples {
        let pr = eval_poly_channel(&coeffs[0], xn, yn).clamp(0.0, 255.0);
        let pg = eval_poly_channel(&coeffs[1], xn, yn).clamp(0.0, 255.0);
        let pb = eval_poly_channel(&coeffs[2], xn, yn).clamp(0.0, 255.0);
        let dr = rgb[0] - pr;
        let dg = rgb[1] - pg;
        let db = rgb[2] - pb;
        let luma_res = 0.299 * dr + 0.587 * dg + 0.114 * db;
        if luma_res >= POLY_SHADOW_RESIDUAL {
            non_shadow_cnt += 1;
            let d = (dr * dr + dg * dg + db * db).sqrt() as f32;
            res_dists.push(d);
            let cdr = rgb[0] - ref_bg[0];
            let cdg = rgb[1] - ref_bg[1];
            let cdb = rgb[2] - ref_bg[2];
            const_dists.push((cdr * cdr + cdg * cdg + cdb * cdb).sqrt() as f32);
            ch_devs.push((dr.abs().max(dg.abs()).max(db.abs()) / 255.0) as f32);
        }
    }
    if non_shadow_cnt * 10 < samples.len() * 6 || res_dists.len() < 32 {
        return None;
    }

    res_dists.sort_unstable_by(|a, b| a.total_cmp(b));
    const_dists.sort_unstable_by(|a, b| a.total_cmp(b));
    ch_devs.sort_unstable_by(|a, b| a.total_cmp(b));
    ext_chromas.sort_unstable_by(|a, b| a.total_cmp(b));

    let poly_p90 = percentile_sorted_f32(&res_dists, 0.90);
    let poly_p99 = percentile_sorted_f32(&res_dists, 0.99);
    let const_p90 = percentile_sorted_f32(&const_dists, 0.90);
    let ch_noise_p99 = percentile_sorted_f32(&ch_devs, 0.99);
    let border_chroma_p99 = percentile_sorted_f32(&ext_chromas, 0.99);

    let inv_cnt = 1.0 / samples.len() as f64;
    let mean_rgb = [
        (sum_rgb[0] * inv_cnt) as f32,
        (sum_rgb[1] * inv_cnt) as f32,
        (sum_rgb[2] * inv_cnt) as f32,
    ];

    // When `border_profile.is_uniform_bg` already passed (e.g. flat POD with paper grain vs
    // radially symmetric studio vignette where all 4 edges look identical), only upgrade to
    // `StudioBgField` if the spatial field genuinely halves exterior error over a constant color.
    let field_beats_constant = |field_p90: f32| -> bool {
        !profile.is_uniform_bg
            || (max_bg_span >= 18.0 && const_p90 >= 10.0 && field_p90 <= const_p90 * 0.50)
    };

    if poly_p90 <= POLY_ACCEPT_P90 && field_beats_constant(poly_p90) {
        return Some(SmoothStudioBgFit {
            field: StudioBgField::QuadraticPoly {
                coeffs,
                inv_w,
                inv_h,
                mean_rgb,
            },
            residual_p90: poly_p90,
            residual_p99: poly_p99,
            ch_noise_p99,
            border_chroma_p99,
            max_bg_span,
        });
    }

    // Stage B: Coarse-Grid Laplace Harmonic (<= 128x128) for studio cyclorama floor/wall seams
    if poly_p90 <= 22.0 && grad_p80 <= 8.0 {
        let long_edge = width.max(height);
        let gw = ((width as u64 * HARMONIC_GRID_MAX as u64) / long_edge as u64)
            .clamp(16, HARMONIC_GRID_MAX as u64) as usize;
        let gh = ((height as u64 * HARMONIC_GRID_MAX as u64) / long_edge as u64)
            .clamp(16, HARMONIC_GRID_MAX as u64) as usize;
        let gn = gw * gh;

        let mut grid_rgb = vec![[0.0f32; 3]; gn];
        let mut is_dirichlet = vec![false; gn];

        for gy in 0..gh {
            let fy = ((gy as u64 * (height - 1) as u64) / (gh - 1).max(1) as u64) as usize;
            let yn = fy as f64 * inv_h - 1.0;
            let frow = fy * width;
            let grow = gy * gw;
            for gx in 0..gw {
                let fx = ((gx as u64 * (width - 1) as u64) / (gw - 1).max(1) as u64) as usize;
                let xn = fx as f64 * inv_w - 1.0;
                let pr = eval_poly_channel(&coeffs[0], xn, yn).clamp(0.0, 255.0) as f32;
                let pg = eval_poly_channel(&coeffs[1], xn, yn).clamp(0.0, 255.0) as f32;
                let pb = eval_poly_channel(&coeffs[2], xn, yn).clamp(0.0, 255.0) as f32;

                let idx = frow + fx;
                let p = pixels[idx];
                let gi = grow + gx;
                if coarse_u8[idx] < 5 {
                    let dr = f32::from(p[0]) - pr;
                    let dg = f32::from(p[1]) - pg;
                    let db = f32::from(p[2]) - pb;
                    let luma_res = 0.299 * dr + 0.587 * dg + 0.114 * db;
                    // Reject dark floor shadows from anchoring harmonic Dirichlet boundary
                    if luma_res >= -14.0 && (dr * dr + dg * dg + db * db) <= 32.0 * 32.0 {
                        grid_rgb[gi] = [f32::from(p[0]), f32::from(p[1]), f32::from(p[2])];
                        is_dirichlet[gi] = true;
                        continue;
                    }
                }
                grid_rgb[gi] = [pr, pg, pb];
            }
        }

        // Red-Black SOR sweeps solving discrete Laplace Delta B = 0 on interior cells
        for _iter in 0..HARMONIC_SOR_ITERS {
            for parity in 0..2usize {
                for gy in 0..gh {
                    let row = gy * gw;
                    let start_x = (gy + parity) & 1;
                    let mut gx = start_x;
                    while gx < gw {
                        let gi = row + gx;
                        if !is_dirichlet[gi] {
                            let mut sum = [0.0f32; 3];
                            let mut cnt = 0.0f32;
                            if gy > 0 {
                                let nb = grid_rgb[gi - gw];
                                sum[0] += nb[0];
                                sum[1] += nb[1];
                                sum[2] += nb[2];
                                cnt += 1.0;
                            }
                            if gy + 1 < gh {
                                let nb = grid_rgb[gi + gw];
                                sum[0] += nb[0];
                                sum[1] += nb[1];
                                sum[2] += nb[2];
                                cnt += 1.0;
                            }
                            if gx > 0 {
                                let nb = grid_rgb[gi - 1];
                                sum[0] += nb[0];
                                sum[1] += nb[1];
                                sum[2] += nb[2];
                                cnt += 1.0;
                            }
                            if gx + 1 < gw {
                                let nb = grid_rgb[gi + 1];
                                sum[0] += nb[0];
                                sum[1] += nb[1];
                                sum[2] += nb[2];
                                cnt += 1.0;
                            }
                            if cnt > 0.0 {
                                let inv_c = 1.0 / cnt;
                                let cur = grid_rgb[gi];
                                grid_rgb[gi] = [
                                    (cur[0] + HARMONIC_SOR_OMEGA * (sum[0] * inv_c - cur[0]))
                                        .clamp(0.0, 255.0),
                                    (cur[1] + HARMONIC_SOR_OMEGA * (sum[1] * inv_c - cur[1]))
                                        .clamp(0.0, 255.0),
                                    (cur[2] + HARMONIC_SOR_OMEGA * (sum[2] * inv_c - cur[2]))
                                        .clamp(0.0, 255.0),
                                ];
                            }
                        }
                        gx += 2;
                    }
                }
            }
        }

        let field = StudioBgField::HarmonicGrid {
            gw,
            gh,
            width,
            height,
            rgb: grid_rgb,
            mean_rgb,
        };

        // Re-check exterior residual against the harmonic field
        let mut h_dists: Vec<f32> = Vec::with_capacity(samples.len());
        let mut h_ch_devs: Vec<f32> = Vec::with_capacity(samples.len());
        for &(xn, yn, rgb) in &samples {
            let x = (((xn + 1.0) * 0.5) * (width - 1) as f64)
                .round()
                .clamp(0.0, (width - 1) as f64) as usize;
            let y = (((yn + 1.0) * 0.5) * (height - 1) as f64)
                .round()
                .clamp(0.0, (height - 1) as f64) as usize;
            let est = field.eval(x, y);
            let dr = rgb[0] as f32 - est[0];
            let dg = rgb[1] as f32 - est[1];
            let db = rgb[2] as f32 - est[2];
            let luma_res = 0.299 * dr + 0.587 * dg + 0.114 * db;
            if luma_res >= -12.0 {
                h_dists.push((dr * dr + dg * dg + db * db).sqrt());
                h_ch_devs.push(dr.abs().max(dg.abs()).max(db.abs()) / 255.0);
            }
        }
        if h_dists.len() >= 32 {
            h_dists.sort_unstable_by(|a, b| a.total_cmp(b));
            h_ch_devs.sort_unstable_by(|a, b| a.total_cmp(b));
            let h_p90 = percentile_sorted_f32(&h_dists, 0.90);
            let h_p99 = percentile_sorted_f32(&h_dists, 0.99);
            let h_ch_p99 = percentile_sorted_f32(&h_ch_devs, 0.99);
            if h_p90 <= HARMONIC_ACCEPT_P90 && field_beats_constant(h_p90) {
                return Some(SmoothStudioBgFit {
                    field,
                    residual_p90: h_p90,
                    residual_p99: h_p99,
                    ch_noise_p99: h_ch_p99,
                    border_chroma_p99,
                    max_bg_span,
                });
            }
        }
    }

    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::solid_bg::border_profile::analyze_border_background;

    #[test]
    fn quadratic_irls_fits_vignette_studio_backdrop_while_ignoring_floor_shadow_and_rejecting_outdoor()
    {
        let w = 128usize;
        let h = 128usize;

        // 1. Studio vignette backdrop [248 center -> 212 corners] with dark floor shadow & subject
        let mut rgba = vec![0u8; w * h * 4];
        let mut coarse = vec![0u8; w * h];
        for y in 0..h {
            let yn = 2.0 * y as f64 / (h - 1) as f64 - 1.0;
            for x in 0..w {
                let xn = 2.0 * x as f64 / (w - 1) as f64 - 1.0;
                let b_val = (248.0 - 18.0 * (xn * xn + yn * yn) - 10.0 * yn + 6.0 * xn)
                    .clamp(0.0, 255.0);
                let i = (y * w + x) * 4;
                if xn * xn + yn * yn < 0.16 {
                    // Central subject
                    rgba[i..i + 4].copy_from_slice(&[20, 90, 180, 255]);
                    coarse[y * w + x] = 255;
                } else {
                    let sh = ((xn / 0.4).powi(2) + ((yn - 0.55) / 0.15).powi(2)) < 1.0;
                    let v = if sh { (b_val - 48.0).max(0.0) } else { b_val }.round() as u8;
                    rgba[i..i + 4].copy_from_slice(&[v, v, v, 255]);
                }
            }
        }
        let profile = analyze_border_background(&rgba, w, h);
        let fit = fit_smooth_studio_bg_field(&rgba, &coarse, w, h, profile)
            .expect("smooth vignette studio backdrop must fit QuadraticPoly");
        assert!(matches!(fit.field, StudioBgField::QuadraticPoly { .. }));
        assert!(
            fit.residual_p90 < 2.0,
            "vignette residual p90 must be < 2.0, got {}",
            fit.residual_p90
        );
        // Verify accuracy behind the subject center (0, 0) where true BG is 248
        let est_center = fit.field.eval(w / 2, h / 2);
        assert!(
            (est_center[0] - 248.0).abs() < 2.0,
            "center BG extrapolation must stay near 248 despite floor shadow, got {:?}",
            est_center
        );

        // 2. Outdoor sky+grass photo (Archetype 8) MUST be rejected (`None`)
        let mut outdoor = vec![0u8; w * h * 4];
        let mut mask_out = vec![0u8; w * h];
        for y in 0..h {
            for x in 0..w {
                let i = (y * w + x) * 4;
                if y < 90 {
                    outdoor[i..i + 4].copy_from_slice(&[110 + (y / 3) as u8, 175, 235 - (y / 5) as u8, 255]);
                } else {
                    outdoor[i..i + 4].copy_from_slice(&[75, 135 + ((x * 7 + y * 3) % 20) as u8, 60, 255]);
                }
                if (44..84).contains(&x) && (36..104).contains(&y) {
                    outdoor[i..i + 4].copy_from_slice(&[180, 95, 70, 255]);
                    mask_out[y * w + x] = 255;
                }
            }
        }
        let out_profile = analyze_border_background(&outdoor, w, h);
        assert!(
            fit_smooth_studio_bg_field(&outdoor, &mask_out, w, h, out_profile).is_none(),
            "outdoor sky+grass photo must NEVER fit smooth studio backdrop"
        );
    }

    #[test]
    fn harmonic_grid_captures_cyclorama_floor_wall_seam() {
        let w = 128usize;
        let h = 128usize;
        let mut rgba = vec![0u8; w * h * 4];
        let mut coarse = vec![0u8; w * h];
        for y in 0..h {
            // Smooth studio cyclorama: bright white wall [248] on top 60%, soft curved ramp to floor [192]
            let t = ((y as f32 - 72.0) / 14.0).clamp(0.0, 1.0);
            let smooth_t = t * t * (3.0 - 2.0 * t);
            let v = (248.0 - 56.0 * smooth_t).round() as u8;
            for x in 0..w {
                let i = (y * w + x) * 4;
                if (44..84).contains(&x) && (32..96).contains(&y) {
                    rgba[i..i + 4].copy_from_slice(&[200, 60, 40, 255]);
                    coarse[y * w + x] = 255;
                } else {
                    rgba[i..i + 4].copy_from_slice(&[v, v, v, 255]);
                }
            }
        }
        let profile = analyze_border_background(&rgba, w, h);
        let fit = fit_smooth_studio_bg_field(&rgba, &coarse, w, h, profile)
            .expect("smooth studio cyclorama must fit QuadraticPoly or HarmonicGrid");
        let top_est = fit.field.eval(w / 2, 16);
        let bot_est = fit.field.eval(w / 2, h - 16);
        assert!(
            (top_est[0] - 248.0).abs() < 6.0 && (bot_est[0] - 192.0).abs() < 6.0,
            "cyclorama field must track wall [248] and floor [192], got top={top_est:?}, bot={bot_est:?}"
        );
    }
}
