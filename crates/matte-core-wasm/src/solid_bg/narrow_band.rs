//! Wall-stopped Narrow-Band Multi-Source BFS, Deep-Core & Medial-Axis Ridge RGB Propagation
//! (`BandCoreMap` in-place), Exact 2-Color Core-Guided Unmixing (`B -> F_core`), JPEG DCT Gibbs
//! dark ringing suppression, and Outer Boundary Halo-Dust Cleanup.

use super::ai_shield::{AiToneShield, SHIELD_RAMP_AI_MIN, SHIELD_RAMP_AI_SPAN};
use super::bg_field::StudioBgField;
use super::border_profile::{rgb_chroma_u8, rgb_dist_sq_i32, UnmixContext};
use super::color_space::{
    beer_lambert_paper_unmix, oklab_chroma_u8, project_two_color_linear,
    should_use_beer_lambert_from_samples, should_use_linear_light_from_samples,
};
use super::edt::{
    compute_bounded_edt_half_px, compute_sparse_band_edt_half_px, edtaa3_inward_offset,
};
use super::{
    band_step_of, is_band_or_wall, is_wall_state, SolidPresetParams, STATE_BAND_BFS_MAX,
    STATE_BAND_MAX, STATE_BG, STATE_FG, STATE_HOLE_VISITED, STATE_RIDGE_BIT, STATE_WALL_BASE,
};

const UNMIX_RECOVER_ALPHA_MIN: f32 = 0.05;
const SOLID_WALL_ALPHA_THRESH: f32 = 0.92;
const TWO_COLOR_RESIDUAL_MAX_SQ: f32 = 44.0 * 44.0;
const TWO_COLOR_VEC_MIN_SQ: f32 = 20.0 * 20.0;
const THREE_COLOR_RESIDUAL_MAX_SQ: f32 = 26.0 * 26.0;
const THREE_COLOR_F2_MIN_DIFF_SQ: i32 = 28 * 28;
const THREE_COLOR_COLLINEAR_MIN_SIN_SQ: f32 = 2e-3;
const DUAL_EXTREMA_CLAMP_MARGIN: u8 = 12;

/// Adaptive storage for discovered `F_core` RGB across narrow-band pixels:
/// - `Sparse` open-addressed power-of-two map when `band_nodes <= n / 8` (typical 1–5% perimeter)
/// - `Dense` `Vec<[u8; 3]>` + packed bitset (`3.125 bytes/px`, `<= 112.5 MB` at 36 MP) whenever
///   `band_nodes > n / 8`, preventing worst-case intricate graphics from exceeding ~370 MiB RAM.
enum BandCoreMap {
    Sparse {
        keys: Vec<u32>,
        vals: Vec<[u8; 3]>,
        mask: usize,
    },
    Dense {
        vals: Vec<[u8; 3]>,
        present: Vec<u8>,
    },
}

impl BandCoreMap {
    const EMPTY: u32 = u32::MAX;

    fn sparse(expected_nodes: usize) -> Self {
        let cap = expected_nodes
            .saturating_mul(2)
            .max(64)
            .next_power_of_two();
        Self::Sparse {
            keys: vec![Self::EMPTY; cap],
            vals: vec![[0, 0, 0]; cap],
            mask: cap - 1,
        }
    }

    fn dense(total_pixels: usize) -> Self {
        Self::Dense {
            vals: vec![[0, 0, 0]; total_pixels],
            present: vec![0u8; total_pixels.div_ceil(8)],
        }
    }

    #[inline(always)]
    fn hash_slot(key: u32, mask: usize) -> usize {
        (key.wrapping_mul(0x9E37_79B1) as usize) & mask
    }

    #[inline(always)]
    fn contains(&self, key: u32) -> bool {
        match self {
            Self::Sparse { keys, mask, .. } => {
                let mut slot = Self::hash_slot(key, *mask);
                loop {
                    let k = keys[slot];
                    if k == key {
                        return true;
                    }
                    if k == Self::EMPTY {
                        return false;
                    }
                    slot = (slot + 1) & *mask;
                }
            }
            Self::Dense { present, .. } => {
                let idx = key as usize;
                (present[idx >> 3] & (1u8 << (idx & 7))) != 0
            }
        }
    }

    #[inline(always)]
    fn get(&self, key: u32) -> Option<[u8; 3]> {
        match self {
            Self::Sparse { keys, vals, mask } => {
                let mut slot = Self::hash_slot(key, *mask);
                loop {
                    let k = keys[slot];
                    if k == key {
                        return Some(vals[slot]);
                    }
                    if k == Self::EMPTY {
                        return None;
                    }
                    slot = (slot + 1) & *mask;
                }
            }
            Self::Dense { vals, present } => {
                let idx = key as usize;
                if (present[idx >> 3] & (1u8 << (idx & 7))) != 0 {
                    Some(vals[idx])
                } else {
                    None
                }
            }
        }
    }

    #[inline(always)]
    fn insert_if_absent(&mut self, key: u32, rgb: [u8; 3]) -> bool {
        match self {
            Self::Sparse { keys, vals, mask } => {
                let mut slot = Self::hash_slot(key, *mask);
                loop {
                    let k = keys[slot];
                    if k == key {
                        return false;
                    }
                    if k == Self::EMPTY {
                        keys[slot] = key;
                        vals[slot] = rgb;
                        return true;
                    }
                    slot = (slot + 1) & *mask;
                }
            }
            Self::Dense { vals, present } => {
                let idx = key as usize;
                let byte = idx >> 3;
                let bit = 1u8 << (idx & 7);
                if (present[byte] & bit) != 0 {
                    false
                } else {
                    present[byte] |= bit;
                    vals[idx] = rgb;
                    true
                }
            }
        }
    }
}

#[inline(always)]
fn record_band_node(
    ni_u32: u32,
    band_nodes: &mut Vec<u32>,
    dense_band: &mut bool,
    dense_threshold: usize,
) {
    if !*dense_band {
        if band_nodes.len() >= dense_threshold {
            *dense_band = true;
            *band_nodes = Vec::new();
        } else {
            band_nodes.push(ni_u32);
        }
    }
}

#[inline(always)]
fn for_each_band_node(band_nodes: Option<&[u32]>, state: &[u8], mut f: impl FnMut(u32)) {
    if let Some(nodes) = band_nodes {
        for &idx_u32 in nodes {
            f(idx_u32);
        }
    } else {
        for (i, &st) in state.iter().enumerate() {
            if is_band_or_wall(st) {
                f(i as u32);
            }
        }
    }
}

#[inline(always)]
#[allow(clippy::too_many_arguments)]
fn seed_band_pixel(
    ni: usize,
    nx: usize,
    ny: usize,
    coarse_alpha: &[u8],
    shield: &AiToneShield,
    state: &mut [u8],
    cur_front: &mut Vec<u32>,
    band_nodes: &mut Vec<u32>,
    dense_band: &mut bool,
    dense_threshold: usize,
) {
    if state[ni] != STATE_FG {
        return;
    }
    if shield.locks_solid_fg(nx, ny, coarse_alpha[ni]) {
        return;
    }
    state[ni] = 1;
    let ni_u32 = ni as u32;
    cur_front.push(ni_u32);
    record_band_node(ni_u32, band_nodes, dense_band, dense_threshold);
}

#[inline(always)]
fn is_solid_wall_pixel(px: [u8; 4], unmix: &UnmixContext, bg_i32: [i32; 3]) -> bool {
    let d2 = rgb_dist_sq_i32(px[0], px[1], px[2], bg_i32);
    if d2 >= 130 * 130 || (px[0] <= 18 && px[1] <= 18 && px[2] <= 22) {
        unmix.alpha_unmix_u8(px[0], px[1], px[2]) >= SOLID_WALL_ALPHA_THRESH
    } else {
        false
    }
}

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

