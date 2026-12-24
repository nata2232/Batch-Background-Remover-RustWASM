use crate::solid_bg::StudioBgField;

/// Minimum alpha denominator clamp to prevent neon firefly noise at fine hair tips.
pub const ALPHA_DENOM_MIN: f32 = 0.12;
/// Smoothness weight `lambda` for coarse-level Germer et al. (ICPR 2020) 2x2 joint `(F, B)` relaxation.
/// Keeps `F_pure` / `B_local` resistant to slight AI alpha estimation errors while adapting `B_local`
/// behind translucent strands on complex non-uniform backgrounds.
const GERMER_LAMBDA: f32 = 0.45;
/// Number of Gauss-Seidel sweeps strictly over uncertain coarse transition cells (`13 < a < 230`).
const GERMER_ITERS: usize = 3;
/// Chromaticity tolerance (`sigma_c` in 0..255 RGB) for multiplicative achromatic shadow detection.
const SHADOW_CHROMA_SIGMA: f32 = 10.0;

/// Configuration for Clamped Multi-Level Blur-Fusion + Coarse Germer Foreground Estimation.
#[derive(Debug, Clone, Copy)]
pub struct DecontaminationConfig {
    pub pyramid_levels: usize,
    pub alpha_denom_min: f32,
    /// Optional uniform studio backdrop RGB (`0..=255`) from border analysis.
    /// When `Some`, anchors local background estimation in a single decontamination pass
    /// without running a destructive second unmix pass.
    pub studio_bg_rgb: Option<[f32; 3]>,
    /// When `true`, preserves soft achromatic contact/drop shadows over light studio backdrops
    /// (`alpha_sh = (1 - Y_I/Y_B) * exp(-delta_C^2 / 2*sigma_c^2)` with neutral dark RGB `[0,0,0]`).
    /// Defaults to `false` (removes cast shadows while still eliminating chalky white shadow halos).
    pub preserve_natural_shadow: bool,
}

impl Default for DecontaminationConfig {
    fn default() -> Self {
        Self {
            pyramid_levels: 4,
            alpha_denom_min: ALPHA_DENOM_MIN,
            studio_bg_rgb: None,
            preserve_natural_shadow: false,
        }
    }
}

struct WeightedColorLevel {
    width: usize,
    height: usize,
    /// Interleaved `[r, g, b, w]` premultiplied sums (`r = color_r * w`).
    data: Vec<f32>,
}

