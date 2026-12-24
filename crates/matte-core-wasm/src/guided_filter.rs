use crate::trimap_band::{TRIMAP_BG, TRIMAP_FG};

/// Configuration for Trimap-Constrained O(N) Color Fast Guided Filter.
#[derive(Debug, Clone, Copy)]
pub struct GuidedFilterConfig {
    pub radius: u32,
    pub eps: f32,
    pub subsample: u32,
}

impl Default for GuidedFilterConfig {
    fn default() -> Self {
        Self {
            radius: 8,
            eps: 2.5e-4,
            subsample: 2,
        }
    }
}

impl GuidedFilterConfig {
    pub fn for_dimensions(width: usize, height: usize, trimap_radius: u32) -> Self {
        let pixels = width.saturating_mul(height);
        // He & Sun (2015) Fast Guided Filter: compute linear RGB model at ~1MP (s=4 for >8MP, s=2 for >2MP),
        // then apply full-resolution RGB guide exclusively inside the transition band.
        let subsample = if pixels > 8_000_000 {
            4
        } else if pixels > 2_000_000 {
            2
        } else {
            1
        };
        let radius = (trimap_radius / 2).clamp(4, 16);
        Self {
            radius,
            eps: 2.5e-4,
            subsample,
        }
    }
}

/// Fast `O(N)` separable sliding-window box mean on a single-channel `f32` plane using `f64`
/// running accumulators to eliminate cancellation drift across high-resolution scanlines.
/// Reuses caller-provided `scratch` and `col_acc` buffers to avoid extra allocations.
pub fn box_mean_f32(
    src: &[f32],
    dst: &mut [f32],
    scratch: &mut [f32],
    col_acc: &mut [f64],
    width: usize,
    height: usize,
    radius: usize,
) {
    let Some(n) = width.checked_mul(height) else {
        return;
    };
    if n == 0 || src.len() < n || dst.len() < n || scratch.len() < n || col_acc.len() < width {
        return;
    }
    if radius == 0 {
        dst[..n].copy_from_slice(&src[..n]);
        return;
    }

    let r = radius;
    let inv_w = 1.0f64 / (2 * r + 1) as f64;

    // 1. Horizontal pass (f64 running sum)
    for y in 0..height {
        let row = &src[y * width..(y + 1) * width];
        let out_row = &mut scratch[y * width..(y + 1) * width];

        let mut acc = f64::from(row[0]) * (r + 1) as f64;
        for dx in 1..=r {
            acc += f64::from(row[dx.min(width - 1)]);
        }
        out_row[0] = (acc * inv_w) as f32;

        for (x, dst_cell) in out_row.iter_mut().enumerate().skip(1) {
            let add_x = (x + r).min(width - 1);
            let sub_x = x.saturating_sub(r + 1);
            acc += f64::from(row[add_x]) - f64::from(row[sub_x]);
            *dst_cell = (acc * inv_w) as f32;
        }
    }

    // 2. Vertical pass (f64 running column accumulators)
    let first_row = &scratch[..width];
    let init_mult = (r + 1) as f64;
    for x in 0..width {
        col_acc[x] = f64::from(first_row[x]) * init_mult;
    }
    for dy in 1..=r {
        let row_idx = dy.min(height - 1) * width;
        let row = &scratch[row_idx..row_idx + width];
        for x in 0..width {
            col_acc[x] += f64::from(row[x]);
        }
    }
    let dst0 = &mut dst[..width];
    for x in 0..width {
        dst0[x] = (col_acc[x] * inv_w) as f32;
    }

    for y in 1..height {
        let add_y = (y + r).min(height - 1) * width;
        let sub_y = y.saturating_sub(r + 1) * width;
        let add_row = &scratch[add_y..add_y + width];
        let sub_row = &scratch[sub_y..sub_y + width];
        let dst_row = &mut dst[y * width..(y + 1) * width];
        for x in 0..width {
            let v = col_acc[x] + f64::from(add_row[x]) - f64::from(sub_row[x]);
            col_acc[x] = v;
            dst_row[x] = (v * inv_w) as f32;
        }
    }
}

/// Range sensitivity for 2-pass Recursive Filter Domain Transform (Gastal & Oliveira, SIGGRAPH 2011)
/// on `(a_r, a_g, a_b, b_coef)` coefficient planes (`[0, 1]` per-channel L1 scale).
const RF_DOMAIN_SIGMA_R: f32 = 0.25;
/// Small variance stabilizer for WGIF edge-aware weighting (`Li et al., IEEE TIP 2015`).
const WGIF_NU: f64 = 1e-4;
/// Upper bound on Clamped WGIF weight `Gamma_k` (`[1.0, 4.0]`), ensuring low-contrast edges never
/// over-regularize (`Gamma_k >= 1.0`) while strong high-contrast edges sharpen up to 4x tighter.
const WGIF_GAMMA_MAX: f64 = 4.0;

