/// Minimum alpha denominator clamp to prevent neon firefly noise at fine hair tips.
pub const ALPHA_DENOM_MIN: f32 = 0.12;

/// Configuration for Clamped Multi-Level Blur-Fusion Foreground Estimation.
#[derive(Debug, Clone, Copy)]
pub struct DecontaminationConfig {
    pub pyramid_levels: usize,
    pub alpha_denom_min: f32,
    /// Optional uniform studio backdrop RGB (`0..=255`) from border analysis.
    /// When `Some`, anchors local background estimation in a single decontamination pass
    /// without running a destructive second unmix pass.
    pub studio_bg_rgb: Option<[f32; 3]>,
}

impl Default for DecontaminationConfig {
    fn default() -> Self {
        Self {
            pyramid_levels: 4,
            alpha_denom_min: ALPHA_DENOM_MIN,
            studio_bg_rgb: None,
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

/// Runs Clamped Multi-Level Blur-Fusion Foreground Decontamination in-place on `rgba`
/// using the refined `alpha` mask:
/// - Computes pure foreground `F_pure` (from `alpha >= 230`) and local background `B_local`
///   (from `alpha <= 13`) via a 4-level Pull-Push pyramid.
/// - For semi-transparent pixels (`2 < alpha < 253`):
///   `F_est = (I - (1 - a) * B_local) / max(a, 0.12)`
///   `F_blend = a^2 * F_est + (1 - a^2) * F_pure`
///   with per-channel deviation clamped against `F_pure` to prevent neon firefly artifacts at hair tips.
/// - Writes straight-alpha `RGBA8` directly into `rgba`.
pub fn decontaminate_foreground_in_place(
    rgba: &mut [u8],
    alpha: &[u8],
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
    let pixels: &[[u8; 4]] = bytemuck::cast_slice(rgba);

    for py in 0..ph {
        let y = (py * step).min(height - 1);
        let row = y * width;
        let prow = py * pw;
        for px in 0..pw {
            let x = (px * step).min(width - 1);
            let idx = row + x;
            let a = alpha[idx];
            let [r, g, b, _] = pixels[idx];
            let dst = (prow + px) * 4;
            if a >= 230 {
                fg_seed[dst] = f32::from(r);
                fg_seed[dst + 1] = f32::from(g);
                fg_seed[dst + 2] = f32::from(b);
                fg_seed[dst + 3] = 1.0;
            } else if a <= 13 {
                let (br, bg_c, bb) = if let Some(sbg) = studio_bg {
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
            }
        }
    }

    let fg_field = build_pull_push_pyramid(
        fg_seed,
        pw,
        ph,
        cfg.pyramid_levels.max(2),
        [128.0, 128.0, 128.0],
    );
    let bg_field = build_pull_push_pyramid(
        bg_seed,
        pw,
        ph,
        cfg.pyramid_levels.max(2),
        studio_bg.unwrap_or([128.0, 128.0, 128.0]),
    );

    let inv255 = 1.0f32 / 255.0;
    let denom_min = if cfg.alpha_denom_min.is_finite() {
        cfg.alpha_denom_min.max(0.10)
    } else {
        ALPHA_DENOM_MIN
    };
    let out_pixels: &mut [[u8; 4]] = bytemuck::cast_slice_mut(rgba);

    for y in 0..height {
        let row = y * width;
        let py = (y / step).min(ph - 1);
        let prow = py * pw;
        for x in 0..width {
            let idx = row + x;
            let a_u8 = alpha[idx];

            if a_u8 == 0 {
                // Zero fully transparent RGB for tighter PNG compression; Brush Keep reloads original File
                out_pixels[idx] = [0, 0, 0, 0];
                continue;
            }
            if a_u8 >= 253 {
                out_pixels[idx][3] = a_u8;
                continue;
            }
            if a_u8 <= 2 {
                // Near-zero edge: anchor cleanly to diffused pure foreground color (no background spill)
                let px = (x / step).min(pw - 1);
                let fi = (prow + px) * 4;
                out_pixels[idx] = [
                    fg_field.data[fi].clamp(0.0, 255.0) as u8,
                    fg_field.data[fi + 1].clamp(0.0, 255.0) as u8,
                    fg_field.data[fi + 2].clamp(0.0, 255.0) as u8,
                    a_u8,
                ];
                continue;
            }

            let px = (x / step).min(pw - 1);
            let fi = (prow + px) * 4;

            let f_r = fg_field.data[fi];
            let f_g = fg_field.data[fi + 1];
            let f_b = fg_field.data[fi + 2];

            let b_r = bg_field.data[fi];
            let b_g = bg_field.data[fi + 1];
            let b_b = bg_field.data[fi + 2];

            let [ir, ig, ib, _] = out_pixels[idx];
            let a = f32::from(a_u8) * inv255;
            let inv_a = 1.0 - a;
            let inv_denom = 1.0 / a.max(denom_min);

            let est_r = ((f32::from(ir) - inv_a * b_r) * inv_denom).clamp(0.0, 255.0);
            let est_g = ((f32::from(ig) - inv_a * b_g) * inv_denom).clamp(0.0, 255.0);
            let est_b = ((f32::from(ib) - inv_a * b_b) * inv_denom).clamp(0.0, 255.0);

            let w = a * a;
            let inv_w = 1.0 - w;

            let blend_r = w * est_r + inv_w * f_r;
            let blend_g = w * est_g + inv_w * f_g;
            let blend_b = w * est_b + inv_w * f_b;

            // Clamp deviation against F_pure to eliminate firefly neon noise on fine hair tips
            let max_delta = 24.0 + 96.0 * a;
            let final_r = blend_r.clamp(f_r - max_delta, f_r + max_delta).clamp(0.0, 255.0);
            let final_g = blend_g.clamp(f_g - max_delta, f_g + max_delta).clamp(0.0, 255.0);
            let final_b = blend_b.clamp(f_b - max_delta, f_b + max_delta).clamp(0.0, 255.0);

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
}