#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn seed_phase4c_medial_ridge(
    band_nodes: Option<&[u32]>,
    width: usize,
    height: usize,
    state: &[u8],
    pixels: &[[u8; 4]],
    band_cores: &mut BandCoreMap,
    bg_i32: [i32; 3],
    unmix: &UnmixContext,
    is_neutral_bg: bool,
    enforce_chroma_guard: bool,
    pastel_chroma_u8: u8,
    pastel_dist_sq: i32,
    cur_front: &mut Vec<u32>,
) {
    let dark_neutral_chroma = pastel_chroma_u8.min(18);
    for_each_band_node(band_nodes, state, |idx_u32| {
        let idx = idx_u32 as usize;
        let st = state[idx];
        if is_wall_state(st) || band_cores.contains(idx_u32) {
            return;
        }
        // Half-pixel Euclidean units: `2` == 4-adjacent `1.0 px`, `3` == diagonal `sqrt(2) = 1.414 px`
        // Require `cur_half >= 3` (strictly not 4-adjacent to `STATE_BG`, matching Manhattan `>= 2`).
        let cur_half = band_step_of(st);
        if cur_half < 3 {
            return;
        }
        let p = pixels[idx];
        let d2 = rgb_dist_sq_i32(p[0], p[1], p[2], bg_i32);
        let chroma = rgb_chroma_u8(p[0], p[1], p[2]);
        let a_unmix = unmix.alpha_unmix_u8(p[0], p[1], p[2]);

        let distinct_chroma = (enforce_chroma_guard
            && (chroma > pastel_chroma_u8
                || (chroma >= 10 && oklab_chroma_u8(p[0], p[1], p[2]) >= 0.028))
            && d2 >= 400)
            || (is_neutral_bg && chroma > dark_neutral_chroma && d2 >= pastel_dist_sq);
        let strong_neutral_contrast = d2 >= pastel_dist_sq && a_unmix >= 0.17;
        if !(strong_neutral_contrast || distinct_chroma) {
            return;
        }

        let y = idx / width;
        let x = idx - y * width;
        let mut max_nb_d2 = d2;
        let mut nb_allows_ridge = |ni: usize| -> bool {
            let nst = state[ni];
            if nst == STATE_FG
                || nst == STATE_BG
                || is_wall_state(nst)
                || band_step_of(nst) > cur_half
            {
                return false;
            }
            let np = pixels[ni];
            let nd2 = rgb_dist_sq_i32(np[0], np[1], np[2], bg_i32);
            if nd2 > max_nb_d2 {
                max_nb_d2 = nd2;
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
            cur_front.push(idx_u32);
        }
    });
}

#[inline(never)]
fn propagate_band_cores(
    width: usize,
    height: usize,
    state: &[u8],
    band_cores: &mut BandCoreMap,
    max_core_prop: u8,
    cur_front: &mut Vec<u32>,
    next_front: &mut Vec<u32>,
) {
    for step in 1..max_core_prop {
        if cur_front.is_empty() {
            break;
        }
        let push_next = step + 1 < max_core_prop;
        for &idx_u32 in cur_front.iter() {
            let Some(rgb) = band_cores.get(idx_u32) else {
                continue;
            };
            let idx = idx_u32 as usize;
            let y = idx / width;
            let x = idx - y * width;

            let mut expand = |ni: usize| {
                let ni_u32 = ni as u32;
                if is_band_or_wall(state[ni])
                    && band_cores.insert_if_absent(ni_u32, rgb)
                    && push_next
                {
                    next_front.push(ni_u32);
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
        cur_front.clear();
        std::mem::swap(cur_front, next_front);
    }
}

#[inline(always)]
fn rgb_luma_f32(p: [u8; 4]) -> f32 {
    0.299 * f32::from(p[0]) + 0.587 * f32::from(p[1]) + 0.114 * f32::from(p[2])
}

/// Narrow-Band JPEG 4:2:0 Luma-Guided Chroma Re-Snapping (U4):
/// Inspects only outer band pixels (`d <= 2`) whose luminance still sits close to the backdrop
/// (`|Y - Y_bg| <= 24`) yet carries elevated chroma (`chroma > bg_chroma + 10`) directly next to
/// a high-contrast saturated stroke (`|dY| >= 35 && chroma >= 50`). Re-estimates `(Cb, Cr)` from
/// the 5x5 neighborhood weighted by full-resolution luma similarity `exp(-dY^2 / (2 * 8^2))`,
/// snapping pink/cyan 4:2:0 chroma bleed back onto clean neutral background before unmixing.
#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn collect_jpeg_420_chroma_resnaps(
    band_nodes: Option<&[u32]>,
    width: usize,
    height: usize,
    state: &[u8],
    pixels: &[[u8; 4]],
    bg: [f32; 3],
    bg_field: Option<&StudioBgField>,
    bg_chroma_u8: u8,
) -> Vec<(u32, [u8; 3])> {
    let mut fixes: Vec<(u32, [u8; 3])> = Vec::new();
    let chroma_trigger = bg_chroma_u8.saturating_add(10);
    let bg_luma_const = 0.299 * bg[0] + 0.587 * bg[1] + 0.114 * bg[2];
    // He, Sun & Tang (TPAMI 2013) Luma-Guided Linear Regression regularization (`eps = 16.0` on 0..255).
    // Replaces Gaussian bilateral weights (0 `exp()` calls, patent-clean, exact affine chroma recovery).
    const GUIDED_LUMA_EPS: f32 = 16.0;

    for_each_band_node(band_nodes, state, |idx_u32| {
        let i = idx_u32 as usize;
        let st = state[i];
        // Half-pixel Euclidean units: `4` == `2.0 px`
        if is_wall_state(st) || band_step_of(st) > 4 {
            return;
        }
        let p = pixels[i];
        let px_chroma = rgb_chroma_u8(p[0], p[1], p[2]);
        if px_chroma <= chroma_trigger {
            return;
        }

        let y = i / width;
        let x = i - y * width;
        let y_bg = if let Some(field) = bg_field {
            let b = field.eval(x, y);
            0.299 * b[0] + 0.587 * b[1] + 0.114 * b[2]
        } else {
            bg_luma_const
        };
        let y_p = rgb_luma_f32(p);
        if (y_p - y_bg).abs() > 28.0 {
            return;
        }

        let y0 = y.saturating_sub(2);
        let y1 = (y + 2).min(height - 1);
        let x0 = x.saturating_sub(2);
        let x1 = (x + 2).min(width - 1);

        let mut saw_saturated_stroke = false;
        let mut clean_same_luma_cnt = 0u32;
        let mut clean_y_sum = 0.0f32;
        let mut sum_y = 0.0f32;
        let mut sum_y2 = 0.0f32;
        let mut sum_cb = 0.0f32;
        let mut sum_cr = 0.0f32;
        let mut sum_ycb = 0.0f32;
        let mut sum_ycr = 0.0f32;
        let mut cnt = 0.0f32;

        for ny in y0..=y1 {
            let nrow = ny * width;
            for nx in x0..=x1 {
                if nx == x && ny == y {
                    continue;
                }
                let np = pixels[nrow + nx];
                let y_n = rgb_luma_f32(np);
                let dy = y_n - y_p;
                let n_chroma = rgb_chroma_u8(np[0], np[1], np[2]);
                if dy.abs() >= 35.0 && n_chroma >= 50 {
                    saw_saturated_stroke = true;
                }
                if dy.abs() <= 28.0 && n_chroma.saturating_add(6) < px_chroma {
                    clean_same_luma_cnt += 1;
                    clean_y_sum += y_n;
                }
                let rf = f32::from(np[0]);
                let gf = f32::from(np[1]);
                let bf = f32::from(np[2]);
                let cb = -0.168736 * rf - 0.331264 * gf + 0.5 * bf;
                let cr = 0.5 * rf - 0.418688 * gf - 0.081312 * bf;
                sum_y += y_n;
                sum_y2 += y_n * y_n;
                sum_cb += cb;
                sum_cr += cr;
                sum_ycb += y_n * cb;
                sum_ycr += y_n * cr;
                cnt += 1.0;
            }
        }

        if saw_saturated_stroke && clean_same_luma_cnt >= 2 && cnt >= 6.0 {
            let inv_cnt = 1.0 / cnt;
            let mu_y = sum_y * inv_cnt;
            let var_y = (sum_y2 * inv_cnt - mu_y * mu_y).max(0.0);
            let mu_cb = sum_cb * inv_cnt;
            let mu_cr = sum_cr * inv_cnt;
            let cov_cb = sum_ycb * inv_cnt - mu_y * mu_cb;
            let cov_cr = sum_ycr * inv_cnt - mu_y * mu_cr;
            let inv_var = 1.0 / (var_y + GUIDED_LUMA_EPS);
            let a_cb = cov_cb * inv_var;
            let b_cb = mu_cb - a_cb * mu_y;
            let a_cr = cov_cr * inv_var;
            let b_cr = mu_cr - a_cr * mu_y;

            // Account for RGB 255-clipping on white backdrops (where +Cr clips R at 255 and pulls
            // reconstructed Y below 255 even though the true pre-bleed background luma was 255).
            let max_ch = p[0].max(p[1]).max(p[2]);
            let min_ch = p[0].min(p[1]).min(p[2]);
            let y_use = if (max_ch >= 253 && y_bg >= 245.0) || (min_ch <= 2 && y_bg <= 36.0) {
                clean_y_sum / clean_same_luma_cnt as f32
            } else {
                y_p
            };
            let cb_fix = a_cb * y_use + b_cb;
            let cr_fix = a_cr * y_use + b_cr;
            let r_fix = (y_use + 1.402 * cr_fix).round().clamp(0.0, 255.0) as u8;
            let g_fix = (y_use - 0.344136 * cb_fix - 0.714136 * cr_fix)
                .round()
                .clamp(0.0, 255.0) as u8;
            let b_fix = (y_use + 1.772 * cb_fix).round().clamp(0.0, 255.0) as u8;
            if rgb_chroma_u8(r_fix, g_fix, b_fix) < px_chroma {
                fixes.push((idx_u32, [r_fix, g_fix, b_fix]));
            }
        }
    });

    fixes
}

/// Narrow-Band Alvarez-Mazorra (`u_eta_eta`) + Rouy-Tourin Monotone Upwind Shock Filter (M8):
/// Collapses blurred 3-5px AI-upscaler / Lanczos ramps down to crisp 1-2px anti-aliased edges
/// while strictly obeying the 2D Discrete Maximum Principle (`dt = 0.42 <= sqrt(2)/2 = 0.7071`),
/// preserving sharp star tips/corners (`u_eta_eta == 0` on cones), skipping already-crisp 1px edges,
/// `STATE_RIDGE_BIT` thin strokes, and `AiToneShield` soft regions.
/// Runs strictly on sparse `band_nodes` (`O(band)` RAM, `< 2 ms` at 4K).
#[inline(never)]
#[allow(clippy::too_many_arguments)]
pub(super) fn apply_narrow_band_shock_filter_in_place(
    nodes: &[u32],
    width: usize,
    height: usize,
    state: &[u8],
    coarse_alpha: &[u8],
    shield: &AiToneShield,
    out_alpha: &mut [u8],
    out_px: &mut [[u8; 4]],
    steps: u8,
) {
    if steps == 0 || nodes.is_empty() || width < 5 || height < 5 {
        return;
    }
    const DT: f32 = 0.42; // strictly inside proven 2D Rouy-Tourin CFL limit sqrt(2)/2 = 0.707107
    const INV_255: f32 = 1.0 / 255.0;
    const SIGN_DEADZONE: f32 = 0.008;

    let shield_active = shield.is_active();
    let mut updates: Vec<(u32, u8)> = Vec::with_capacity(nodes.len() / 2);

    for _ in 0..steps {
        updates.clear();
        for &idx_u32 in nodes {
            let i = idx_u32 as usize;
            let a_c = out_alpha[i];
            if a_c == 0 || a_c == 255 {
                continue;
            }
            let st = state[i];
            if (st & STATE_RIDGE_BIT) != 0 {
                continue;
            }
            let y = i / width;
            let x = i - y * width;
            if x < 2 || x + 2 >= width || y < 2 || y + 2 >= height {
                continue;
            }
            if shield_active && coarse_alpha[i] >= 120 && shield.in_dilated_zone(x, y) {
                continue;
            }

            let al = out_alpha[i - 1];
            let ar = out_alpha[i + 1];
            let au = out_alpha[i - width];
            let ad = out_alpha[i + width];

            // Already-crisp 1px anti-aliased edge (touches BOTH 0 and >=250): keep 100% untouched!
            let touches_zero = al == 0 || ar == 0 || au == 0 || ad == 0;
            let touches_solid = al >= 250 || ar >= 250 || au >= 250 || ad >= 250;
            if touches_zero && touches_solid {
                continue;
            }

            // Separable 5x5 -> 3x3 Gaussian-smoothed stencil (`[1,2,1]/4` x `[1,2,1]/4`,
            // 25 reads instead of 81, bit-exact equivalent to 9 separate 3x3 smooth calls)
            let mut hx = [[0u32; 3]; 5];
            for (dy, h_row) in hx.iter_mut().enumerate() {
                let r = (y + dy - 2) * width + x - 2;
                let a0 = u32::from(out_alpha[r]);
                let a1 = u32::from(out_alpha[r + 1]);
                let a2 = u32::from(out_alpha[r + 2]);
                let a3 = u32::from(out_alpha[r + 3]);
                let a4 = u32::from(out_alpha[r + 4]);
                h_row[0] = a0 + 2 * a1 + a2;
                h_row[1] = a1 + 2 * a2 + a3;
                h_row[2] = a2 + 2 * a3 + a4;
            }
            const SCALE_V: f32 = INV_255 / 16.0;
            let vul = (hx[0][0] + 2 * hx[1][0] + hx[2][0]) as f32 * SCALE_V;
            let vu = (hx[0][1] + 2 * hx[1][1] + hx[2][1]) as f32 * SCALE_V;
            let vur = (hx[0][2] + 2 * hx[1][2] + hx[2][2]) as f32 * SCALE_V;
            let vl = (hx[1][0] + 2 * hx[2][0] + hx[3][0]) as f32 * SCALE_V;
            let vc = (hx[1][1] + 2 * hx[2][1] + hx[3][1]) as f32 * SCALE_V;
            let vr = (hx[1][2] + 2 * hx[2][2] + hx[3][2]) as f32 * SCALE_V;
            let vdl = (hx[2][0] + 2 * hx[3][0] + hx[4][0]) as f32 * SCALE_V;
            let vd = (hx[2][1] + 2 * hx[3][1] + hx[4][1]) as f32 * SCALE_V;
            let vdr = (hx[2][2] + 2 * hx[3][2] + hx[4][2]) as f32 * SCALE_V;

            let vx = 0.5 * (vr - vl);
            let vy = 0.5 * (vd - vu);
            let g2 = vx * vx + vy * vy;
            if g2 <= 1e-6 {
                continue;
            }
            let vxx = vr - 2.0 * vc + vl;
            let vyy = vd - 2.0 * vc + vu;
            let vxy = 0.25 * (vdr - vdl - vur + vul);
            let u_ee = (vx * vx * vxx + 2.0 * vx * vy * vxy + vy * vy * vyy) / g2;

            if u_ee.abs() <= SIGN_DEADZONE {
                continue;
            }

            let uc = f32::from(a_c) * INV_255;
            let ul = f32::from(al) * INV_255;
            let ur = f32::from(ar) * INV_255;
            let uu = f32::from(au) * INV_255;
            let ud = f32::from(ad) * INV_255;

            let dx_m = uc - ul;
            let dx_p = ur - uc;
            let dy_m = uc - uu;
            let dy_p = ud - uc;

            let u_next = if u_ee > 0.0 {
                let gx = dx_m.max(-dx_p).max(0.0);
                let gy = dy_m.max(-dy_p).max(0.0);
                uc - DT * (gx * gx + gy * gy).sqrt()
            } else {
                let gx = (-dx_m).max(dx_p).max(0.0);
                let gy = (-dy_m).max(dy_p).max(0.0);
                uc + DT * (gx * gx + gy * gy).sqrt()
            };

            let loc_min = a_c.min(al).min(ar).min(au).min(ad);
            let loc_max = a_c.max(al).max(ar).max(au).max(ad);
            let a_new = ((u_next * 255.0 + 0.5).floor() as i32)
                .clamp(i32::from(loc_min), i32::from(loc_max)) as u8;
            if a_new != a_c {
                updates.push((idx_u32, a_new));
            }
        }

        if updates.is_empty() {
            break;
        }
        for &(idx_u32, a_new) in &updates {
            let i = idx_u32 as usize;
            out_alpha[i] = a_new;
            if a_new == 0 {
                out_px[i] = [0, 0, 0, 0];
            } else {
                out_px[i][3] = a_new;
            }
        }
    }
}

/// Marks 1-2px continuous stroke ridges via `STATE_RIDGE_BIT` (bit 6, zero extra RAM) strictly
/// before Phase 5 in-place mutation so `Strong`/`Tight` `choke_steps` never thin or break 1-2px
/// continuous lines while monotonic outer halo ramps and isolated 1x1 dots remain fully choked.
#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn mark_four_axis_stroke_ridges(
    band_nodes: Option<&[u32]>,
    width: usize,
    height: usize,
    state: &mut [u8],
    pixels: &[[u8; 4]],
    bg_i32: [i32; 3],
    bg_field: Option<&StudioBgField>,
    min_ridge_d2: i32,
) {
    if width < 3 || height < 3 {
        return;
    }
    const AXES: [(isize, isize); 4] = [(1, 0), (0, 1), (1, 1), (1, -1)];
    let perp_min_d2 = min_ridge_d2 / 2;

    let dist_sq_at = |x: usize, y: usize| -> i32 {
        let p = pixels[y * width + x];
        let b = bg_field.map_or(bg_i32, |f| f.eval_i32(x, y));
        rgb_dist_sq_i32(p[0], p[1], p[2], b)
    };

    let check_and_mark = |idx: usize, st_val: u8| -> Option<u8> {
        if is_wall_state(st_val) || band_step_of(st_val) == 0 {
            return None;
        }
        let y = idx / width;
        let x = idx - y * width;
        if x == 0 || x + 1 >= width || y == 0 || y + 1 >= height {
            return None;
        }
        let d2 = dist_sq_at(x, y);
        if d2 < min_ridge_d2 {
            return None;
        }
        let xi = x as isize;
        let yi = y as isize;
        for (ux, uy) in AXES {
            let d_prev = dist_sq_at((xi - ux) as usize, (yi - uy) as usize);
            let d_next = dist_sq_at((xi + ux) as usize, (yi + uy) as usize);
            if d_prev + 120 < d2 && d_next + 120 < d2 {
                // Require continuity along perpendicular axis so isolated 1x1 noise dots are NOT protected
                let px1 = (xi - uy) as usize;
                let py1 = (yi + ux) as usize;
                let px2 = (xi + uy) as usize;
                let py2 = (yi - ux) as usize;
                if dist_sq_at(px1, py1) >= perp_min_d2 || dist_sq_at(px2, py2) >= perp_min_d2 {
                    return Some(st_val | STATE_RIDGE_BIT);
                }
            }
        }
        None
    };

    if let Some(nodes) = band_nodes {
        for &idx_u32 in nodes {
            let i = idx_u32 as usize;
            if let Some(marked) = check_and_mark(i, state[i]) {
                state[i] = marked;
            }
        }
    } else {
        for (i, st_cell) in state.iter_mut().enumerate() {
            let st = *st_cell;
            if is_band_or_wall(st) {
                if let Some(marked) = check_and_mark(i, st) {
                    *st_cell = marked;
                }
            }
        }
    }
}

/// Closed-form $2\times 2$ Gram solver for 3-Color Simplex Junction Unmixing (M1):
/// Solves `min ||a1 * (F1 - B) + a2 * (F2 - B) - (S - B)||^2` over the probability simplex
/// `Delta = {a1 >= 0, a2 >= 0, a1 + a2 <= 1}` with exact triangle-boundary projection and
/// dimensionless collinearity guard (`det(G) = ||u x v||^2 > 2e-3 * ||u||^2 * ||v||^2`).
///
/// Guarantees recovered `F_mix = (a1 * F1 + a2 * F2) / (a1 + a2)` lies strictly inside segment
/// `F1 -- F2` (making complementary hue explosions like cyan halos on vivid orange BG impossible).
/// Avoids `f32::mul_add` for cross-architecture determinism (`x86_64` vs `ARM64` vs `wasm32`).
#[inline]
pub(super) fn solve_three_color_simplex(
    s: [f32; 3],
    b: [f32; 3],
    f1: [f32; 3],
    f2: [f32; 3],
) -> Option<(f32, [u8; 3], f32)> {
    let u0 = f1[0] - b[0];
    let u1 = f1[1] - b[1];
    let u2 = f1[2] - b[2];
    let v0 = f2[0] - b[0];
    let v1 = f2[1] - b[1];
    let v2 = f2[2] - b[2];

    let uu = u0 * u0 + u1 * u1 + u2 * u2;
    let vv = v0 * v0 + v1 * v1 + v2 * v2;
    if uu < TWO_COLOR_VEC_MIN_SQ || vv < TWO_COLOR_VEC_MIN_SQ {
        return None;
    }
    let uv = u0 * v0 + u1 * v1 + u2 * v2;
    let det = uu * vv - uv * uv;
    if det <= THREE_COLOR_COLLINEAR_MIN_SIN_SQ * uu * vv {
        return None;
    }

    let w0 = s[0] - b[0];
    let w1 = s[1] - b[1];
    let w2 = s[2] - b[2];
    let uw = u0 * w0 + u1 * w1 + u2 * w2;
    let vw = v0 * w0 + v1 * w1 + v2 * w2;

    let inv_det = 1.0 / det;
    let a1_raw = (vv * uw - uv * vw) * inv_det;
    let a2_raw = (uu * vw - uv * uw) * inv_det;

    let eval_res = |c1: f32, c2: f32| -> f32 {
        let r0 = c1 * u0 + c2 * v0 - w0;
        let r1 = c1 * u1 + c2 * v1 - w1;
        let r2 = c1 * u2 + c2 * v2 - w2;
        r0 * r0 + r1 * r1 + r2 * r2
    };

    let (a1, a2, res_sq) = if a1_raw >= 0.0 && a2_raw >= 0.0 && a1_raw + a2_raw <= 1.0 {
        (a1_raw, a2_raw, eval_res(a1_raw, a2_raw))
    } else {
        // Project onto the 3 boundary segments of simplex triangle Delta and pick lowest residual:
        // Edge 1: a2 = 0, a1 in [0, 1]
        let t1 = (uw / uu).clamp(0.0, 1.0);
        let mut best_a1 = t1;
        let mut best_a2 = 0.0f32;
        let mut best_res = eval_res(t1, 0.0);

        // Edge 2: a1 = 0, a2 in [0, 1]
        let t2 = (vw / vv).clamp(0.0, 1.0);
        let r2 = eval_res(0.0, t2);
        if r2 < best_res {
            best_a1 = 0.0;
            best_a2 = t2;
            best_res = r2;
        }

        // Edge 3 (opaque interior transition between F1 and F2): a1 + a2 = 1
        let d0 = f1[0] - f2[0];
        let d1 = f1[1] - f2[1];
        let d2 = f1[2] - f2[2];
        let dd = d0 * d0 + d1 * d1 + d2 * d2;
        if dd > 1e-4 {
            let sf0 = s[0] - f2[0];
            let sf1 = s[1] - f2[1];
            let sf2 = s[2] - f2[2];
            let t3 = ((sf0 * d0 + sf1 * d1 + sf2 * d2) / dd).clamp(0.0, 1.0);
            let r3 = eval_res(t3, 1.0 - t3);
            if r3 < best_res {
                best_a1 = t3;
                best_a2 = 1.0 - t3;
                best_res = r3;
            }
        }
        (best_a1, best_a2, best_res)
    };

    let a_tot = (a1 + a2).clamp(0.0, 1.0);
    let f_mix = if a_tot > 1e-4 {
        let inv_a = 1.0 / a_tot;
        [
            ((a1 * f1[0] + a2 * f2[0]) * inv_a).clamp(0.0, 255.0).round() as u8,
            ((a1 * f1[1] + a2 * f2[1]) * inv_a).clamp(0.0, 255.0).round() as u8,
            ((a1 * f1[2] + a2 * f2[2]) * inv_a).clamp(0.0, 255.0).round() as u8,
        ]
    } else {
        [
            f1[0].clamp(0.0, 255.0).round() as u8,
            f1[1].clamp(0.0, 255.0).round() as u8,
            f1[2].clamp(0.0, 255.0).round() as u8,
        ]
    };

    Some((a_tot, f_mix, res_sq))
}

#[derive(Clone, Copy)]
struct ThreeColorSolution {
    alpha: f32,
    rgb: [u8; 3],
    res_sq: f32,
}

#[derive(Clone, Copy)]
struct ThreeColorProbeResult {
    best: Option<ThreeColorSolution>,
    best_f2: Option<[u8; 3]>,
    env_lo: [u8; 3],
    env_hi: [u8; 3],
}

/// Searches a compact resolution-scaled 16-point compass neighborhood around `(x, y)` inside
/// `BandCoreMap` and immutable `STATE_FG` pixels to:
/// 1. Find the best distinct second foreground core `F2` solving 3-color simplex unmixing, and
/// 2. Build the local foreground color extrema `[env_lo, env_hi]` for Dual-Extrema Convex-Hull
///    clamping of the algebraic unmix fallback.
#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn probe_three_color_and_extrema(
    x: usize,
    y: usize,
    width: usize,
    height: usize,
    state: &[u8],
    out_px: &[[u8; 4]],
    band_cores: &BandCoreMap,
    s_rgb: [u8; 3],
    bg_xy: [f32; 3],
    bg_xy_i32: [i32; 3],
    f1_rgb: [u8; 3],
    scale: f32,
) -> ThreeColorProbeResult {
    let mut env_lo = [
        f1_rgb[0].min(s_rgb[0]),
        f1_rgb[1].min(s_rgb[1]),
        f1_rgb[2].min(s_rgb[2]),
    ];
    let mut env_hi = [
        f1_rgb[0].max(s_rgb[0]),
        f1_rgb[1].max(s_rgb[1]),
        f1_rgb[2].max(s_rgb[2]),
    ];

    let r_far = (2.0 * scale.clamp(1.0, 3.0)).round() as isize;
    let r_diag = ((r_far * 2) / 3).max(2);
    let offsets: [(isize, isize); 16] = [
        (-1, 0),
        (1, 0),
        (0, -1),
        (0, 1),
        (-1, -1),
        (1, -1),
        (-1, 1),
        (1, 1),
        (-r_far, 0),
        (r_far, 0),
        (0, -r_far),
        (0, r_far),
        (-r_diag, -r_diag),
        (r_diag, -r_diag),
        (-r_diag, r_diag),
        (r_diag, r_diag),
    ];

    let s_f = [f32::from(s_rgb[0]), f32::from(s_rgb[1]), f32::from(s_rgb[2])];
    let f1_f = [f32::from(f1_rgb[0]), f32::from(f1_rgb[1]), f32::from(f1_rgb[2])];
    let f1_i32 = [i32::from(f1_rgb[0]), i32::from(f1_rgb[1]), i32::from(f1_rgb[2])];

    let xi = x as isize;
    let yi = y as isize;
    let w_i = width as isize;
    let h_i = height as isize;

    let mut best: Option<ThreeColorSolution> = None;
    let mut best_f2: Option<[u8; 3]> = None;
    let mut last_tested = f1_rgb;

    for (dx, dy) in offsets {
        let nx = xi + dx;
        let ny = yi + dy;
        if nx < 0 || nx >= w_i || ny < 0 || ny >= h_i {
            continue;
        }
        let ni = ny as usize * width + nx as usize;
        let nst = state[ni];
        let cand_opt = if nst == STATE_FG {
            let p = out_px[ni];
            if rgb_dist_sq_i32(p[0], p[1], p[2], bg_xy_i32) >= 400 {
                Some([p[0], p[1], p[2]])
            } else {
                None
            }
        } else if is_band_or_wall(nst) {
            band_cores.get(ni as u32)
        } else {
            None
        };

        let Some(cand) = cand_opt else {
            continue;
        };

        env_lo[0] = env_lo[0].min(cand[0]);
        env_lo[1] = env_lo[1].min(cand[1]);
        env_lo[2] = env_lo[2].min(cand[2]);
        env_hi[0] = env_hi[0].max(cand[0]);
        env_hi[1] = env_hi[1].max(cand[1]);
        env_hi[2] = env_hi[2].max(cand[2]);

        if cand == last_tested {
            continue;
        }
        if rgb_dist_sq_i32(cand[0], cand[1], cand[2], f1_i32) < THREE_COLOR_F2_MIN_DIFF_SQ {
            continue;
        }
        last_tested = cand;

        let cand_f = [f32::from(cand[0]), f32::from(cand[1]), f32::from(cand[2])];
        if let Some((alpha, rgb, res_sq)) = solve_three_color_simplex(s_f, bg_xy, f1_f, cand_f) {
            if best.is_none_or(|b| res_sq < b.res_sq) {
                best = Some(ThreeColorSolution { alpha, rgb, res_sq });
                best_f2 = Some(cand);
                if res_sq <= 64.0 {
                    break;
                }
            }
        }
    }

    ThreeColorProbeResult {
        best,
        best_f2,
        env_lo,
        env_hi,
    }
}

/// Runs Phases 3–6 (Narrow-Band BFS, Isotropic Meijster Half-Pixel EDT, Deep-Core & Ridge RGB
/// Discovery, In-Place 2-Color + 3-Color Simplex Unmixing with Dual-Extrema Clamping, and Outer
/// Boundary Halo-Dust Cleanup) directly on `rgba`.
#[allow(clippy::too_many_arguments)]
pub(super) fn run_narrow_band_unmix_in_place(
    rgba: &mut [u8],
    coarse_alpha: &[u8],
    shield: &AiToneShield,
    width: usize,
    height: usize,
    state: &mut [u8],
    mut edt_buf: Vec<u8>,
    bg_spans: Vec<(u32, u32, u32, u8)>,
    interior_bg_pixels: Vec<u32>,
    bg: [f32; 3],
    bg_i32: [i32; 3],
    bg_field: Option<&StudioBgField>,
    unmix: UnmixContext,
    preset: SolidPresetParams,
    scale: f32,
    tight_bg_tol: f32,
    enforce_chroma_guard: bool,
    pastel_chroma_u8: u8,
) -> Vec<u8> {
    let Some(n) = width.checked_mul(height) else {
        return coarse_alpha.to_vec();
    };
    let Some(expected_rgba) = n.checked_mul(4) else {
        return coarse_alpha.to_vec();
    };
    if n == 0 || rgba.len() != expected_rgba || coarse_alpha.len() != n || state.len() != n {
        return coarse_alpha.to_vec();
    }
    let state = &mut state[..n];
    let coarse_alpha = &coarse_alpha[..n];
    let pixels: &[[u8; 4]] = bytemuck::cast_slice(rgba);

    let dense_threshold = n / 8;
    let mut dense_band = false;
    let front_cap = (width.saturating_add(height))
        .saturating_mul(4)
        .min(n)
        .min(65_536);
    let mut cur_front: Vec<u32> = Vec::with_capacity(front_cap);
    let mut next_front: Vec<u32> = Vec::with_capacity(front_cap);
    let mut band_nodes: Vec<u32> = Vec::with_capacity(
        (width.saturating_add(height))
            .saturating_mul(16)
            .min(dense_threshold.saturating_add(1))
            .min(65_536),
    );

    // Phase 3: Seed Wall-Stopped Narrow-Band Multi-Source BFS from BG span perimeters & interior holes
    for &(y_u32, xl_u32, xr_u32, flags) in &bg_spans {
        let y = y_u32 as usize;
        let xl = xl_u32 as usize;
        let xr = xr_u32 as usize;
        let row = y * width;

        if (flags & 1) != 0 {
            seed_band_pixel(
                row + xl - 1,
                xl - 1,
                y,
                coarse_alpha,
                shield,
                state,
                &mut cur_front,
                &mut band_nodes,
                &mut dense_band,
                dense_threshold,
            );
        }
        if (flags & 2) != 0 {
            seed_band_pixel(
                row + xr + 1,
                xr + 1,
                y,
                coarse_alpha,
                shield,
                state,
                &mut cur_front,
                &mut band_nodes,
                &mut dense_band,
                dense_threshold,
            );
        }
        if (flags & 4) != 0 {
            let up_y = y - 1;
            let up_row = row - width;
            for x in xl..=xr {
                if state[up_row + x] == STATE_FG {
                    seed_band_pixel(
                        up_row + x,
                        x,
                        up_y,
                        coarse_alpha,
                        shield,
                        state,
                        &mut cur_front,
                        &mut band_nodes,
                        &mut dense_band,
                        dense_threshold,
                    );
                }
            }
        }
        if (flags & 8) != 0 {
            let dn_y = y + 1;
            let dn_row = row + width;
            for x in xl..=xr {
                if state[dn_row + x] == STATE_FG {
                    seed_band_pixel(
                        dn_row + x,
                        x,
                        dn_y,
                        coarse_alpha,
                        shield,
                        state,
                        &mut cur_front,
                        &mut band_nodes,
                        &mut dense_band,
                        dense_threshold,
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
                x,
                y - 1,
                coarse_alpha,
                shield,
                state,
                &mut cur_front,
                &mut band_nodes,
                &mut dense_band,
                dense_threshold,
            );
        }
        if y + 1 < height {
            seed_band_pixel(
                idx + width,
                x,
                y + 1,
                coarse_alpha,
                shield,
                state,
                &mut cur_front,
                &mut band_nodes,
                &mut dense_band,
                dense_threshold,
            );
        }
        if x > 0 {
            seed_band_pixel(
                idx - 1,
                x - 1,
                y,
                coarse_alpha,
                shield,
                state,
                &mut cur_front,
                &mut band_nodes,
                &mut dense_band,
                dense_threshold,
            );
        }
        if x + 1 < width {
            seed_band_pixel(
                idx + 1,
                x + 1,
                y,
                coarse_alpha,
                shield,
                state,
                &mut cur_front,
                &mut band_nodes,
                &mut dense_band,
                dense_threshold,
            );
        }
    }
    drop(interior_bg_pixels);

    let band_px = ((4.5 * scale).ceil() as u8)
        .saturating_add(preset.choke_steps)
        .min(STATE_BAND_BFS_MAX);

    for cur_step in 1..band_px {
        if cur_front.is_empty() {
            break;
        }
        let nd = cur_step + 1;
        let push_next = nd < band_px;
        for &idx_u32 in &cur_front {
            let idx = idx_u32 as usize;
            let y = idx / width;
            let x = idx - y * width;

            let mut try_visit = |ni: usize, nx: usize, ny: usize| {
                if state[ni] == STATE_FG {
                    if shield.locks_solid_fg(nx, ny, coarse_alpha[ni]) {
                        return;
                    }
                    let px = pixels[ni];
                    let ni_u32 = ni as u32;
                    if nd >= 2 && is_solid_wall_pixel(px, &unmix, bg_i32) {
                        state[ni] = STATE_WALL_BASE + nd;
                        record_band_node(ni_u32, &mut band_nodes, &mut dense_band, dense_threshold);
                    } else {
                        state[ni] = nd;
                        record_band_node(ni_u32, &mut band_nodes, &mut dense_band, dense_threshold);
                        if push_next {
                            next_front.push(ni_u32);
                        }
                    }
                }
            };

            if y > 0 {
                try_visit(idx - width, x, y - 1);
            }
            if y + 1 < height {
                try_visit(idx + width, x, y + 1);
            }
            if x > 0 {
                try_visit(idx - 1, x - 1, y);
            }
            if x + 1 < width {
                try_visit(idx + 1, x + 1, y);
            }
        }
        cur_front.clear();
        std::mem::swap(&mut cur_front, &mut next_front);
    }
    cur_front.clear();
    next_front.clear();

    // Phase 3b (M2): Overwrite Manhattan BFS steps in `state[i]` low 6 bits with exact isotropic
    // half-pixel Euclidean distance `1..=60` (`0.5..=30.0 px`).
    // - Sparse band (`!dense_band`, 99.9% of images): Dial-bucketed exact-vector EDT runs strictly
    //   on `band_nodes` (~1.5 ms at 4K, zero full-frame scan/allocation!) and immediately drops `edt_buf`.
    // - Dense band (`> n/8`, e.g. 36 MP intricate grid): bounded Meijster EDT reuses `edt_buf` and
    //   drops it BEFORE Phase 4 allocates `BandCoreMap` so 36 MP peak heap grows by +0.0 MB!
    if !dense_band {
        drop(edt_buf);
        compute_sparse_band_edt_half_px(&band_nodes, width, height, band_px, state);
    } else {
        compute_bounded_edt_half_px(state, width, height, band_px, &mut edt_buf);
        let max_half = band_px.saturating_mul(2).min(STATE_BAND_MAX);
        for (st_cell, &d_raw) in state.iter_mut().zip(edt_buf.iter()) {
            let st = *st_cell;
            if is_band_or_wall(st) {
                let d_half = d_raw.clamp(1, max_half);
                *st_cell = (st & STATE_WALL_BASE) | d_half;
            }
        }
        drop(edt_buf);
    }

    // Phase 4: Adaptive `BandCoreMap` (Sparse when `<= n / 8`, Dense `3.125 B/px` when intricate)
    let mut band_cores = if dense_band {
        BandCoreMap::dense(n)
    } else {
        BandCoreMap::sparse(band_nodes.len())
    };
    let band_nodes_opt = (!dense_band).then_some(band_nodes.as_slice());
    let max_core_prop = band_px.saturating_add(3);

    // Phase 4a: Seed from deep interior `STATE_FG` pixels distinct from BG (`dist >= 20`)
    for_each_band_node(band_nodes_opt, state, |idx_u32| {
        if band_cores.contains(idx_u32) {
            return;
        }
        let idx = idx_u32 as usize;
        let y = idx / width;
        let x = idx - y * width;

        let seed_opt = (y > 0)
            .then(|| deep_fg_seed_rgb(idx - width, state, pixels, bg_i32))
            .flatten()
            .or_else(|| {
                (y + 1 < height)
                    .then(|| deep_fg_seed_rgb(idx + width, state, pixels, bg_i32))
                    .flatten()
            })
            .or_else(|| {
                (x > 0)
                    .then(|| deep_fg_seed_rgb(idx - 1, state, pixels, bg_i32))
                    .flatten()
            })
            .or_else(|| {
                (x + 1 < width)
                    .then(|| deep_fg_seed_rgb(idx + 1, state, pixels, bg_i32))
                    .flatten()
            });

        if let Some(rgb) = seed_opt {
            band_cores.insert_if_absent(idx_u32, rgb);
            cur_front.push(idx_u32);
        }
    });

    // Phase 4b: Seed from solid ink walls (`STATE_WALL`) for thin strokes with no `STATE_FG` core
    for_each_band_node(band_nodes_opt, state, |idx_u32| {
        let idx = idx_u32 as usize;
        if is_wall_state(state[idx]) && !band_cores.contains(idx_u32) {
            let p = pixels[idx];
            let rgb = [p[0], p[1], p[2]];
            band_cores.insert_if_absent(idx_u32, rgb);
            cur_front.push(idx_u32);
        }
    });

    // Phase 4c: Seed Thin Pastel, Olive/Brown Botanical Stems & Soft-Color Medial-Axis Ridges
    // BEFORE `propagate_band_cores` so multi-source Voronoi propagation prevents bright adjacent
    // petals (e.g. white daisies) from bleeding `[250,250,250]` down darker connected stems.
    let bg_chroma_f = bg[0].max(bg[1]).max(bg[2]) - bg[0].min(bg[1]).min(bg[2]);
    let is_neutral_bg = bg_chroma_f <= 10.0;
    let pastel_dist_sq = ((tight_bg_tol * 1.6).max(26.0)).powi(2) as i32;
    seed_phase4c_medial_ridge(
        band_nodes_opt,
        width,
        height,
        state,
        pixels,
        &mut band_cores,
        bg_i32,
        &unmix,
        is_neutral_bg,
        enforce_chroma_guard,
        pastel_chroma_u8,
        pastel_dist_sq,
        &mut cur_front,
    );

    propagate_band_cores(
        width,
        height,
        state,
        &mut band_cores,
        max_core_prop,
        &mut cur_front,
        &mut next_front,
    );
    drop(cur_front);
    drop(next_front);

    // Phase 4d (U4): Collect Narrow-Band JPEG 4:2:0 Luma-Guided Chroma Re-Snaps & mark 4-axis
    // 1-2px continuous stroke ridges strictly BEFORE Phase 5 mutates `rgba` in-place.
    let bg_chroma_u8 = rgb_chroma_u8(
        bg[0].round().clamp(0.0, 255.0) as u8,
        bg[1].round().clamp(0.0, 255.0) as u8,
        bg[2].round().clamp(0.0, 255.0) as u8,
    );
    let chroma_fixes = collect_jpeg_420_chroma_resnaps(
        band_nodes_opt,
        width,
        height,
        state,
        pixels,
        bg,
        bg_field,
        bg_chroma_u8,
    );
    if preset.choke_steps > 0 {
        let min_ridge_d2 = ((tight_bg_tol * 1.5).max(24.0)).powi(2) as i32;
        mark_four_axis_stroke_ridges(
            band_nodes_opt,
            width,
            height,
            state,
            pixels,
            bg_i32,
            bg_field,
            min_ridge_d2,
        );
    }

    // Phase 4e (M5 + M7): Per-Image Adaptive Gamma (`\hat{\gamma} in {1.0, 2.2}`) & Beer-Lambert
    // Optical-Density Watercolor Wash Selection (`< 0.3 ms` on <= 512 strided band samples).
    let (use_linear_unmix, use_beer_lambert) = {
        let mut gamma_samples: Vec<([u8; 3], [f32; 3], [u8; 3])> = Vec::with_capacity(512);
        let stride = if let Some(nodes) = band_nodes_opt {
            (nodes.len() / 512).max(1)
        } else {
            (n / 4096).max(1)
        };
        let mut seen = 0usize;
        for_each_band_node(band_nodes_opt, state, |idx_u32| {
            if gamma_samples.len() >= 512 {
                return;
            }
            seen += 1;
            if !seen.is_multiple_of(stride) {
                return;
            }
            let Some(core_rgb) = band_cores.get(idx_u32) else {
                return;
            };
            let i = idx_u32 as usize;
            let p = pixels[i];
            let bg_xy = if let Some(field) = bg_field {
                let y = i / width;
                let x = i - y * width;
                field.eval(x, y)
            } else {
                bg
            };
            gamma_samples.push(([p[0], p[1], p[2]], bg_xy, core_rgb));
        });
        let use_bl = should_use_beer_lambert_from_samples(&gamma_samples);
        let use_lin = !use_bl && should_use_linear_light_from_samples(&gamma_samples);
        (use_lin, use_bl)
    };

    // Phase 5: In-place Finalization + Exact 2-Color Core-Guided Alpha Projection (`B(x,y) -> F_core`)
    let out_px: &mut [[u8; 4]] = bytemuck::cast_slice_mut(rgba);
    for (idx_u32, fixed_rgb) in chroma_fixes {
        let i = idx_u32 as usize;
        out_px[i][0] = fixed_rgb[0];
        out_px[i][1] = fixed_rgb[1];
        out_px[i][2] = fixed_rgb[2];
    }
    let mut out_alpha = vec![0u8; n];

    let is_unphased_checker = bg_field.is_some_and(StudioBgField::is_unphased_checkerboard);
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
                if !is_unphased_checker {
                    out_px[row + x0..row + x].fill([0, 0, 0, 0]);
                }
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
                    if px[3] != 255 {
                        px[3] = 255;
                    }
                }
            } else {
                x += 1;
            }
        }
    }

    let choke_f = f32::from(preset.choke_steps);
    let inner_start = (2.5 * scale).max(choke_f + 2.0);
    let inner_span = (f32::from(band_px) - inner_start).max(1.0);
    let inner_solid_dist_sq = ((tight_bg_tol * 3.0).max(52.0)).powi(2) as i32;
    let gibbs_max_step = (1.5 + 0.75 * scale).min(4.0);

    for_each_band_node(band_nodes_opt, state, |idx_u32| {
        let i = idx_u32 as usize;
        let [sr, sg, sb, _] = out_px[i];
        let core_opt = band_cores.get(idx_u32);
        let st_i = state[i];
        // Exact isotropic Euclidean distance (from Phase 3b Meijster EDT half-pixel encoding)
        let d_f = f32::from(band_step_of(st_i)) * 0.5;
        let is_stroke_ridge = (st_i & STATE_RIDGE_BIT) != 0;
        let ai_a = coarse_alpha[i];

        let (bg_xy, bg_xy_i32) = if let Some(field) = bg_field {
            let y = i / width;
            let x = i - y * width;
            let b = if is_unphased_checker {
                field.eval_checker_near_bg(x, y, width, height, state, out_px, STATE_BG)
            } else {
                field.eval(x, y)
            };
            (
                b,
                [b[0].round() as i32, b[1].round() as i32, b[2].round() as i32],
            )
        } else {
            (bg, bg_i32)
        };

        let eff_low_clip = (preset.low_clip + if ai_a < 80 { 0.05 } else { 0.0 }).min(0.42);
        let inv_clip_span = 1.0 / (1.0 - eff_low_clip).max(1e-4);

        let mut used_two_color = false;
        let mut raw_alpha = 0.0f32;
        let mut pure_core_rgb = [sr, sg, sb];
        let mut clamp_extrema: Option<([u8; 3], [u8; 3])> = None;
        let mut fallback_f2: Option<[u8; 3]> = None;

        if let Some(core_rgb) = core_opt {
            let fr = f32::from(core_rgb[0]);
            let fg = f32::from(core_rgb[1]);
            let fb = f32::from(core_rgb[2]);
            let vr = fr - bg_xy[0];
            let vg = fg - bg_xy[1];
            let vb = fb - bg_xy[2];
            let v_len_sq = vr * vr + vg * vg + vb * vb;

            if v_len_sq >= TWO_COLOR_VEC_MIN_SQ {
                let dr = f32::from(sr) - bg_xy[0];
                let dg = f32::from(sg) - bg_xy[1];
                let db = f32::from(sb) - bg_xy[2];
                let dot_pv = dr * vr + dg * vg + db * vb;
                let t_unclamped = dot_pv / v_len_sq;

                if t_unclamped >= 1.0 {
                    // Pixel lies at least as far from BG along the foreground ray `B -> F_core`
                    // as the verified solid core itself (e.g. a bright leaf body `[144,135,126]`
                    // whose nearest propagated core was a darker shaded vein `[63,53,44]`, or
                    // thin pastel/ink strokes where `S == F_core`). At step 1 (`d_f <= 1.25`),
                    // block faint `< 0.25` halos (e.g. 11.8% `[225]` next to `[234]` on `#FFF`)
                    // and require strong contrast (`>= 0.55`) for true overshoot (`t > 1.08`).
                    let allow_overshoot = if d_f >= 2.0 {
                        true
                    } else if v_len_sq >= 55.0 * 55.0 {
                        let a_u = unmix.alpha_unmix_u8(sr, sg, sb);
                        if t_unclamped > 1.08 {
                            a_u >= 0.55
                        } else {
                            a_u >= 0.25
                        }
                    } else {
                        false
                    };
                    if allow_overshoot {
                        let ray_rr = dr - t_unclamped * vr;
                        let ray_rg = dg - t_unclamped * vg;
                        let ray_rb = db - t_unclamped * vb;
                        let ray_res_sq = ray_rr * ray_rr + ray_rg * ray_rg + ray_rb * ray_rb;
                        let p_len_sq = dr * dr + dg * dg + db * db;
                        let ray_limit_sq = if d_f >= 2.0 {
                            (p_len_sq * 0.06).clamp(400.0, TWO_COLOR_RESIDUAL_MAX_SQ)
                        } else {
                            (p_len_sq * 0.04).clamp(64.0, 900.0)
                        };
                        if ray_res_sq <= ray_limit_sq {
                            used_two_color = true;
                            raw_alpha = 1.0;
                            pure_core_rgb = [sr, sg, sb];
                        }
                    }
                } else {
                    let t = t_unclamped.max(0.0);
                    let rr = dr - t * vr;
                    let rg = dg - t * vg;
                    let rb = db - t * vb;
                    let res_sq = rr * rr + rg * rg + rb * rb;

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
                    } else if use_linear_unmix {
                        // M5: Verified linear-light composited image -> project in IEC 61966-2-1
                        // linear photon space, recovering exact coverage without gamma hue bias!
                        if let Some((t_lin, lin_res_sq)) =
                            project_two_color_linear([sr, sg, sb], bg_xy, core_rgb)
                        {
                            if lin_res_sq <= res_limit_sq {
                                used_two_color = true;
                                raw_alpha = t_lin;
                                pure_core_rgb = core_rgb;
                            }
                        }
                    }
                    if !used_two_color && d_f <= gibbs_max_step && dot_pv < 0.0 {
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
                    } else if used_two_color && use_linear_unmix && t > 0.0 && t < 1.0 {
                        // When image is verified Linear Light, refine 2-color coverage `raw_alpha`
                        // in linear space whenever linear fit beats sRGB residual!
                        if let Some((t_lin, lin_res_sq)) =
                            project_two_color_linear([sr, sg, sb], bg_xy, core_rgb)
                        {
                            if lin_res_sq <= res_sq + 4.0 {
                                raw_alpha = t_lin;
                            }
                        }
                    }
                }
            }

            // M1: 3-Color Simplex Junction Unmixing (2x2 Gram) + Local Dual-Extrema Envelope
            // Triggered strictly when 2-color projection failed (e.g. vivid orange BG + tan fill +
            // dark outline triple junction on 4K POD artwork) — zero cost on normal 2-color edges.
            if !used_two_color {
                let y = i / width;
                let x = i - y * width;
                let probe = probe_three_color_and_extrema(
                    x,
                    y,
                    width,
                    height,
                    state,
                    out_px,
                    &band_cores,
                    [sr, sg, sb],
                    bg_xy,
                    bg_xy_i32,
                    core_rgb,
                    scale,
                );
                clamp_extrema = Some((probe.env_lo, probe.env_hi));
                fallback_f2 = probe.best_f2;
                if let Some(sol) = probe.best {
                    if sol.res_sq <= THREE_COLOR_RESIDUAL_MAX_SQ
                        && (sol.alpha > 0.0 || sol.res_sq <= 144.0 || d_f <= gibbs_max_step)
                    {
                        used_two_color = true;
                        raw_alpha = sol.alpha;
                        pure_core_rgb = sol.rgb;
                    }
                }
            }
        }

        // M7: Beer-Lambert Paper-White Optical Density Unmixing for translucent chromatic washes
        // on bright white or cream paper (`bg >= 175`, `bg_chroma <= 35`).
        // - Active across semi-transparent wash pixels when `use_beer_lambert` is confirmed per-image.
        // - Also rescues fallback pixels (`!used_two_color`) on bright paper so curved watercolor
        //   washes never degrade into chalky sRGB division!
        if (!used_two_color || (use_beer_lambert && raw_alpha < 0.92))
            && bg_xy[0] >= 175.0
            && bg_xy[1] >= 175.0
            && bg_xy[2] >= 175.0
        {
            if let Some((a_bl, rgb_bl)) = beer_lambert_paper_unmix([sr, sg, sb], bg_xy, core_opt) {
                used_two_color = true;
                raw_alpha = a_bl;
                pure_core_rgb = rgb_bl;
            }
        }

        if !used_two_color {
            raw_alpha = if bg_field.is_some() {
                UnmixContext::new(bg_xy, 4.0 / 255.0).alpha_unmix_u8(sr, sg, sb)
            } else {
                unmix.alpha_unmix_u8(sr, sg, sb)
            };
        }

        let a_clipped = ((raw_alpha - eff_low_clip) * inv_clip_span).clamp(0.0, 1.0);
        let mut a_val = a_clipped.powf(preset.gamma);

        // Choke low-opacity outer halo crust (`raw_alpha < 0.68`, full strength for `<= 0.40`)
        // using isotropic Meijster EDT + MIT `edtaa3` sub-pixel SDF refinement while exempting
        // verified 1-2px continuous stroke ridges (`is_stroke_ridge`) and fading smoothly to 1.0.
        if preset.choke_steps > 0 && raw_alpha < 0.68 && !is_stroke_ridge {
            let d_choke = if d_f <= 2.5 {
                let y = i / width;
                let x = i - y * width;
                let sample_d = |ni: usize| -> f32 {
                    let nst = state[ni];
                    if nst == STATE_BG {
                        0.0
                    } else if nst == STATE_FG {
                        f32::from(band_px) + 1.0
                    } else {
                        f32::from(band_step_of(nst)) * 0.5
                    }
                };
                let dl = if x > 0 { sample_d(i - 1) } else { d_f };
                let dr = if x + 1 < width { sample_d(i + 1) } else { d_f };
                let du = if y > 0 { sample_d(i - width) } else { d_f };
                let dd = if y + 1 < height {
                    sample_d(i + width)
                } else {
                    d_f
                };
                let sub_off = edtaa3_inward_offset(dr - dl, dd - du, raw_alpha);
                (d_f + 0.5 * sub_off).max(0.0)
            } else {
                d_f
            };
            let choke_base = ((d_choke - choke_f * 0.65) / (choke_f * 0.85 + 1.0)).clamp(0.0, 1.0);
            let choke_blend = ((0.68 - raw_alpha) / 0.28).clamp(0.0, 1.0);
            let choke_att = 1.0 - choke_blend * (1.0 - choke_base);
            a_val *= choke_att;
        }

        let mut release_w = 0.0f32;
        if d_f > inner_start {
            let can_release = (!used_two_color && raw_alpha > 0.28)
                || raw_alpha > 0.50
                || (used_two_color
                    && raw_alpha > 0.26
                    && rgb_dist_sq_i32(sr, sg, sb, bg_xy_i32) >= inner_solid_dist_sq);
            if can_release {
                release_w = ((d_f - inner_start) / inner_span).clamp(0.0, 1.0);
                a_val = a_val * (1.0 - release_w) + release_w;
            }
        }

        // Same-color AI-Confirmed Subject Shield: prevent Color-to-Alpha from erasing dark/light
        // shaded subject tones (e.g. charcoal crow feathers on #000, white shirt folds on #FFF)
        // while keeping a smooth anti-aliased silhouette ramp from `coarse_alpha`.
        let mut shield_rescued = false;
        if shield.is_active() && f32::from(ai_a) > SHIELD_RAMP_AI_MIN {
            let y = i / width;
            let x = i - y * width;
            if shield.in_dilated_zone(x, y) {
                let ai_soft =
                    ((f32::from(ai_a) - SHIELD_RAMP_AI_MIN) / SHIELD_RAMP_AI_SPAN).clamp(0.0, 1.0);
                if ai_soft > a_val {
                    a_val = ai_soft;
                    shield_rescued = true;
                }
            }
        }

        let a_u8 = (a_val * 255.0 + 0.5).clamp(0.0, 255.0) as u8;
        out_alpha[i] = a_u8;

        if a_u8 == 0 {
            out_px[i] = [0, 0, 0, 0];
        } else if shield_rescued {
            out_px[i] = [sr, sg, sb, a_u8];
        } else if used_two_color {
            if release_w >= 0.65
                && a_u8 >= 240
                && rgb_dist_sq_i32(sr, sg, sb, bg_xy_i32) >= inner_solid_dist_sq
            {
                out_px[i] = [sr, sg, sb, a_u8];
            } else if raw_alpha < 0.96 || a_u8 < 252 {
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
            let mut ur = ((f32::from(sr) - inv_a * bg_xy[0]) * inv_denom)
                .clamp(0.0, 255.0)
                .round() as u8;
            let mut ug = ((f32::from(sg) - inv_a * bg_xy[1]) * inv_denom)
                .clamp(0.0, 255.0)
                .round() as u8;
            let mut ub = ((f32::from(sb) - inv_a * bg_xy[2]) * inv_denom)
                .clamp(0.0, 255.0)
                .round() as u8;
            // M1 True Convex-Hull & Dual-Extrema Clamping:
            // On fragile low-alpha edges over vivid colored backdrops (`bg_chroma >= 25`) or when
            // two distinct foreground cores `{F1, F2}` bound a junction, algebraic `(S - (1-a)B)/a`
            // division can land in a phantom corner of the 3D RGB box (e.g. `[0, 18, 123]` cyan on
            // vivid orange BG). Project onto the true 1D convex hull segment `F1 -- F2` (or blend
            // to `F1` on vivid backdrops when `a_u8 < 150`) to eliminate complementary hue crust!
            let vivid_bg = (bg_xy[0].max(bg_xy[1]).max(bg_xy[2])
                - bg_xy[0].min(bg_xy[1]).min(bg_xy[2]))
                >= 25.0;
            if let Some(f1) = core_opt {
                if vivid_bg && a_u8 < 160 {
                    if let Some(f2) = fallback_f2 {
                        let d0 = f32::from(f2[0]) - f32::from(f1[0]);
                        let d1 = f32::from(f2[1]) - f32::from(f1[1]);
                        let d2 = f32::from(f2[2]) - f32::from(f1[2]);
                        let dd = d0 * d0 + d1 * d1 + d2 * d2;
                        let t = if dd > 1e-4 {
                            (((f32::from(ur) - f32::from(f1[0])) * d0
                                + (f32::from(ug) - f32::from(f1[1])) * d1
                                + (f32::from(ub) - f32::from(f1[2])) * d2)
                                / dd)
                                .clamp(0.0, 1.0)
                        } else {
                            0.0
                        };
                        ur = (f32::from(f1[0]) + t * d0).clamp(0.0, 255.0).round() as u8;
                        ug = (f32::from(f1[1]) + t * d1).clamp(0.0, 255.0).round() as u8;
                        ub = (f32::from(f1[2]) + t * d2).clamp(0.0, 255.0).round() as u8;
                    } else {
                        ur = f1[0];
                        ug = f1[1];
                        ub = f1[2];
                    }
                } else if let Some((env_lo, env_hi)) = clamp_extrema {
                    ur = ur.clamp(
                        env_lo[0].saturating_sub(DUAL_EXTREMA_CLAMP_MARGIN),
                        env_hi[0].saturating_add(DUAL_EXTREMA_CLAMP_MARGIN),
                    );
                    ug = ug.clamp(
                        env_lo[1].saturating_sub(DUAL_EXTREMA_CLAMP_MARGIN),
                        env_hi[1].saturating_add(DUAL_EXTREMA_CLAMP_MARGIN),
                    );
                    ub = ub.clamp(
                        env_lo[2].saturating_sub(DUAL_EXTREMA_CLAMP_MARGIN),
                        env_hi[2].saturating_add(DUAL_EXTREMA_CLAMP_MARGIN),
                    );
                }
            }
            out_px[i] = [ur, ug, ub, a_u8];
        }
    });
    drop(band_cores);

    // Phase 5b (M8): Narrow-Band Rouy-Tourin + Alvarez-Mazorra Upwind Shock Filter.
    // Tightens blurred 3-5px upscaler ramps on upscaled graphics (`scale >= 1.4`, `Strong`/`Tight`)
    // while leaving crisp 1px edges, 1-2px ridges, AiToneShield fur, and soft watercolor washes untouched.
    if preset.choke_steps > 0 && scale >= 1.4 && !use_beer_lambert {
        if let Some(nodes) = band_nodes_opt {
            apply_narrow_band_shock_filter_in_place(
                nodes,
                width,
                height,
                state,
                coarse_alpha,
                shield,
                &mut out_alpha,
                out_px,
                2,
            );
        }
    }

    // Phase 6: Non-cascading Post-Unmix Outer Boundary Floating Halo-Dust Cleanup (band pixels ONLY).
    // Marks dust in-place via `state[i] = STATE_HOLE_VISITED` (0 extra bytes allocated even at 36 MP)
    // before zeroing `out_alpha` in pass 2 so raster-order writes never chain-react across foliage.
    let shield_active = shield.is_active();
    // Half-pixel Euclidean units: `(choke_steps + 2) * 2`
    let max_dust_step = preset.choke_steps.saturating_add(2).saturating_mul(2);
    let mut any_dust = false;
    if let Some(nodes) = band_nodes_opt {
        for &idx_u32 in nodes {
            let i = idx_u32 as usize;
            let st = state[i];
            let a = out_alpha[i];
            if a == 0
                || a >= 110
                || (st & STATE_RIDGE_BIT) != 0
                || band_step_of(st) > max_dust_step
            {
                continue;
            }
            let y = i / width;
            let x = i - y * width;
            if shield_active && coarse_alpha[i] >= 120 && shield.in_dilated_zone(x, y) {
                continue;
            }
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
                state[i] = STATE_HOLE_VISITED;
                any_dust = true;
            }
        }
        if any_dust {
            for &idx_u32 in nodes {
                let i = idx_u32 as usize;
                if state[i] == STATE_HOLE_VISITED {
                    out_alpha[i] = 0;
                    out_px[i] = [0, 0, 0, 0];
                }
            }
        }
    } else {
        for i in 0..n {
            let st = state[i];
            if !is_band_or_wall(st) {
                continue;
            }
            let a = out_alpha[i];
            if a == 0
                || a >= 110
                || (st & STATE_RIDGE_BIT) != 0
                || band_step_of(st) > max_dust_step
            {
                continue;
            }
            let y = i / width;
            let x = i - y * width;
            if shield_active && coarse_alpha[i] >= 120 && shield.in_dilated_zone(x, y) {
                continue;
            }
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
                state[i] = STATE_HOLE_VISITED;
                any_dust = true;
            }
        }
        if any_dust {
            for (i, &st) in state.iter().enumerate() {
                if st == STATE_HOLE_VISITED {
                    out_alpha[i] = 0;
                    out_px[i] = [0, 0, 0, 0];
                }
            }
        }
    }

    if is_unphased_checker {
        for (px, &st) in out_px.iter_mut().zip(state.iter()) {
            if st == STATE_BG {
                *px = [0, 0, 0, 0];
            }
        }
    }

    out_alpha
}