/// Builds a 4-level Pull-Push normalized color diffusion pyramid from weighted seed pixels.
/// Pull down with 2x2 weighted averaging; push up filling low-weight/unknown pixels from parent level.
fn build_pull_push_pyramid(
    seed_data: Vec<f32>,
    width: usize,
    height: usize,
    levels: usize,
    fallback_rgb: [f32; 3],
) -> WeightedColorLevel {
    let mut pyramid = Vec::with_capacity(levels);
    pyramid.push(WeightedColorLevel {
        width,
        height,
        data: seed_data,
    });

    // Pull phase: downsample up to `levels` times
    for _ in 1..levels {
        let prev = pyramid.last().expect("pyramid has at least 1 level");
        if prev.width <= 2 && prev.height <= 2 {
            break;
        }
        let nw = prev.width.div_ceil(2).max(1);
        let nh = prev.height.div_ceil(2).max(1);
        let mut next_data = vec![0.0f32; nw * nh * 4];

        for ny in 0..nh {
            let py0 = (ny * 2).min(prev.height - 1);
            let py1 = (py0 + 1).min(prev.height - 1);
            for nx in 0..nw {
                let px0 = (nx * 2).min(prev.width - 1);
                let px1 = (px0 + 1).min(prev.width - 1);

                let i00 = (py0 * prev.width + px0) * 4;
                let i10 = (py0 * prev.width + px1) * 4;
                let i01 = (py1 * prev.width + px0) * 4;
                let i11 = (py1 * prev.width + px1) * 4;

                let w_sum = prev.data[i00 + 3]
                    + prev.data[i10 + 3]
                    + prev.data[i01 + 3]
                    + prev.data[i11 + 3];

                if w_sum > 1e-6 {
                    let inv = 1.0 / w_sum;
                    let dst = (ny * nw + nx) * 4;
                    // Store normalized color weighted by capped confidence (<= 1.0)
                    let conf = (w_sum * 0.25).min(1.0);
                    next_data[dst] =
                        (prev.data[i00] + prev.data[i10] + prev.data[i01] + prev.data[i11])
                            * inv
                            * conf;
                    next_data[dst + 1] = (prev.data[i00 + 1]
                        + prev.data[i10 + 1]
                        + prev.data[i01 + 1]
                        + prev.data[i11 + 1])
                        * inv
                        * conf;
                    next_data[dst + 2] = (prev.data[i00 + 2]
                        + prev.data[i10 + 2]
                        + prev.data[i01 + 2]
                        + prev.data[i11 + 2])
                        * inv
                        * conf;
                    next_data[dst + 3] = conf;
                }
            }
        }

        pyramid.push(WeightedColorLevel {
            width: nw,
            height: nh,
            data: next_data,
        });
    }

    // Normalize coarsest level (and propagate global average into any zero-weight cells)
    if let Some(top) = pyramid.last_mut() {
        let mut avg_r = 0.0f32;
        let mut avg_g = 0.0f32;
        let mut avg_b = 0.0f32;
        let mut total_w = 0.0f32;
        let top_px: &[[f32; 4]] = bytemuck::cast_slice(&top.data);
        for px in top_px {
            if px[3] > 1e-6 {
                avg_r += px[0];
                avg_g += px[1];
                avg_b += px[2];
                total_w += px[3];
            }
        }
        let (fallback_r, fallback_g, fallback_b) = if total_w > 1e-6 {
            (avg_r / total_w, avg_g / total_w, avg_b / total_w)
        } else {
            (fallback_rgb[0], fallback_rgb[1], fallback_rgb[2])
        };
        let top_mut: &mut [[f32; 4]] = bytemuck::cast_slice_mut(&mut top.data);
        for px in top_mut {
            if px[3] > 1e-6 {
                let inv = 1.0 / px[3];
                px[0] *= inv;
                px[1] *= inv;
                px[2] *= inv;
                px[3] = 1.0;
            } else {
                px[0] = fallback_r;
                px[1] = fallback_g;
                px[2] = fallback_b;
                px[3] = 1.0;
            }
        }
    }

    // Push phase: fill unknown/low-weight pixels from normalized parent level (zero-clone split_at_mut)
    for lvl in (0..pyramid.len().saturating_sub(1)).rev() {
        let (lower, upper) = pyramid.split_at_mut(lvl + 1);
        let cur = &mut lower[lvl];
        let parent = &upper[0];
        let parent_w = parent.width;
        let parent_h = parent.height;
        let parent_data = &parent.data;
        for y in 0..cur.height {
            let py = (y / 2).min(parent_h - 1);
            for x in 0..cur.width {
                let px = (x / 2).min(parent_w - 1);
                let ci = (y * cur.width + x) * 4;
                let w = cur.data[ci + 3];
                if w >= 0.999 {
                    let inv = 1.0 / w;
                    cur.data[ci] *= inv;
                    cur.data[ci + 1] *= inv;
                    cur.data[ci + 2] *= inv;
                    cur.data[ci + 3] = 1.0;
                } else {
                    let pi = (py * parent_w + px) * 4;
                    let pr = parent_data[pi];
                    let pg = parent_data[pi + 1];
                    let pb = parent_data[pi + 2];
                    let inv_w = 1.0 - w;
                    cur.data[ci] += pr * inv_w;
                    cur.data[ci + 1] += pg * inv_w;
                    cur.data[ci + 2] += pb * inv_w;
                    cur.data[ci + 3] = 1.0;
                }
            }
        }
    }

    pyramid.into_iter().next().expect("pyramid non-empty")
}