/// Quantized L1 RGB edge distance (`0..=255`, representing `(|dr|+|dg|+|db|) / 3` on `[0, 1]` planes).
#[inline(always)]
fn quantized_rgb_l1_u8(r0: f32, g0: f32, b0: f32, r1: f32, g1: f32, b1: f32) -> u8 {
    let mean_diff = ((r0 - r1).abs() + (g0 - g1).abs() + (b0 - b1).abs()) * (255.0 / 3.0);
    (mean_diff + 0.5).clamp(0.0, 255.0) as u8
}

/// Applies 2 iterations of separable 1D Recursive Filter Domain Transform (Gastal & Oliveira, 2011)
/// **in-place** simultaneously across `(ar, ag, ab, b_coef)` using precomputed `256`-entry L1-cached
/// exponential weight LUTs (zero `exp()` calls inside pixel loops, strict convex combination =>
/// unconditionally zero overshoot/ringing).
#[allow(clippy::too_many_arguments)]
fn domain_transform_rf_4ch_in_place(
    ar: &mut [f32],
    ag: &mut [f32],
    ab: &mut [f32],
    bc: &mut [f32],
    dh_u8: &[u8],
    dv_u8: &[u8],
    width: usize,
    height: usize,
    sigma_s: f32,
) {
    let n = width * height;
    if n <= 1 || sigma_s <= 0.25 {
        return;
    }

    // Exact N=2 Gastal-Oliveira schedule:
    //   sigma_H0 = sigma_s * 2 / sqrt(5), sigma_H1 = sigma_H0 / 2
    //   => sum(sigma_Ht^2) = sigma_s^2, and v1(d) = v0(d)^2!
    let sigma_h0 = f64::from(sigma_s) * (2.0 / 5.0f64.sqrt());
    let k0 = -(2.0f64.sqrt()) / sigma_h0;
    let range_scale = f64::from(sigma_s) / f64::from(RF_DOMAIN_SIGMA_R);

    let mut lut0 = [0.0f32; 256];
    let mut lut1 = [0.0f32; 256];
    for q in 0..256usize {
        // q represents mean per-channel diff in [0, 255]; total 3-channel L1 in [0, 3] is 3*q/255
        let l1_3ch = (q as f64) * (3.0 / 255.0);
        let d = 1.0 + range_scale * l1_3ch;
        let v0 = (k0 * d).exp().clamp(0.0, 0.9999);
        lut0[q] = v0 as f32;
        lut1[q] = (v0 * v0) as f32;
    }

    for lut in [&lut0, &lut1] {
        // 1. Horizontal forward & backward pass
        if width > 1 {
            for y in 0..height {
                let row = y * width;
                for x in 1..width {
                    let i = row + x;
                    let v = lut[usize::from(dh_u8[i])];
                    let p = i - 1;
                    ar[i] += v * (ar[p] - ar[i]);
                    ag[i] += v * (ag[p] - ag[i]);
                    ab[i] += v * (ab[p] - ab[i]);
                    bc[i] += v * (bc[p] - bc[i]);
                }
                for x in (0..(width - 1)).rev() {
                    let i = row + x;
                    let nxt = i + 1;
                    let v = lut[usize::from(dh_u8[nxt])];
                    ar[i] += v * (ar[nxt] - ar[i]);
                    ag[i] += v * (ag[nxt] - ag[i]);
                    ab[i] += v * (ab[nxt] - ab[i]);
                    bc[i] += v * (bc[nxt] - bc[i]);
                }
            }
        }

        // 2. Vertical forward & backward pass
        if height > 1 {
            for y in 1..height {
                let row = y * width;
                let prev_row = row - width;
                for x in 0..width {
                    let i = row + x;
                    let p = prev_row + x;
                    let v = lut[usize::from(dv_u8[i])];
                    ar[i] += v * (ar[p] - ar[i]);
                    ag[i] += v * (ag[p] - ag[i]);
                    ab[i] += v * (ab[p] - ab[i]);
                    bc[i] += v * (bc[p] - bc[i]);
                }
            }
            for y in (0..(height - 1)).rev() {
                let row = y * width;
                let next_row = row + width;
                for x in 0..width {
                    let i = row + x;
                    let nxt = next_row + x;
                    let v = lut[usize::from(dv_u8[nxt])];
                    ar[i] += v * (ar[nxt] - ar[i]);
                    ag[i] += v * (ag[nxt] - ag[i]);
                    ab[i] += v * (ab[nxt] - ab[i]);
                    bc[i] += v * (bc[nxt] - bc[i]);
                }
            }
        }
    }
}

