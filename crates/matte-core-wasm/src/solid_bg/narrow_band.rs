//! Wall-stopped Narrow-Band Multi-Source BFS, Deep-Core & Medial-Axis Ridge RGB Propagation
//! (`BandCoreMap` in-place), Exact 2-Color Core-Guided Unmixing (`B -> F_core`), JPEG DCT Gibbs
//! dark ringing suppression, and Outer Boundary Halo-Dust Cleanup.

use super::ai_shield::{AiToneShield, SHIELD_RAMP_AI_MIN, SHIELD_RAMP_AI_SPAN};
use super::bg_field::StudioBgField;
use super::border_profile::{rgb_chroma_u8, rgb_dist_sq_i32, UnmixContext};
use super::{
    band_step_of, is_band_or_wall, SolidPresetParams, STATE_BAND_MAX, STATE_BG, STATE_FG,
    STATE_HOLE_VISITED, STATE_RIDGE_BIT, STATE_WALL_BASE,
};

const UNMIX_RECOVER_ALPHA_MIN: f32 = 0.05;
const SOLID_WALL_ALPHA_THRESH: f32 = 0.92;
const TWO_COLOR_RESIDUAL_MAX_SQ: f32 = 44.0 * 44.0;
const TWO_COLOR_VEC_MIN_SQ: f32 = 20.0 * 20.0;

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
        if st >= STATE_WALL_BASE || band_cores.contains(idx_u32) {
            return;
        }
        let cur_step = band_step_of(st);
        if cur_step < 2 {
            return;
        }
        let p = pixels[idx];
        let d2 = rgb_dist_sq_i32(p[0], p[1], p[2], bg_i32);
        let chroma = rgb_chroma_u8(p[0], p[1], p[2]);
        let a_unmix = unmix.alpha_unmix_u8(p[0], p[1], p[2]);

        let distinct_chroma = (enforce_chroma_guard && chroma > pastel_chroma_u8 && d2 >= 400)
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
            if nst == STATE_FG || nst >= STATE_WALL_BASE || nst > cur_step {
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
    const INV_2_SIGMA_Y_SQ: f32 = 1.0 / (2.0 * 14.0 * 14.0);

    for_each_band_node(band_nodes, state, |idx_u32| {
        let i = idx_u32 as usize;
        let st = state[i];
        if st >= STATE_WALL_BASE || band_step_of(st) > 2 {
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
        let mut w_sum = 0.0f32;
        let mut cb_sum = 0.0f32;
        let mut cr_sum = 0.0f32;
        let mut clean_y_sum = 0.0f32;
        let mut clean_w_sum = 0.0f32;

        for ny in y0..=y1 {
            let nrow = ny * width;
            for nx in x0..=x1 {
                let np = pixels[nrow + nx];
                let y_n = rgb_luma_f32(np);
                let dy = y_n - y_p;
                let n_chroma = rgb_chroma_u8(np[0], np[1], np[2]);
                if dy.abs() >= 35.0 && n_chroma >= 50 {
                    saw_saturated_stroke = true;
                }
                if dy.abs() <= 28.0 {
                    let mut w = (-(dy * dy) * INV_2_SIGMA_Y_SQ).exp();
                    if nx == x && ny == y {
                        w *= 0.15;
                    } else if n_chroma.saturating_add(6) < px_chroma {
                        clean_same_luma_cnt += 1;
                        clean_y_sum += w * y_n;
                        clean_w_sum += w;
                    }
                    let rf = f32::from(np[0]);
                    let gf = f32::from(np[1]);
                    let bf = f32::from(np[2]);
                    let cb = -0.168736 * rf - 0.331264 * gf + 0.5 * bf;
                    let cr = 0.5 * rf - 0.418688 * gf - 0.081312 * bf;
                    w_sum += w;
                    cb_sum += w * cb;
                    cr_sum += w * cr;
                }
            }
        }

        if saw_saturated_stroke && clean_same_luma_cnt >= 2 && w_sum > 1e-4 {
            let cb_fix = cb_sum / w_sum;
            let cr_fix = cr_sum / w_sum;
            // Account for RGB 255-clipping on white backdrops (where +Cr clips R at 255 and pulls
            // reconstructed Y below 255 even though the true pre-bleed background luma was 255).
            let max_ch = p[0].max(p[1]).max(p[2]);
            let min_ch = p[0].min(p[1]).min(p[2]);
            let y_use = if clean_w_sum > 1e-4
                && ((max_ch >= 253 && y_bg >= 245.0) || (min_ch <= 2 && y_bg <= 36.0))
            {
                clean_y_sum / clean_w_sum
            } else {
                y_p
            };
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
        if st_val >= STATE_WALL_BASE || band_step_of(st_val) == 0 {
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

/// Runs Phases 3–6 (Narrow-Band BFS, Deep-Core & Ridge RGB Discovery, In-Place 2-Color
/// Core-Guided Unmixing, and Outer Boundary Halo-Dust Cleanup) directly on `rgba`.
#[allow(clippy::too_many_arguments)]
pub(super) fn run_narrow_band_unmix_in_place(
    rgba: &mut [u8],
    coarse_alpha: &[u8],
    shield: &AiToneShield,
    width: usize,
    height: usize,
    state: &mut [u8],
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
        .min(STATE_BAND_MAX);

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
        if state[idx] >= STATE_WALL_BASE && !band_cores.contains(idx_u32) {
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

    // Phase 5: In-place Finalization + Exact 2-Color Core-Guided Alpha Projection (`B(x,y) -> F_core`)
    let out_px: &mut [[u8; 4]] = bytemuck::cast_slice_mut(rgba);
    for (idx_u32, fixed_rgb) in chroma_fixes {
        let i = idx_u32 as usize;
        out_px[i][0] = fixed_rgb[0];
        out_px[i][1] = fixed_rgb[1];
        out_px[i][2] = fixed_rgb[2];
    }
    let mut out_alpha = vec![0u8; n];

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
    let inner_solid_dist_sq = ((tight_bg_tol * 3.0).max(52.0)).powi(2) as i32;
    let gibbs_max_step = (1.5 + 0.75 * scale).min(4.0);

    for_each_band_node(band_nodes_opt, state, |idx_u32| {
        let i = idx_u32 as usize;
        let [sr, sg, sb, _] = out_px[i];
        let core_opt = band_cores.get(idx_u32);
        let st_i = state[i];
        let d_f = f32::from(band_step_of(st_i));
        let is_stroke_ridge = (st_i & STATE_RIDGE_BIT) != 0;
        let ai_a = coarse_alpha[i];

        let (bg_xy, bg_xy_i32) = if let Some(field) = bg_field {
            let y = i / width;
            let x = i - y * width;
            let b = field.eval(x, y);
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
                    // thin pastel/ink strokes where `S == F_core`). At step 1 (`d_f == 1.0`),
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
                    } else if d_f <= gibbs_max_step && dot_pv < 0.0 {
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
        // while exempting verified 1-2px continuous stroke ridges (`is_stroke_ridge`) and fading
        // smoothly to 1.0 so solid thin twigs/stems (`0.68..1.0`) never break into dashes.
        if preset.choke_steps > 0 && raw_alpha < 0.68 && !is_stroke_ridge {
            let choke_base = ((d_f - choke_f * 0.65) / (choke_f * 0.85 + 1.0)).clamp(0.0, 1.0);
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
            let ur = ((f32::from(sr) - inv_a * bg_xy[0]) * inv_denom)
                .clamp(0.0, 255.0)
                .round() as u8;
            let ug = ((f32::from(sg) - inv_a * bg_xy[1]) * inv_denom)
                .clamp(0.0, 255.0)
                .round() as u8;
            let ub = ((f32::from(sb) - inv_a * bg_xy[2]) * inv_denom)
                .clamp(0.0, 255.0)
                .round() as u8;
            out_px[i] = [ur, ug, ub, a_u8];
        }
    });
    drop(band_cores);

    // Phase 6: Non-cascading Post-Unmix Outer Boundary Floating Halo-Dust Cleanup (band pixels ONLY).
    // Marks dust in-place via `state[i] = STATE_HOLE_VISITED` (0 extra bytes allocated even at 36 MP)
    // before zeroing `out_alpha` in pass 2 so raster-order writes never chain-react across foliage.
    let shield_active = shield.is_active();
    let max_dust_step = preset.choke_steps.saturating_add(2);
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

    out_alpha
}