/// Runs `iters` Gauss-Seidel sweeps of Germer et al. (ICPR 2020, `arXiv:2006.14970`) exact 2x2
/// joint `(F, B)` relaxation strictly over uncertain coarse transition cells (`13 < alpha < 230`),
/// keeping definite foreground (`alpha >= 230`) and definite background (`alpha <= 13`) anchored.
/// Because `det = lambda * (a^2 + (1 - a)^2 + lambda) >= lambda * (0.5 + lambda) > 0`, the system
/// is unconditionally strictly positive-definite (zero singularity).
///
/// Only updates `bg_data` (and gently regularizes `fg_data` when `relax_fg` is enabled on complex
/// non-studio backgrounds) so verified solid `F_pure` anchors never drift toward bright skies when
/// AI alpha has small local quantization errors.
#[allow(clippy::too_many_arguments)]
fn relax_germer_joint_fb(
    fg_data: &mut [f32],
    bg_data: &mut [f32],
    pw: usize,
    ph: usize,
    uncertain: &[(u32, [f32; 4])],
    iters: usize,
    lambda: f32,
    relax_fg: bool,
) {
    if uncertain.is_empty() || pw < 2 || ph < 2 {
        return;
    }

    for _ in 0..iters {
        for &(idx_u32, obs) in uncertain {
            let idx = idx_u32 as usize;
            let y = idx / pw;
            let x = idx - y * pw;
            let a = obs[3];
            let inv_a = 1.0 - a;

            let a00 = a * a + lambda;
            let a01 = a * inv_a;
            let a11 = inv_a * inv_a + lambda;
            let inv_det = 1.0 / (lambda * (a * a + inv_a * inv_a + lambda));

            let mut fn_sum = [0.0f32; 3];
            let mut bn_sum = [0.0f32; 3];
            let mut cnt = 0.0f32;

            let mut add_nb = |ni: usize| {
                let off = ni * 4;
                fn_sum[0] += fg_data[off];
                fn_sum[1] += fg_data[off + 1];
                fn_sum[2] += fg_data[off + 2];
                bn_sum[0] += bg_data[off];
                bn_sum[1] += bg_data[off + 1];
                bn_sum[2] += bg_data[off + 2];
                cnt += 1.0;
            };
            if y > 0 {
                add_nb(idx - pw);
            }
            if y + 1 < ph {
                add_nb(idx + pw);
            }
            if x > 0 {
                add_nb(idx - 1);
            }
            if x + 1 < pw {
                add_nb(idx + 1);
            }
            if cnt <= 0.0 {
                continue;
            }
            let inv_cnt = 1.0 / cnt;
            let dst = idx * 4;
            for c in 0..3 {
                let f_bar = fn_sum[c] * inv_cnt;
                let b_bar = bn_sum[c] * inv_cnt;
                let r_f = a * obs[c] + lambda * f_bar;
                let r_b = inv_a * obs[c] + lambda * b_bar;
                let b_new = ((a00 * r_b - a01 * r_f) * inv_det).clamp(0.0, 255.0);
                bg_data[dst + c] = b_new;
                if relax_fg {
                    let f_new = ((a11 * r_f - a01 * r_b) * inv_det).clamp(0.0, 255.0);
                    // Damped blend preserves solid F_pure anchor against AI alpha under/over-estimation
                    fg_data[dst + c] = fg_data[dst + c] * 0.75 + f_new * 0.25;
                }
            }
        }
    }
}

/// Evaluates multiplicative achromatic shadow attenuation `I ~ tau * B` (`tau = Y_I / Y_B`).
/// Returns `(shadow_alpha_0_to_1, achromatic_gate_0_to_1)`.
/// Pure colored foregrounds produce `delta_C >> 10` => `gate ~ 0`, preventing false shadow hits.
#[inline(always)]
fn eval_achromatic_shadow(i_rgb: [f32; 3], b_rgb: [f32; 3]) -> (f32, f32) {
    let y_b = 0.299 * b_rgb[0] + 0.587 * b_rgb[1] + 0.114 * b_rgb[2];
    if y_b < 150.0 {
        return (0.0, 0.0);
    }
    let y_i = 0.299 * i_rgb[0] + 0.587 * i_rgb[1] + 0.114 * i_rgb[2];
    if y_i >= y_b - 6.0 {
        return (0.0, 0.0);
    }
    let tau = (y_i / y_b).clamp(0.0, 1.0);
    let dc = (i_rgb[0] - tau * b_rgb[0])
        .abs()
        .max((i_rgb[1] - tau * b_rgb[1]).abs())
        .max((i_rgb[2] - tau * b_rgb[2]).abs());
    if dc > 28.0 {
        return (0.0, 0.0);
    }
    let inv_2s2 = 0.5 / (SHADOW_CHROMA_SIGMA * SHADOW_CHROMA_SIGMA);
    let gate = (-(dc * dc) * inv_2s2).exp();
    let alpha_sh = (1.0 - tau).clamp(0.0, 0.80) * gate;
    (alpha_sh, gate)
}

#[inline(always)]
fn sample_field_bilinear(data: &[f32], idx: [usize; 4], w: [f32; 4]) -> [f32; 3] {
    let [i00, i10, i01, i11] = idx;
    let [w00, w10, w01, w11] = w;
    [
        data[i00] * w00 + data[i10] * w10 + data[i01] * w01 + data[i11] * w11,
        data[i00 + 1] * w00 + data[i10 + 1] * w10 + data[i01 + 1] * w01 + data[i11 + 1] * w11,
        data[i00 + 2] * w00 + data[i10 + 2] * w10 + data[i01 + 2] * w01 + data[i11 + 2] * w11,
    ]
}

/// Runs Clamped Multi-Level Blur-Fusion + Coarse-Level Germer Joint `(F, B)` Foreground
/// Decontamination in-place on `rgba` using the refined `alpha` mask:
/// - Computes pure foreground `F_pure` (from `alpha >= 230`) and local background `B_local`
///   (from `alpha <= 13`) via a 4-level Pull-Push pyramid, refined with 3 coarse Gauss-Seidel
///   sweeps of Germer et al. (ICPR 2020) 2x2 joint `(F, B)` relaxation on uncertain cells.
/// - Samples `(F_pure, B_local)` via bilinear interpolation (zero 4x4 block stepping when `step > 1`).
/// - Eliminates chalky white halos on soft achromatic contact shadows under bright subjects.
/// - Writes straight-alpha `RGBA8` directly into `rgba`.
pub fn decontaminate_foreground_in_place(
    rgba: &mut [u8],
    alpha: &[u8],
    width: usize,
    height: usize,
    cfg: DecontaminationConfig,
) {
    decontaminate_core_in_place(rgba, alpha, None, None, width, height, cfg);
}