/// Applies Trimap-Constrained O(N) Color Clamped-WGIF + Recursive-Filter Domain Transform:
/// - Computes linear RGB coefficients `(a_r, a_g, a_b, b)` at subsampled resolution using
///   exact `O(N)` separable box filters, Clamped WGIF edge-aware regularization (`Gamma_k in [1, 4]`
///   so strong edges tighten up to 4x while low-contrast hair never collapses), and closed-form 3x3
///   symmetric covariance inversion in `f64`.
/// - Smooths `(a_r, a_g, a_b, b)` in-place via 2-pass RF Domain Transform so linear models stop
///   cleanly at high-contrast boundaries with zero overshoot halos.
/// - Applies coefficients at full resolution **exclusively inside the Unknown Transition Band**.
/// - Hard-locks definite FG core to `alpha = 255` and definite BG to `alpha = 0` so white shirts
///   or bright products never drop into false semi-transparency.
pub fn trimap_guided_filter(
    rgba: &[u8],
    coarse_alpha: &[u8],
    trimap: &[u8],
    width: usize,
    height: usize,
    cfg: GuidedFilterConfig,
) -> Vec<u8> {
    let Some(n) = width.checked_mul(height) else {
        return coarse_alpha.to_vec();
    };
    let Some(expected_rgba) = n.checked_mul(4) else {
        return coarse_alpha.to_vec();
    };
    if n == 0 || rgba.len() != expected_rgba || coarse_alpha.len() != n || trimap.len() != n {
        return coarse_alpha.to_vec();
    }

    let s = (cfg.subsample as usize).max(1);
    let sw = width.div_ceil(s).max(1);
    let sh = height.div_ceil(s).max(1);
    let sn = sw * sh;
    let r_sub = ((cfg.radius as usize) / s).max(2);

    // 1. Subsample RGB guide & coarse alpha into contiguous planar f32 arrays using full s*s area averaging
    let mut ir = vec![0.0f32; sn];
    let mut ig = vec![0.0f32; sn];
    let mut ib = vec![0.0f32; sn];
    let mut p = vec![0.0f32; sn];

    let inv255 = 1.0f32 / 255.0;
    let pixels: &[[u8; 4]] = bytemuck::cast_slice(rgba);

    if s == 1 {
        for i in 0..n {
            let [r, g, b, _] = pixels[i];
            ir[i] = f32::from(r) * inv255;
            ig[i] = f32::from(g) * inv255;
            ib[i] = f32::from(b) * inv255;
            p[i] = f32::from(coarse_alpha[i]) * inv255;
        }
    } else if s == 2 {
        let scale_full = 0.25 * inv255;
        for sy in 0..sh {
            let y0 = sy * 2;
            let y1 = (y0 + 2).min(height);
            let dst_row = sy * sw;
            if y1 - y0 == 2 {
                let row0 = y0 * width;
                let row1 = (y0 + 1) * width;
                for sx in 0..sw {
                    let x0 = sx * 2;
                    let idx = dst_row + sx;
                    if x0 + 2 <= width {
                        let p00 = pixels[row0 + x0];
                        let p10 = pixels[row0 + x0 + 1];
                        let p01 = pixels[row1 + x0];
                        let p11 = pixels[row1 + x0 + 1];
                        ir[idx] = f32::from(
                            u16::from(p00[0])
                                + u16::from(p10[0])
                                + u16::from(p01[0])
                                + u16::from(p11[0]),
                        ) * scale_full;
                        ig[idx] = f32::from(
                            u16::from(p00[1])
                                + u16::from(p10[1])
                                + u16::from(p01[1])
                                + u16::from(p11[1]),
                        ) * scale_full;
                        ib[idx] = f32::from(
                            u16::from(p00[2])
                                + u16::from(p10[2])
                                + u16::from(p01[2])
                                + u16::from(p11[2]),
                        ) * scale_full;
                        p[idx] = f32::from(
                            u16::from(coarse_alpha[row0 + x0])
                                + u16::from(coarse_alpha[row0 + x0 + 1])
                                + u16::from(coarse_alpha[row1 + x0])
                                + u16::from(coarse_alpha[row1 + x0 + 1]),
                        ) * scale_full;
                    } else {
                        let p00 = pixels[row0 + x0];
                        let p01 = pixels[row1 + x0];
                        let scale = 0.5 * inv255;
                        ir[idx] = f32::from(u16::from(p00[0]) + u16::from(p01[0])) * scale;
                        ig[idx] = f32::from(u16::from(p00[1]) + u16::from(p01[1])) * scale;
                        ib[idx] = f32::from(u16::from(p00[2]) + u16::from(p01[2])) * scale;
                        p[idx] = f32::from(
                            u16::from(coarse_alpha[row0 + x0]) + u16::from(coarse_alpha[row1 + x0]),
                        ) * scale;
                    }
                }
            } else {
                let row0 = y0 * width;
                for sx in 0..sw {
                    let x0 = sx * 2;
                    let x1 = (x0 + 2).min(width);
                    let mut sr = 0u32;
                    let mut sg = 0u32;
                    let mut sb = 0u32;
                    let mut sa = 0u32;
                    for x in x0..x1 {
                        let px = pixels[row0 + x];
                        sr += u32::from(px[0]);
                        sg += u32::from(px[1]);
                        sb += u32::from(px[2]);
                        sa += u32::from(coarse_alpha[row0 + x]);
                    }
                    let scale = inv255 / (x1 - x0) as f32;
                    let idx = dst_row + sx;
                    ir[idx] = sr as f32 * scale;
                    ig[idx] = sg as f32 * scale;
                    ib[idx] = sb as f32 * scale;
                    p[idx] = sa as f32 * scale;
                }
            }
        }
    } else {
        // Full s*s area averaging (e.g. full 4x4 = 16px block when s == 4 for >8MP images)
        for sy in 0..sh {
            let y0 = sy * s;
            let y1 = (y0 + s).min(height);
            let dst_row = sy * sw;
            for sx in 0..sw {
                let x0 = sx * s;
                let x1 = (x0 + s).min(width);
                let mut sr = 0u32;
                let mut sg = 0u32;
                let mut sb = 0u32;
                let mut sa = 0u32;
                for y in y0..y1 {
                    let row = y * width;
                    for x in x0..x1 {
                        let px = pixels[row + x];
                        sr += u32::from(px[0]);
                        sg += u32::from(px[1]);
                        sb += u32::from(px[2]);
                        sa += u32::from(coarse_alpha[row + x]);
                    }
                }
                let count = ((y1 - y0) * (x1 - x0)) as f32;
                let scale = inv255 / count;
                let idx = dst_row + sx;
                ir[idx] = sr as f32 * scale;
                ig[idx] = sg as f32 * scale;
                ib[idx] = sb as f32 * scale;
                p[idx] = sa as f32 * scale;
            }
        }
    }

    let mut scratch = vec![0.0f32; sn];
    let mut col_acc = vec![0.0f64; sw];

    let mut mean_r = vec![0.0f32; sn];
    let mut mean_g = vec![0.0f32; sn];
    let mut mean_b = vec![0.0f32; sn];
    let mut mean_p = vec![0.0f32; sn];

    box_mean_f32(&ir, &mut mean_r, &mut scratch, &mut col_acc, sw, sh, r_sub);
    box_mean_f32(&ig, &mut mean_g, &mut scratch, &mut col_acc, sw, sh, r_sub);
    box_mean_f32(&ib, &mut mean_b, &mut scratch, &mut col_acc, sw, sh, r_sub);
    box_mean_f32(&p, &mut mean_p, &mut scratch, &mut col_acc, sw, sh, r_sub);

    // Reusable temp product buffer to minimize peak WASM heap
    let mut prod = vec![0.0f32; sn];

    let mut cov_rp = vec![0.0f32; sn];
    for i in 0..sn {
        prod[i] = ir[i] * p[i];
    }
    box_mean_f32(&prod, &mut cov_rp, &mut scratch, &mut col_acc, sw, sh, r_sub);
    for i in 0..sn {
        cov_rp[i] -= mean_r[i] * mean_p[i];
    }

    let mut cov_gp = vec![0.0f32; sn];
    for i in 0..sn {
        prod[i] = ig[i] * p[i];
    }
    box_mean_f32(&prod, &mut cov_gp, &mut scratch, &mut col_acc, sw, sh, r_sub);
    for i in 0..sn {
        cov_gp[i] -= mean_g[i] * mean_p[i];
    }

    let mut cov_bp = vec![0.0f32; sn];
    for i in 0..sn {
        prod[i] = ib[i] * p[i];
    }
    box_mean_f32(&prod, &mut cov_bp, &mut scratch, &mut col_acc, sw, sh, r_sub);
    for i in 0..sn {
        cov_bp[i] -= mean_b[i] * mean_p[i];
    }
    drop(p);

    // 6 upper-triangle variance/covariance planes of RGB guide (raw variances first for Clamped WGIF)
    let eps = cfg.eps;

    let mut var_rr = vec![0.0f32; sn];
    for i in 0..sn {
        prod[i] = ir[i] * ir[i];
    }
    box_mean_f32(&prod, &mut var_rr, &mut scratch, &mut col_acc, sw, sh, r_sub);
    for i in 0..sn {
        var_rr[i] = (var_rr[i] - mean_r[i] * mean_r[i]).max(0.0);
    }

    let mut var_rg = vec![0.0f32; sn];
    for i in 0..sn {
        prod[i] = ir[i] * ig[i];
    }
    box_mean_f32(&prod, &mut var_rg, &mut scratch, &mut col_acc, sw, sh, r_sub);
    for i in 0..sn {
        var_rg[i] -= mean_r[i] * mean_g[i];
    }

    let mut var_rb = vec![0.0f32; sn];
    for i in 0..sn {
        prod[i] = ir[i] * ib[i];
    }
    box_mean_f32(&prod, &mut var_rb, &mut scratch, &mut col_acc, sw, sh, r_sub);
    for i in 0..sn {
        var_rb[i] -= mean_r[i] * mean_b[i];
    }

    let mut var_gg = vec![0.0f32; sn];
    for i in 0..sn {
        prod[i] = ig[i] * ig[i];
    }
    box_mean_f32(&prod, &mut var_gg, &mut scratch, &mut col_acc, sw, sh, r_sub);
    for i in 0..sn {
        var_gg[i] = (var_gg[i] - mean_g[i] * mean_g[i]).max(0.0);
    }

    let mut var_gb = vec![0.0f32; sn];
    for i in 0..sn {
        prod[i] = ig[i] * ib[i];
    }
    box_mean_f32(&prod, &mut var_gb, &mut scratch, &mut col_acc, sw, sh, r_sub);
    for i in 0..sn {
        var_gb[i] -= mean_g[i] * mean_b[i];
    }

    let mut var_bb = vec![0.0f32; sn];
    for i in 0..sn {
        prod[i] = ib[i] * ib[i];
    }
    box_mean_f32(&prod, &mut var_bb, &mut scratch, &mut col_acc, sw, sh, r_sub);
    for i in 0..sn {
        var_bb[i] = (var_bb[i] - mean_b[i] * mean_b[i]).max(0.0);
    }

    // Precompute compact 1-byte/sub_px edge steps for 2-pass RF Domain Transform before dropping RGB planes
    let mut dh_u8 = vec![0u8; sn];
    let mut dv_u8 = vec![0u8; sn];
    for y in 0..sh {
        let row = y * sw;
        for x in 1..sw {
            let i = row + x;
            dh_u8[i] = quantized_rgb_l1_u8(ir[i], ig[i], ib[i], ir[i - 1], ig[i - 1], ib[i - 1]);
        }
    }
    for y in 1..sh {
        let row = y * sw;
        let prev = row - sw;
        for x in 0..sw {
            let i = row + x;
            let p = prev + x;
            dv_u8[i] = quantized_rgb_l1_u8(ir[i], ig[i], ib[i], ir[p], ig[p], ib[p]);
        }
    }

    drop(ir);
    drop(ig);
    drop(ib);
    drop(prod);
    drop(scratch);
    drop(col_acc);

    // Compute harmonic-mean variance denominator inside the Unknown Transition Band for Clamped WGIF
    let mut band_inv_sum = 0.0f64;
    let mut band_cnt = 0usize;
    let mut all_inv_sum = 0.0f64;
    let half_s = s / 2;
    for sy in 0..sh {
        let fy = (sy * s + half_s).min(height - 1);
        let frow = fy * width;
        let srow = sy * sw;
        for sx in 0..sw {
            let i = srow + sx;
            let sigma_sq =
                (f64::from(var_rr[i]) + f64::from(var_gg[i]) + f64::from(var_bb[i])) * (1.0 / 3.0);
            let inv_v = 1.0 / (sigma_sq + WGIF_NU);
            all_inv_sum += inv_v;
            let fx = (sx * s + half_s).min(width - 1);
            let t = trimap[frow + fx];
            if t != TRIMAP_FG && t != TRIMAP_BG {
                band_inv_sum += inv_v;
                band_cnt += 1;
            }
        }
    }
    let inv_var_mean = if band_cnt >= 4 {
        band_inv_sum / band_cnt as f64
    } else {
        all_inv_sum / sn.max(1) as f64
    };

    // 2. Solve 3x3 symmetric positive-definite system per subsampled pixel with Clamped WGIF -> (ar, ag, ab, b)
    let mut ar = vec![0.0f32; sn];
    let mut ag = vec![0.0f32; sn];
    let mut ab = vec![0.0f32; sn];
    let mut b_coef = vec![0.0f32; sn];
    let base_eps_f64 = f64::from(eps);

    for i in 0..sn {
        let v_rr = f64::from(var_rr[i]);
        let v_gg = f64::from(var_gg[i]);
        let v_bb = f64::from(var_bb[i]);
        let sigma_sq = (v_rr + v_gg + v_bb) * (1.0 / 3.0);
        // Clamped WGIF: Gamma_k in [1.0, 4.0] => eps_k in [eps/4, eps]
        // Guarantees low-contrast hair/neutral edges NEVER over-regularize while strong edges sharpen 4x!
        let gamma_k = ((sigma_sq + WGIF_NU) * inv_var_mean).clamp(1.0, WGIF_GAMMA_MAX);
        let eps_k = base_eps_f64 / gamma_k;
        let det_min = (eps_k * eps_k * eps_k * 0.25).max(1e-18);

        let rr = v_rr + eps_k;
        let rg = f64::from(var_rg[i]);
        let rb = f64::from(var_rb[i]);
        let gg = v_gg + eps_k;
        let gb = f64::from(var_gb[i]);
        let bb = v_bb + eps_k;

        // Cofactors of symmetric 3x3 covariance matrix solved in f64; scale floor with eps_k^3
        // so low-contrast neutral edges (e.g. [245] vs [230] at eps=2e-4) never collapse to a=0.
        let c00 = gg * bb - gb * gb;
        let c01 = gb * rb - rg * bb;
        let c02 = rg * gb - gg * rb;
        let c11 = rr * bb - rb * rb;
        let c12 = rg * rb - rr * gb;
        let c22 = rr * gg - rg * rg;

        let det = rr * c00 + rg * c01 + rb * c02;
        let inv_det = if det > det_min { 1.0 / det } else { 0.0 };

        let crp = f64::from(cov_rp[i]);
        let cgp = f64::from(cov_gp[i]);
        let cbp = f64::from(cov_bp[i]);

        let a_r = ((c00 * crp + c01 * cgp + c02 * cbp) * inv_det) as f32;
        let a_g = ((c01 * crp + c11 * cgp + c12 * cbp) * inv_det) as f32;
        let a_b = ((c02 * crp + c12 * cgp + c22 * cbp) * inv_det) as f32;

        ar[i] = a_r;
        ag[i] = a_g;
        ab[i] = a_b;
        b_coef[i] = mean_p[i] - (a_r * mean_r[i] + a_g * mean_g[i] + a_b * mean_b[i]);
    }

    drop(var_rr);
    drop(var_rg);
    drop(var_rb);
    drop(var_gg);
    drop(var_gb);
    drop(var_bb);
    drop(cov_rp);
    drop(cov_gp);
    drop(cov_bp);
    drop(mean_r);
    drop(mean_g);
    drop(mean_b);
    drop(mean_p);

    // 3. Edge-preserving in-place 2-pass RF Domain Transform on linear coefficients (zero halo bleed!)
    // Match exact spatial variance of box_mean(r_sub): sigma_box = sqrt(r*(r+1)/3)
    let rf_sigma_s = ((r_sub * (r_sub + 1)) as f32 / 3.0).sqrt();
    domain_transform_rf_4ch_in_place(
        &mut ar,
        &mut ag,
        &mut ab,
        &mut b_coef,
        &dh_u8,
        &dv_u8,
        sw,
        sh,
        rf_sigma_s,
    );
    drop(dh_u8);
    drop(dv_u8);
    let mean_ar = ar;
    let mean_ag = ag;
    let mean_ab = ab;
    let mean_b_coef = b_coef;

    // 4. Trimap-Constrained full-resolution apply (hard-lock core FG=255 and BG=0)
    let mut out = vec![0u8; n];
    let scale_x = if width > 1 {
        (sw - 1) as f64 / (width - 1) as f64
    } else {
        0.0
    };
    let scale_y = if height > 1 {
        (sh - 1) as f64 / (height - 1) as f64
    } else {
        0.0
    };

    // Precompute horizontal bilinear LUT once to avoid per-pixel floor/multiply in band loop
    let mut sx0_lut = vec![0usize; width];
    let mut sx1_lut = vec![0usize; width];
    let mut wx_lut = vec![0.0f32; width];
    for x in 0..width {
        let fx = x as f64 * scale_x;
        let sx0 = (fx.floor() as usize).min(sw - 1);
        sx0_lut[x] = sx0;
        sx1_lut[x] = (sx0 + 1).min(sw - 1);
        wx_lut[x] = (fx - sx0 as f64) as f32;
    }

    for y in 0..height {
        let row_offset = y * width;
        let fy_full = y as f64 * scale_y;
        let sy0 = (fy_full.floor() as usize).min(sh - 1);
        let sy1 = (sy0 + 1).min(sh - 1);
        let wy = (fy_full - sy0 as f64) as f32;
        let inv_wy = 1.0 - wy;
        let srow0 = sy0 * sw;
        let srow1 = sy1 * sw;

        for x in 0..width {
            let idx = row_offset + x;
            let t = trimap[idx];
            if t == TRIMAP_FG {
                out[idx] = 255;
                continue;
            }
            if t == TRIMAP_BG {
                out[idx] = 0;
                continue;
            }

            // Unknown transition band: bilinearly upsample linear model & apply to full-res RGB
            let sx0 = sx0_lut[x];
            let sx1 = sx1_lut[x];
            let wx = wx_lut[x];
            let inv_wx = 1.0 - wx;

            let i00 = srow0 + sx0;
            let i10 = srow0 + sx1;
            let i01 = srow1 + sx0;
            let i11 = srow1 + sx1;

            let w00 = inv_wx * inv_wy;
            let w10 = wx * inv_wy;
            let w01 = inv_wx * wy;
            let w11 = wx * wy;

            let a_r = mean_ar[i00] * w00 + mean_ar[i10] * w10 + mean_ar[i01] * w01 + mean_ar[i11] * w11;
            let a_g = mean_ag[i00] * w00 + mean_ag[i10] * w10 + mean_ag[i01] * w01 + mean_ag[i11] * w11;
            let a_b = mean_ab[i00] * w00 + mean_ab[i10] * w10 + mean_ab[i01] * w01 + mean_ab[i11] * w11;
            let b_v =
                mean_b_coef[i00] * w00 + mean_b_coef[i10] * w10 + mean_b_coef[i01] * w01 + mean_b_coef[i11] * w11;

            let [r, g, b, _] = pixels[idx];
            let q = a_r * (f32::from(r) * inv255)
                + a_g * (f32::from(g) * inv255)
                + a_b * (f32::from(b) * inv255)
                + b_v;

            out[idx] = (q.clamp(0.0, 1.0) * 255.0 + 0.5) as u8;
        }
    }

    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::trimap_band::build_trimap_band;

    #[test]
    fn locks_white_shirt_core_to_255_on_gray_background() {
        let w = 64;
        let h = 64;
        let mut rgba = vec![0u8; w * h * 4];
        let mut coarse = vec![0u8; w * h];

        for y in 0..h {
            for x in 0..w {
                let idx = y * w + x;
                let inside = (16..48).contains(&x) && (16..48).contains(&y);
                if inside {
                    // White shirt (250, 250, 250)
                    rgba[idx * 4..idx * 4 + 4].copy_from_slice(&[250, 250, 250, 255]);
                    coarse[idx] = 255;
                } else {
                    // Light gray studio backdrop (210, 210, 210)
                    rgba[idx * 4..idx * 4 + 4].copy_from_slice(&[210, 210, 210, 255]);
                    coarse[idx] = 0;
                }
            }
        }

        let trimap = build_trimap_band(&coarse, w, h, 4);
        let refined = trimap_guided_filter(
            &rgba,
            &coarse,
            &trimap,
            w,
            h,
            GuidedFilterConfig {
                radius: 4,
                eps: 1e-4,
                subsample: 1,
            },
        );

        // White shirt interior core MUST remain hard-locked at 255 (never 235 / 0.92!)
        for y in 22..42 {
            for x in 22..42 {
                assert_eq!(refined[y * w + x], 255);
            }
        }
        // Far background MUST remain hard-locked at 0
        assert_eq!(refined[0], 0);
        assert_eq!(refined[w * h - 1], 0);
    }

    #[test]
    fn subsample_4_averages_full_4x4_blocks_and_f64_box_mean_stays_accurate() {
        // Test s=4 where bottom-right 2x2 pixels of each 4x4 block carry the signal (previously ignored!)
        let w = 64usize;
        let h = 64usize;
        let mut rgba = vec![0u8; w * h * 4];
        let mut coarse = vec![0u8; w * h];
        for y in 0..h {
            for x in 0..w {
                let idx = y * w + x;
                let right_half = x >= 32;
                let in_br_subcell = (x % 4) >= 2 && (y % 4) >= 2;
                if right_half {
                    rgba[idx * 4..idx * 4 + 4].copy_from_slice(&[240, 240, 240, 255]);
                    coarse[idx] = if in_br_subcell { 255 } else { 0 };
                } else {
                    rgba[idx * 4..idx * 4 + 4].copy_from_slice(&[20, 20, 20, 255]);
                    coarse[idx] = 0;
                }
            }
        }
        let trimap = vec![crate::trimap_band::TRIMAP_UNKNOWN; w * h];
        let refined = trimap_guided_filter(
            &rgba,
            &coarse,
            &trimap,
            w,
            h,
            GuidedFilterConfig {
                radius: 8,
                eps: 2.5e-4,
                subsample: 4,
            },
        );
        // Full 4x4 averaging sees 25% of right-half pixels = 255 (~64), whereas old 2x2-only saw 0 everywhere!
        let right_sample = refined[32 * w + 48];
        assert!(
            (45..=85).contains(&right_sample),
            "s=4 must average full 4x4 block (~64), got {right_sample}"
        );

        // High-contrast stripe f64 box_mean_f32 must have zero drift on flat constant tail
        let bw = 512usize;
        let bh = 16usize;
        let mut src = vec![0.0f32; bw * bh];
        for y in 0..bh {
            for x in 0..256 {
                src[y * bw + x] = if x % 2 == 0 { 1.0 } else { 0.0 };
            }
        }
        let mut dst = vec![0.0f32; bw * bh];
        let mut scratch = vec![0.0f32; bw * bh];
        let mut col_acc = vec![0.0f64; bw];
        box_mean_f32(&src, &mut dst, &mut scratch, &mut col_acc, bw, bh, 8);
        assert!(
            dst[8 * bw + 400].abs() < 1e-6,
            "f64 box_mean must not drift on zero tail: {}",
            dst[8 * bw + 400]
        );
    }

    #[test]
    fn preserves_low_contrast_neutral_step_edge_without_det_floor_collapse() {
        // Low-contrast step [245,245,245] vs [230,230,230] with eps=2e-4 has det ~ 1e-11 < 1e-10;
        // scaling det_min with eps^3 must preserve a crisp guided edge instead of box-blurring.
        let w = 48usize;
        let h = 48usize;
        let mut rgba = vec![0u8; w * h * 4];
        let mut coarse = vec![0u8; w * h];
        for y in 0..h {
            for x in 0..w {
                let idx = y * w + x;
                if x < 24 {
                    rgba[idx * 4..idx * 4 + 4].copy_from_slice(&[245, 245, 245, 255]);
                    coarse[idx] = 255;
                } else {
                    rgba[idx * 4..idx * 4 + 4].copy_from_slice(&[230, 230, 230, 255]);
                    coarse[idx] = 0;
                }
            }
        }
        let trimap = vec![crate::trimap_band::TRIMAP_UNKNOWN; w * h];
        let refined = trimap_guided_filter(
            &rgba,
            &coarse,
            &trimap,
            w,
            h,
            GuidedFilterConfig {
                radius: 6,
                eps: 2e-4,
                subsample: 1,
            },
        );
        // Right across the step edge (x=23 vs x=24), guided filter must maintain strong contrast
        // instead of collapsing to a=0 box blur (~135 vs ~120).
        let left_edge = refined[24 * w + 23];
        let right_edge = refined[24 * w + 24];
        assert!(
            left_edge >= 210 && right_edge <= 45,
            "low-contrast neutral step must stay crisp (got left={left_edge}, right={right_edge})"
        );
    }

    #[test]
    fn rf_domain_transform_obeys_maximum_principle_and_stops_edge_bleed() {
        let w = 64usize;
        let h = 16usize;
        let n = w * h;
        let mut ar = vec![0.0f32; n];
        let mut ag = vec![0.0f32; n];
        let mut ab = vec![0.0f32; n];
        let mut bc = vec![0.0f32; n];
        let mut dh_u8 = vec![0u8; n];
        let dv_u8 = vec![0u8; n];
        for y in 0..h {
            for x in 0..w {
                let i = y * w + x;
                let v = if x < 32 { 0.0 } else { 1.0 };
                ar[i] = v;
                ag[i] = v;
                ab[i] = v;
                bc[i] = v;
                if x == 32 {
                    dh_u8[i] = 230; // sharp RGB step edge
                }
            }
        }
        domain_transform_rf_4ch_in_place(&mut ar, &mut ag, &mut ab, &mut bc, &dh_u8, &dv_u8, w, h, 4.0);
        // Zero overshoot (convex combination) and < 1% leak across sharp edge
        assert!(ar.iter().all(|&v| (-1e-6..=1.0 + 1e-6).contains(&v)));
        let left = ar[8 * w + 31];
        let right = ar[8 * w + 32];
        assert!(
            left < 0.01 && right > 0.99,
            "RF Domain Transform must stop coefficient bleed across sharp edge: left={left}, right={right}"
        );
    }
}