/// Same as [`decontaminate_foreground_in_place`], accepting an optional spatially varying
/// [`StudioBgField`] (`QuadraticPoly` or `HarmonicGrid`) for smooth gradient/cyclorama backdrops.
pub fn decontaminate_foreground_with_field_in_place(
    rgba: &mut [u8],
    alpha: &[u8],
    bg_field: Option<&StudioBgField>,
    width: usize,
    height: usize,
    cfg: DecontaminationConfig,
) {
    decontaminate_core_in_place(rgba, alpha, None, bg_field, width, height, cfg);
}

/// Same as [`decontaminate_foreground_in_place`], but allows `cfg.preserve_natural_shadow` to
/// also update `alpha` in-place with recovered achromatic contact/drop shadows (`RGB = [0, 0, 0]`).
pub fn decontaminate_foreground_with_shadow_in_place(
    rgba: &mut [u8],
    alpha: &mut [u8],
    width: usize,
    height: usize,
    cfg: DecontaminationConfig,
) {
    // Snapshot immutable alpha view for pyramid/seed construction, then write recovered shadow alpha back
    let alpha_ro = alpha.to_vec();
    decontaminate_core_in_place(rgba, &alpha_ro, Some(alpha), None, width, height, cfg);
}

#[allow(clippy::too_many_arguments)]
fn decontaminate_core_in_place(
    rgba: &mut [u8],
    alpha: &[u8],
    mut alpha_mut: Option<&mut [u8]>,
    bg_field_opt: Option<&StudioBgField>,
    width: usize,
    height: usize,
    cfg: DecontaminationConfig,
) {
    let Some(n) = width.checked_mul(height) else {
        return;
    };
    let Some(expected_rgba) = n.checked_mul(4) else {
        return;
    };
    if n == 0 || rgba.len() != expected_rgba || alpha.len() != n {
        return;
    }
    if let Some(ref am) = alpha_mut {
        if am.len() != n {
            return;
        }
    }

    let studio_bg = cfg
        .studio_bg_rgb
        .filter(|c| c[0].is_finite() && c[1].is_finite() && c[2].is_finite())
        .map(|c| {
            [
                c[0].clamp(0.0, 255.0),
                c[1].clamp(0.0, 255.0),
                c[2].clamp(0.0, 255.0),
            ]
        });

    // Build smooth F_pure/B_local diffusion pyramid at ~0.75-1MP base (step=4 for >8MP, step=2 for >2MP)
    // while keeping the actual pixel unmixing at full (width, height) resolution.
    let step = if n > 8_000_000 {
        4
    } else if n > 2_000_000 {
        2
    } else {
        1
    };
    let pw = width.div_ceil(step).max(1);
    let ph = height.div_ceil(step).max(1);
    let pn = pw * ph;

    let mut fg_seed = vec![0.0f32; pn * 4];
    let mut bg_seed = vec![0.0f32; pn * 4];
    let mut uncertain_obs: Vec<(u32, [f32; 4])> = Vec::new();
    let pixels: &[[u8; 4]] = bytemuck::cast_slice(rgba);
    let inv255 = 1.0f32 / 255.0;

    for py in 0..ph {
        let y = (py * step).min(height - 1);
        let row = y * width;
        let prow = py * pw;
        for px in 0..pw {
            let x = (px * step).min(width - 1);
            let idx = row + x;
            let a = alpha[idx];
            let [r, g, b, _] = pixels[idx];
            let p_idx = prow + px;
            let dst = p_idx * 4;
            if a >= 230 {
                fg_seed[dst] = f32::from(r);
                fg_seed[dst + 1] = f32::from(g);
                fg_seed[dst + 2] = f32::from(b);
                fg_seed[dst + 3] = 1.0;
            } else if a <= 13 {
                let local_anchor = bg_field_opt
                    .map(|f| f.eval(x, y))
                    .or(studio_bg);
                let (br, bg_c, bb) = if let Some(sbg) = local_anchor {
                    let dr = f32::from(r) - sbg[0];
                    let dg = f32::from(g) - sbg[1];
                    let db = f32::from(b) - sbg[2];
                    let dist_sq = dr * dr + dg * dg + db * db;
                    if dist_sq <= 40.0 * 40.0 {
                        (sbg[0], sbg[1], sbg[2])
                    } else if dist_sq < 80.0 * 80.0 {
                        let t = (dist_sq.sqrt() - 40.0) / 40.0;
                        (
                            sbg[0] * (1.0 - t) + f32::from(r) * t,
                            sbg[1] * (1.0 - t) + f32::from(g) * t,
                            sbg[2] * (1.0 - t) + f32::from(b) * t,
                        )
                    } else {
                        (f32::from(r), f32::from(g), f32::from(b))
                    }
                } else {
                    (f32::from(r), f32::from(g), f32::from(b))
                };
                bg_seed[dst] = br;
                bg_seed[dst + 1] = bg_c;
                bg_seed[dst + 2] = bb;
                bg_seed[dst + 3] = 1.0;
            } else {
                uncertain_obs.push((
                    p_idx as u32,
                    [f32::from(r), f32::from(g), f32::from(b), f32::from(a) * inv255],
                ));
            }
        }
    }

    let mut fg_field = build_pull_push_pyramid(
        fg_seed,
        pw,
        ph,
        cfg.pyramid_levels.max(2),
        [128.0, 128.0, 128.0],
    );
    let mut bg_field = build_pull_push_pyramid(
        bg_seed,
        pw,
        ph,
        cfg.pyramid_levels.max(2),
        bg_field_opt
            .map(StudioBgField::mean_rgb)
            .or(studio_bg)
            .unwrap_or([128.0, 128.0, 128.0]),
    );

    // Coarse-level Germer 2x2 joint (F, B) relaxation on non-uniform backgrounds (when studio_bg
    // or smooth StudioBgField is known, B is already anchored globally and F_pure stays clean).
    if studio_bg.is_none() && bg_field_opt.is_none() {
        relax_germer_joint_fb(
            &mut fg_field.data,
            &mut bg_field.data,
            pw,
            ph,
            &uncertain_obs,
            GERMER_ITERS,
            GERMER_LAMBDA,
            true,
        );
    }
    drop(uncertain_obs);

    let denom_min = if cfg.alpha_denom_min.is_finite() {
        cfg.alpha_denom_min.max(0.10)
    } else {
        ALPHA_DENOM_MIN
    };

    // Precompute bilinear horizontal LUT when step > 1 to eliminate 4x4 block stepping
    let use_bilinear = step > 1 && pw > 1 && ph > 1;
    let (px0_lut, px1_lut, wx_lut, scale_y) = if use_bilinear {
        let sx = (pw - 1) as f64 / (width - 1).max(1) as f64;
        let sy = (ph - 1) as f64 / (height - 1).max(1) as f64;
        let mut x0s = vec![0usize; width];
        let mut x1s = vec![0usize; width];
        let mut wxs = vec![0.0f32; width];
        for x in 0..width {
            let fx = x as f64 * sx;
            let x0 = (fx.floor() as usize).min(pw - 1);
            x0s[x] = x0;
            x1s[x] = (x0 + 1).min(pw - 1);
            wxs[x] = (fx - x0 as f64) as f32;
        }
        (x0s, x1s, wxs, sy)
    } else {
        (Vec::new(), Vec::new(), Vec::new(), 0.0)
    };

    let out_pixels: &mut [[u8; 4]] = bytemuck::cast_slice_mut(rgba);
    let preserve_shadow = cfg.preserve_natural_shadow;

    for y in 0..height {
        let row = y * width;
        let (py0, py1, wy) = if use_bilinear {
            let fy = y as f64 * scale_y;
            let y0 = (fy.floor() as usize).min(ph - 1);
            let y1 = (y0 + 1).min(ph - 1);
            (y0, y1, (fy - y0 as f64) as f32)
        } else {
            let py = (y / step).min(ph - 1);
            (py, py, 0.0f32)
        };
        let inv_wy = 1.0 - wy;
        let prow0 = py0 * pw;
        let prow1 = py1 * pw;

        for x in 0..width {
            let idx = row + x;
            let a_u8 = alpha[idx];

            if a_u8 >= 253 {
                out_pixels[idx][3] = a_u8;
                continue;
            }

            if a_u8 == 0 && !preserve_shadow {
                // Zero fully transparent RGB for tighter PNG compression; Brush Keep reloads original File
                out_pixels[idx] = [0, 0, 0, 0];
                continue;
            }

            let ([f_r, f_g, f_b], [b_r, b_g, b_b]) = if use_bilinear {
                let x0 = px0_lut[x];
                let x1 = px1_lut[x];
                let wx = wx_lut[x];
                let inv_wx = 1.0 - wx;
                let wts = [inv_wx * inv_wy, wx * inv_wy, inv_wx * wy, wx * wy];
                let idxs = [
                    (prow0 + x0) * 4,
                    (prow0 + x1) * 4,
                    (prow1 + x0) * 4,
                    (prow1 + x1) * 4,
                ];
                (
                    sample_field_bilinear(&fg_field.data, idxs, wts),
                    sample_field_bilinear(&bg_field.data, idxs, wts),
                )
            } else {
                let px = (x / step).min(pw - 1);
                let fi = (prow0 + px) * 4;
                (
                    [fg_field.data[fi], fg_field.data[fi + 1], fg_field.data[fi + 2]],
                    [bg_field.data[fi], bg_field.data[fi + 1], bg_field.data[fi + 2]],
                )
            };

            let [ir, ig, ib, _] = out_pixels[idx];
            let i_rgb = [f32::from(ir), f32::from(ig), f32::from(ib)];
            let b_ref = bg_field_opt
                .map(|f| f.eval(x, y))
                .or(studio_bg)
                .unwrap_or([b_r, b_g, b_b]);

            // Opt-in natural drop shadow preservation on light studio backdrops
            if preserve_shadow && a_u8 <= 180 {
                let (alpha_sh, gate_sh) = eval_achromatic_shadow(i_rgb, b_ref);
                let sh_u8 = (alpha_sh * 255.0 + 0.5).clamp(0.0, 204.0) as u8;
                if gate_sh >= 0.45 && sh_u8 >= 6 && sh_u8 > a_u8 {
                    out_pixels[idx] = [0, 0, 0, sh_u8];
                    if let Some(ref mut am) = alpha_mut {
                        am[idx] = sh_u8;
                    }
                    continue;
                }
            }

            if a_u8 == 0 {
                out_pixels[idx] = [0, 0, 0, 0];
                continue;
            }
            if a_u8 <= 2 {
                // Near-zero edge: anchor cleanly to diffused pure foreground color (no background spill)
                out_pixels[idx] = [
                    f_r.clamp(0.0, 255.0) as u8,
                    f_g.clamp(0.0, 255.0) as u8,
                    f_b.clamp(0.0, 255.0) as u8,
                    a_u8,
                ];
                continue;
            }

            let a = f32::from(a_u8) * inv255;
            let inv_a = 1.0 - a;
            let inv_denom = 1.0 / a.max(denom_min);

            let est_r = ((i_rgb[0] - inv_a * b_r) * inv_denom).clamp(0.0, 255.0);
            let est_g = ((i_rgb[1] - inv_a * b_g) * inv_denom).clamp(0.0, 255.0);
            let est_b = ((i_rgb[2] - inv_a * b_b) * inv_denom).clamp(0.0, 255.0);

            let w = a * a;
            let inv_w = 1.0 - w;

            let blend_r = w * est_r + inv_w * f_r;
            let blend_g = w * est_g + inv_w * f_g;
            let blend_b = w * est_b + inv_w * f_b;

            // Clamp deviation against F_pure to eliminate firefly neon noise on fine hair tips
            let max_delta = 24.0 + 96.0 * a;
            let mut final_r = blend_r.clamp(f_r - max_delta, f_r + max_delta).clamp(0.0, 255.0);
            let mut final_g = blend_g.clamp(f_g - max_delta, f_g + max_delta).clamp(0.0, 255.0);
            let mut final_b = blend_b.clamp(f_b - max_delta, f_b + max_delta).clamp(0.0, 255.0);

            // Always-on Achromatic Shadow Milky-Halo Guard: if a bright subject (e.g. white sneaker)
            // casts a dark achromatic shadow with soft residual alpha (<= 135) over a light studio
            // backdrop, pull RGB smoothly toward dark neutral [0,0,0] instead of chalky white F_pure.
            if a_u8 <= 135 {
                let y_f = 0.299 * f_r + 0.587 * f_g + 0.114 * f_b;
                if y_f >= 195.0 {
                    let (alpha_sh, gate_sh) = eval_achromatic_shadow(i_rgb, b_ref);
                    if alpha_sh >= 0.04 && gate_sh >= 0.65 {
                        let keep_fg = 1.0 - gate_sh;
                        final_r *= keep_fg;
                        final_g *= keep_fg;
                        final_b *= keep_fg;
                    }
                }
            }

            out_pixels[idx] = [
                (final_r + 0.5) as u8,
                (final_g + 0.5) as u8,
                (final_b + 0.5) as u8,
                a_u8,
            ];
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn removes_green_screen_halo_from_white_hair_without_firefly_artifacts() {
        let w = 32;
        let h = 32;
        let mut rgba = vec![0u8; w * h * 4];
        let mut alpha = vec![0u8; w * h];

        // Pure white foreground (245, 245, 245) composited over bright green backdrop (0, 255, 0)
        for y in 0..h {
            for x in 0..w {
                let idx = y * w + x;
                if x < 12 {
                    // Solid white hair core
                    rgba[idx * 4..idx * 4 + 4].copy_from_slice(&[245, 245, 245, 255]);
                    alpha[idx] = 255;
                } else if x < 16 {
                    // Semi-transparent hair strand edge with green spill (alpha = 0.25 -> 64)
                    let a = 0.25f32;
                    let r = (245.0 * a + 0.0 * (1.0 - a)) as u8;
                    let g = (245.0 * a + 255.0 * (1.0 - a)) as u8;
                    let b = (245.0 * a + 0.0 * (1.0 - a)) as u8;
                    rgba[idx * 4..idx * 4 + 4].copy_from_slice(&[r, g, b, 255]);
                    alpha[idx] = 64;
                } else {
                    // Bright green backdrop
                    rgba[idx * 4..idx * 4 + 4].copy_from_slice(&[0, 255, 0, 255]);
                    alpha[idx] = 0;
                }
            }
        }

        decontaminate_foreground_in_place(&mut rgba, &alpha, w, h, DecontaminationConfig::default());

        // Check semi-transparent edge pixel (x=14, y=16): green halo MUST be eliminated -> near pure white (245,245,245)
        let edge_idx = (16 * w + 14) * 4;
        let r = rgba[edge_idx];
        let g = rgba[edge_idx + 1];
        let b = rgba[edge_idx + 2];
        let a = rgba[edge_idx + 3];
        assert_eq!(a, 64);
        assert!(r >= 220 && g >= 220 && b >= 220, "Expected clean white hair, got ({r},{g},{b})");
        assert!((i32::from(g) - i32::from(r)).abs() <= 15, "Green spill remained: ({r},{g},{b})");
    }

    #[test]
    fn single_pass_studio_unmixing_preserves_hair_rgb_on_white_and_black_backdrops() {
        let w = 48;
        let h = 48;

        // 1) Brown hair F=[120,80,50] at alpha=0.30 (77) over white studio backdrop [255,255,255]
        let mut white_rgba = vec![0u8; w * h * 4];
        let mut white_alpha = vec![0u8; w * h];
        let fg = [120u8, 80, 50];
        let a_f = 77.0f32 / 255.0;
        let i_white = [
            (f32::from(fg[0]) * a_f + 255.0 * (1.0 - a_f)).round() as u8,
            (f32::from(fg[1]) * a_f + 255.0 * (1.0 - a_f)).round() as u8,
            (f32::from(fg[2]) * a_f + 255.0 * (1.0 - a_f)).round() as u8,
        ];
        for y in 0..h {
            for x in 0..w {
                let idx = y * w + x;
                if x < 20 {
                    white_rgba[idx * 4..idx * 4 + 4].copy_from_slice(&[fg[0], fg[1], fg[2], 255]);
                    white_alpha[idx] = 255;
                } else if x < 26 {
                    white_rgba[idx * 4..idx * 4 + 4]
                        .copy_from_slice(&[i_white[0], i_white[1], i_white[2], 255]);
                    white_alpha[idx] = 77;
                } else {
                    white_rgba[idx * 4..idx * 4 + 4].copy_from_slice(&[255, 255, 255, 255]);
                    white_alpha[idx] = 0;
                }
            }
        }
        decontaminate_foreground_in_place(
            &mut white_rgba,
            &white_alpha,
            w,
            h,
            DecontaminationConfig {
                studio_bg_rgb: Some([255.0, 255.0, 255.0]),
                ..DecontaminationConfig::default()
            },
        );
        let wi = (24 * w + 23) * 4;
        assert_eq!(white_rgba[wi + 3], 77);
        assert!(
            (i32::from(white_rgba[wi]) - 120).abs() <= 10
                && (i32::from(white_rgba[wi + 1]) - 80).abs() <= 10
                && (i32::from(white_rgba[wi + 2]) - 50).abs() <= 10,
            "White studio brown hair must stay near [120,80,50], got {:?}",
            &white_rgba[wi..wi + 4]
        );

        // 2) Blonde hair F=[220,190,130] at alpha=0.30 (77) over black studio backdrop [0,0,0]
        let mut black_rgba = vec![0u8; w * h * 4];
        let mut black_alpha = vec![0u8; w * h];
        let fg_b = [220u8, 190, 130];
        let i_black = [
            (f32::from(fg_b[0]) * a_f).round() as u8,
            (f32::from(fg_b[1]) * a_f).round() as u8,
            (f32::from(fg_b[2]) * a_f).round() as u8,
        ];
        for y in 0..h {
            for x in 0..w {
                let idx = y * w + x;
                if x < 20 {
                    black_rgba[idx * 4..idx * 4 + 4]
                        .copy_from_slice(&[fg_b[0], fg_b[1], fg_b[2], 255]);
                    black_alpha[idx] = 255;
                } else if x < 26 {
                    black_rgba[idx * 4..idx * 4 + 4]
                        .copy_from_slice(&[i_black[0], i_black[1], i_black[2], 255]);
                    black_alpha[idx] = 77;
                } else {
                    black_rgba[idx * 4..idx * 4 + 4].copy_from_slice(&[0, 0, 0, 255]);
                    black_alpha[idx] = 0;
                }
            }
        }
        decontaminate_foreground_in_place(
            &mut black_rgba,
            &black_alpha,
            w,
            h,
            DecontaminationConfig {
                studio_bg_rgb: Some([0.0, 0.0, 0.0]),
                ..DecontaminationConfig::default()
            },
        );
        let bi = (24 * w + 23) * 4;
        assert_eq!(black_rgba[bi + 3], 77);
        assert!(
            (i32::from(black_rgba[bi]) - 220).abs() <= 10
                && (i32::from(black_rgba[bi + 1]) - 190).abs() <= 10
                && (i32::from(black_rgba[bi + 2]) - 130).abs() <= 10,
            "Black studio blonde hair must stay near [220,190,130], got {:?}",
            &black_rgba[bi..bi + 4]
        );
    }

    #[test]
    fn eliminates_milky_halo_on_studio_shadow_and_supports_opt_in_natural_shadow() {
        let w = 48usize;
        let h = 48usize;
        // White sneaker [248,248,248] on top half, soft gray drop shadow [165,165,165] (tau=0.65)
        // on warm studio backdrop [250,248,244] below.
        let bg = [250u8, 248, 244];
        let mut rgba_default = vec![0u8; w * h * 4];
        let mut alpha_default = vec![0u8; w * h];
        for y in 0..h {
            for x in 0..w {
                let idx = y * w + x;
                if y < 20 && (10..38).contains(&x) {
                    rgba_default[idx * 4..idx * 4 + 4].copy_from_slice(&[248, 248, 248, 255]);
                    alpha_default[idx] = 255;
                } else if (20..26).contains(&y) && (12..36).contains(&x) {
                    // Shadow band with partial residual AI alpha=64 (would turn milky white without guard!)
                    let sh = [
                        (f32::from(bg[0]) * 0.65).round() as u8,
                        (f32::from(bg[1]) * 0.65).round() as u8,
                        (f32::from(bg[2]) * 0.65).round() as u8,
                        255,
                    ];
                    rgba_default[idx * 4..idx * 4 + 4].copy_from_slice(&sh);
                    alpha_default[idx] = if y < 23 { 64 } else { 0 };
                } else {
                    rgba_default[idx * 4..idx * 4 + 4].copy_from_slice(&[bg[0], bg[1], bg[2], 255]);
                    alpha_default[idx] = 0;
                }
            }
        }

        // 1. Default mode: milky halo on y=21 (alpha=64) MUST pull dark, NOT bright white [248]!
        let mut rgba_milky = rgba_default.clone();
        decontaminate_foreground_in_place(
            &mut rgba_milky,
            &alpha_default,
            w,
            h,
            DecontaminationConfig {
                studio_bg_rgb: Some([f32::from(bg[0]), f32::from(bg[1]), f32::from(bg[2])]),
                preserve_natural_shadow: false,
                ..DecontaminationConfig::default()
            },
        );
        let si = (21 * w + 24) * 4;
        assert_eq!(rgba_milky[si + 3], 64);
        assert!(
            rgba_milky[si] <= 30 && rgba_milky[si + 1] <= 30 && rgba_milky[si + 2] <= 30,
            "Achromatic shadow must avoid milky white halo, got {:?}",
            &rgba_milky[si..si + 4]
        );

        // 2. Opt-in preserve_natural_shadow: exterior shadow at y=24 (AI alpha=0) recovers ~35% alpha (~89) with [0,0,0] RGB!
        let mut rgba_shadow = rgba_default;
        let mut alpha_shadow = alpha_default;
        decontaminate_foreground_with_shadow_in_place(
            &mut rgba_shadow,
            &mut alpha_shadow,
            w,
            h,
            DecontaminationConfig {
                studio_bg_rgb: Some([f32::from(bg[0]), f32::from(bg[1]), f32::from(bg[2])]),
                preserve_natural_shadow: true,
                ..DecontaminationConfig::default()
            },
        );
        let ext_i = (24 * w + 24) * 4;
        assert!(
            (75..=105).contains(&alpha_shadow[24 * w + 24]),
            "Expected ~35% (~89) natural drop shadow alpha, got {}",
            alpha_shadow[24 * w + 24]
        );
        assert_eq!(&rgba_shadow[ext_i..ext_i + 3], &[0, 0, 0]);
        // Far background pixel at (2, 2) must stay alpha=0
        assert_eq!(alpha_shadow[2 * w + 2], 0);
    }
}
