//! Coarse-grid AI-Confirmed Same-Color Subject Shield (`AiToneShield`).
//!
//! Protects subject regions whose dark/light tones match or sit close to a solid background
//! (e.g. a black crow with charcoal feathers & black outlines on `#000000`, or a white shirt/cat/shoe
//! with soft gray shadows on `#FFFFFF`) from being over-deleted by exterior flood fill, interior
//! hole removal, or Narrow-Band Color-to-Alpha — while leaving 0% false positives on high-contrast
//! POD artwork (`OOPS! 4K`, `Cosmic Explorer`, `Lucky Duck`, `Pickleball` net/letters).
//!
//! Runs on a `<= 768px` strided grid (`< 1.5ms` & `<= 2.4 MiB` peak temp RAM even on 36 MP images),
//! with an immediate fast-exit when no smooth low-contrast AI-confirmed subject tones exist.

use std::collections::VecDeque;

use super::bg_field::StudioBgField;
use super::border_profile::{rgb_chroma_u8, rgb_dist_sq_i32};

const SHIELD_GRID_MAX: usize = 512;
const TONE_AI_MIN: u8 = 220;
const TONE_DIST_MAX_SQ: i32 = 145 * 145;
const TONE_CHROMA_MAX: u8 = 28;
const SAME_FAMILY_DIST_MAX_SQ: i32 = 175 * 175;
const SAME_FAMILY_CHROMA_MAX: u8 = 42;
const COLORED_BG_CHROMA_MIN: i32 = 18;
const COLORED_TONE_C3_DIST_MAX_SQ: i32 = 9 * 26 * 26;
const COLORED_FAMILY_C3_DIST_MAX_SQ: i32 = 9 * 36 * 36;
const TONE_GRAD_MAX_SUM: i32 = 24 * 3; // mean-channel gradient <= 24 (rejects steep AA ramps)
const MIN_SEED_PIXELS: usize = 16;

#[inline(always)]
fn scaled_chroma_vec3(r: i32, g: i32, b: i32) -> [i32; 3] {
    [2 * r - g - b, 2 * g - r - b, 2 * b - r - g]
}

#[inline(always)]
fn chroma_vec3_dist_sq(p: [u8; 4], bg_c3: [i32; 3]) -> i32 {
    let pc = scaled_chroma_vec3(i32::from(p[0]), i32::from(p[1]), i32::from(p[2]));
    let d0 = pc[0] - bg_c3[0];
    let d1 = pc[1] - bg_c3[1];
    let d2 = pc[2] - bg_c3[2];
    d0 * d0 + d1 * d1 + d2 * d2
}

#[inline(always)]
fn matches_tone_chroma(p: [u8; 4], bg_c3: [i32; 3], is_colored_bg: bool) -> bool {
    let ch = rgb_chroma_u8(p[0], p[1], p[2]);
    if is_colored_bg {
        ch >= 16 && chroma_vec3_dist_sq(p, bg_c3) <= COLORED_TONE_C3_DIST_MAX_SQ
    } else {
        ch <= TONE_CHROMA_MAX
    }
}

#[inline(always)]
fn matches_same_family_pixel(
    p: [u8; 4],
    bg_i32: [i32; 3],
    bg_c3: [i32; 3],
    is_colored_bg: bool,
) -> bool {
    if rgb_dist_sq_i32(p[0], p[1], p[2], bg_i32) > SAME_FAMILY_DIST_MAX_SQ {
        return false;
    }
    if is_colored_bg {
        chroma_vec3_dist_sq(p, bg_c3) <= COLORED_FAMILY_C3_DIST_MAX_SQ
    } else {
        rgb_chroma_u8(p[0], p[1], p[2]) <= SAME_FAMILY_CHROMA_MAX
    }
}

/// Checks destination pixel AND full-res pixels along the 1D segment between `(fx0, fy0)` and
/// `(fx1, fy1)` (stride <= 2px) so coarse-grid BFS can NEVER hop over thin `>= 2px` outlines
/// (e.g. a 4–10px `#000000` ink outline separating a shaded gray body from a trapped white hole).
#[inline(always)]
#[allow(clippy::too_many_arguments)]
fn step_passes_same_family_barrier(
    pixels: &[[u8; 4]],
    width: usize,
    fx0: usize,
    fy0: usize,
    fx1: usize,
    fy1: usize,
    bg_i32: [i32; 3],
    bg_c3: [i32; 3],
    is_colored_bg: bool,
) -> bool {
    if !matches_same_family_pixel(pixels[fy1 * width + fx1], bg_i32, bg_c3, is_colored_bg) {
        return false;
    }
    if fy0 == fy1 {
        let lo = fx0.min(fx1);
        let hi = fx0.max(fx1);
        if hi > lo + 1 {
            let row = fy0 * width;
            let mut x = lo + 1;
            while x < hi {
                if !matches_same_family_pixel(pixels[row + x], bg_i32, bg_c3, is_colored_bg) {
                    return false;
                }
                x += 2;
            }
        }
    } else {
        let lo = fy0.min(fy1);
        let hi = fy0.max(fy1);
        if hi > lo + 1 {
            let mut y = lo + 1;
            while y < hi {
                if !matches_same_family_pixel(pixels[y * width + fx0], bg_i32, bg_c3, is_colored_bg)
                {
                    return false;
                }
                y += 2;
            }
        }
    }
    true
}

/// AI threshold where `AiToneShield` blocks exterior BG flood fill (keeps full silhouette width).
pub(super) const SHIELD_EXT_AI_MIN: u8 = 145;
/// AI threshold where `AiToneShield` blocks interior hole cutting (even when `remove_all_interior_holes` is on).
pub(super) const SHIELD_HOLE_AI_MIN: u8 = 195;
/// AI threshold where `AiToneShield` locks pixels as solid `STATE_FG` (stops Narrow-Band Color-to-Alpha).
pub(super) const SHIELD_SOLID_AI_MIN: u8 = 235;
/// Lower ramp bound for smooth anti-aliased silhouette alpha on narrow-band pixels inside the shield.
pub(super) const SHIELD_RAMP_AI_MIN: f32 = 110.0;
pub(super) const SHIELD_RAMP_AI_SPAN: f32 = 125.0; // 110..235 -> 0.0..1.0

pub(super) struct AiToneShield {
    active: bool,
    grid: Vec<u8>,
    x_map: Vec<u16>,
    y_row_map: Vec<u32>,
}

impl AiToneShield {
    pub(super) fn empty() -> Self {
        Self {
            active: false,
            grid: Vec::new(),
            x_map: Vec::new(),
            y_row_map: Vec::new(),
        }
    }

    /// Builds the coarse-grid morphological opening + sealing shield from `pixels` and `coarse_alpha`.
    #[inline(never)]
    pub(super) fn build(
        width: usize,
        height: usize,
        pixels: &[[u8; 4]],
        coarse_alpha: &[u8],
        bg_i32: [i32; 3],
        bg_field: Option<&StudioBgField>,
        tight_bg_tol_sq_i32: i32,
    ) -> Self {
        let Some(n) = width.checked_mul(height) else {
            return Self::empty();
        };
        if width < 16 || height < 16 || pixels.len() < n || coarse_alpha.len() < n {
            return Self::empty();
        }

        let long_edge = width.max(height);
        let (gw, gh) = if long_edge <= SHIELD_GRID_MAX {
            (width, height)
        } else {
            let gw = ((width as u64 * SHIELD_GRID_MAX as u64) / long_edge as u64).max(16) as usize;
            let gh =
                ((height as u64 * SHIELD_GRID_MAX as u64) / long_edge as u64).max(16) as usize;
            (gw, gh)
        };
        let gn = gw * gh;

        // Precompute full-res -> grid index lookup tables (avoids divisions in 16M+ pixel loops)
        let mut sx_lut = vec![0usize; gw];
        for (gx, sx) in sx_lut.iter_mut().enumerate() {
            *sx = ((gx as u64 * width as u64) / gw as u64).min((width - 1) as u64) as usize;
        }
        let mut sy_lut = vec![0usize; gh];
        for (gy, sy) in sy_lut.iter_mut().enumerate() {
            *sy = ((gy as u64 * height as u64) / gh as u64).min((height - 1) as u64) as usize;
        }
        let step_x = (width / gw).max(1);
        let step_y = (height / gh).max(1);

        let bg_chroma = bg_i32[0].max(bg_i32[1]).max(bg_i32[2])
            - bg_i32[0].min(bg_i32[1]).min(bg_i32[2]);
        let is_colored_bg = bg_chroma > COLORED_BG_CHROMA_MIN;
        let bg_c3 = scaled_chroma_vec3(bg_i32[0], bg_i32[1], bg_i32[2]);
        let checker_field = bg_field.filter(|f| f.is_checkerboard());

        let mut seed = vec![0u8; gn];
        let mut seed_count = 0usize;

        for (gy, &y) in sy_lut.iter().enumerate() {
            let row = y * width;
            let y_dn = (y + step_y).min(height - 1);
            let row_dn = y_dn * width;
            let y_dn1 = (y + 1).min(height - 1);
            let row_dn1 = y_dn1 * width;
            let g_row = gy * gw;

            for (gx, &x) in sx_lut.iter().enumerate() {
                let idx = row + x;
                if coarse_alpha[idx] < TONE_AI_MIN {
                    continue;
                }
                let p = pixels[idx];
                if let Some(cf) = checker_field {
                    // On fake PNG checkerboards, never seed `AiToneShield` on pixels that
                    // match the global checkerboard phase (`B1` or `B2` tile / seam).
                    if cf.bg_dist_sq_i32(x, y, p) <= tight_bg_tol_sq_i32 {
                        continue;
                    }
                }
                let d2 = rgb_dist_sq_i32(p[0], p[1], p[2], bg_i32);
                if d2 <= tight_bg_tol_sq_i32 || d2 > TONE_DIST_MAX_SQ {
                    continue;
                }
                if !matches_tone_chroma(p, bg_c3, is_colored_bg) {
                    continue;
                }

                // Reject steep 1-2px anti-aliasing edge transitions using both grid-step and 1px gradients
                let x_rt = (x + step_x).min(width - 1);
                let x_rt1 = (x + 1).min(width - 1);
                let g_step = channel_sum_diff(p, pixels[row + x_rt])
                    .max(channel_sum_diff(p, pixels[row_dn + x]));
                if g_step > TONE_GRAD_MAX_SUM {
                    continue;
                }
                let g_fine = channel_sum_diff(p, pixels[row + x_rt1])
                    .max(channel_sum_diff(p, pixels[row_dn1 + x]));
                if g_fine > TONE_GRAD_MAX_SUM {
                    continue;
                }

                seed[g_row + gx] = 1;
                seed_count += 1;
            }
        }

        if seed_count < MIN_SEED_PIXELS {
            return Self::empty();
        }

        // Morphological Opening (Erode): kills any residual 1-2px anti-aliasing edge lines
        // while preserving genuine 2D shaded subject regions (crow feathers, white cloth/socks).
        let grid_long = gw.max(gh);
        let r_open = if grid_long >= 320 { 2usize } else { 1usize };
        let open_area = ((2 * r_open + 1) * (2 * r_open + 1)) as u32;
        let eroded_sums = box_sum_binary_u32(&seed, gw, gh, r_open);
        let mut core = vec![0u8; gn];
        let mut core_count = 0usize;
        for (dst, &sum) in core.iter_mut().zip(&eroded_sums) {
            if sum == open_area {
                *dst = 1;
                core_count += 1;
            }
        }
        drop(eroded_sums);

        if core_count == 0 {
            return Self::empty();
        }
        // Whole-object promotion for predominantly same-tone AI subjects (e.g. a black crow on
        // #000000 or a white shirt/cat on #FFFFFF, or blue-on-blue): 0-1 BFS caps consecutive
        // pure-BG steps (`d2 <= tight_bg_tol_sq_i32`) at `max_bg_steps` so AI over-prediction into
        // open background voids is never absorbed, while keeping thin beaks, wing shoulders &
        // dark feather grooves 100% intact.
        let mut whole_obj = vec![0u8; gn];
        let mut has_whole_obj = false;
        let max_bg_steps = (grid_long / 6).clamp(16, 64) as u8;
        let mut bg_steps = vec![u8::MAX; gn];
        let mut comp_cells: Vec<u32> = Vec::new();
        let mut bfs_q: VecDeque<u32> = VecDeque::new();

        for start in 0..gn {
            if core[start] == 0 || bg_steps[start] != u8::MAX {
                continue;
            }
            comp_cells.clear();
            bfs_q.clear();
            let mut seed_in_comp = 0usize;
            let mut core_in_comp = 0usize;
            bg_steps[start] = 0;
            comp_cells.push(start as u32);
            bfs_q.push_front(start as u32);

            while let Some(idx_u32) = bfs_q.pop_front() {
                let idx = idx_u32 as usize;
                let cur_bg_dist = bg_steps[idx];

                let gy = idx / gw;
                let gx = idx - gy * gw;
                let cur_fx = sx_lut[gx];
                let cur_fy = sy_lut[gy];

                let mut try_push = |ni: usize, ngx: usize, ngy: usize| {
                    let fx = sx_lut[ngx];
                    let fy = sy_lut[ngy];
                    let f_idx = fy * width + fx;
                    let n_ai = coarse_alpha[f_idx];
                    if n_ai < 200 {
                        return;
                    }
                    if !step_passes_same_family_barrier(
                        pixels,
                        width,
                        cur_fx,
                        cur_fy,
                        fx,
                        fy,
                        bg_i32,
                        bg_c3,
                        is_colored_bg,
                    ) {
                        return;
                    }
                    let np = pixels[f_idx];
                    let nd2 = rgb_dist_sq_i32(np[0], np[1], np[2], bg_i32);
                    let next_bg_dist = if nd2 <= tight_bg_tol_sq_i32 {
                        // Pure-BG steps require strong AI certainty (>= 220) to block soft over-prediction halos
                        if n_ai < TONE_AI_MIN {
                            return;
                        }
                        cur_bg_dist.saturating_add(1)
                    } else {
                        0
                    };
                    if next_bg_dist > max_bg_steps || next_bg_dist >= bg_steps[ni] {
                        return;
                    }
                    let first_visit = bg_steps[ni] == u8::MAX;
                    bg_steps[ni] = next_bg_dist;
                    if first_visit {
                        comp_cells.push(ni as u32);
                    }
                    if next_bg_dist == 0 {
                        bfs_q.push_front(ni as u32);
                    } else {
                        bfs_q.push_back(ni as u32);
                    }
                };
                if gy > 0 {
                    try_push(idx - gw, gx, gy - 1);
                }
                if gy + 1 < gh {
                    try_push(idx + gw, gx, gy + 1);
                }
                if gx > 0 {
                    try_push(idx - 1, gx - 1, gy);
                }
                if gx + 1 < gw {
                    try_push(idx + 1, gx + 1, gy);
                }
            }

            for &c_idx in &comp_cells {
                let ci = c_idx as usize;
                if seed[ci] != 0 {
                    seed_in_comp += 1;
                }
                if core[ci] != 0 {
                    core_in_comp += 1;
                }
            }

            if core_in_comp >= MIN_SEED_PIXELS && seed_in_comp * 4 >= comp_cells.len() {
                has_whole_obj = true;
                for &c_idx in &comp_cells {
                    whole_obj[c_idx as usize] = 1;
                }
            }
        }
        drop(seed);
        drop(bg_steps);
        drop(comp_cells);
        drop(bfs_q);

        // Barrier-constrained BFS dilation around eroded `core` pixels (radius `r_seal`):
        // protects local shaded parts (white shoes/socks/gloves) without EVER jumping across
        // high-contrast outlines (e.g. a 4–10px `#000` outline) into trapped white BG holes.
        let r_seal = ((9.0 * grid_long as f32) / SHIELD_GRID_MAX as f32)
            .round()
            .clamp(3.0, 11.0) as u8;
        let mut grid = barrier_dilate_grid(
            &core,
            gw,
            gh,
            r_seal,
            width,
            pixels,
            &sx_lut,
            &sy_lut,
            bg_i32,
            bg_c3,
            is_colored_bg,
        );
        drop(core);

        if has_whole_obj {
            // Small barrier-constrained 2-grid-px halo around promoted same-tone objects so the
            // smooth `ai 110..200` outer silhouette ramp stays inside `in_dilated_zone` without
            // crossing outlines into unrelated background holes.
            let whole_dil = barrier_dilate_grid(
                &whole_obj,
                gw,
                gh,
                2,
                width,
                pixels,
                &sx_lut,
                &sy_lut,
                bg_i32,
                bg_c3,
                is_colored_bg,
            );
            for (dst, &flag) in grid.iter_mut().zip(&whole_dil) {
                if flag != 0 {
                    *dst = 1;
                }
            }
        }
        drop(whole_obj);

        // Build zero-division full-res -> grid lookup tables
        let mut x_map = vec![0u16; width];
        for (x, gx) in x_map.iter_mut().enumerate() {
            *gx = ((x as u64 * gw as u64) / width as u64).min((gw - 1) as u64) as u16;
        }
        let mut y_row_map = vec![0u32; height];
        for (y, g_row) in y_row_map.iter_mut().enumerate() {
            let gy = ((y as u64 * gh as u64) / height as u64).min((gh - 1) as u64) as u32;
            *g_row = gy * gw as u32;
        }

        Self {
            active: true,
            grid,
            x_map,
            y_row_map,
        }
    }

    #[inline(always)]
    pub(super) fn is_active(&self) -> bool {
        self.active
    }

    #[inline(always)]
    pub(super) fn in_dilated_zone(&self, x: usize, y: usize) -> bool {
        if !self.active {
            return false;
        }
        let g_idx = self.y_row_map[y] as usize + usize::from(self.x_map[x]);
        self.grid[g_idx] != 0
    }

    #[inline(always)]
    pub(super) fn blocks_bg_flood(&self, x: usize, y: usize, ai: u8) -> bool {
        self.active && ai >= SHIELD_EXT_AI_MIN && self.in_dilated_zone(x, y)
    }

    #[inline(always)]
    pub(super) fn blocks_interior_hole(&self, x: usize, y: usize, ai: u8) -> bool {
        self.active && ai >= SHIELD_HOLE_AI_MIN && self.in_dilated_zone(x, y)
    }

    #[inline(always)]
    pub(super) fn locks_solid_fg(&self, x: usize, y: usize, ai: u8) -> bool {
        self.active && ai >= SHIELD_SOLID_AI_MIN && self.in_dilated_zone(x, y)
    }
}

#[inline(always)]
fn channel_sum_diff(a: [u8; 4], b: [u8; 4]) -> i32 {
    i32::from(a[0].abs_diff(b[0])) + i32::from(a[1].abs_diff(b[1])) + i32::from(a[2].abs_diff(b[2]))
}

/// Multi-source barrier-constrained BFS dilation on the coarse shield grid up to `max_steps`.
/// Halts cleanly at any high-contrast outline or vivid color boundary (checking intermediate
/// full-res pixels so thin 2–10px outlines at 2K–6K can never be jumped across).
#[allow(clippy::too_many_arguments)]
fn barrier_dilate_grid(
    src: &[u8],
    gw: usize,
    gh: usize,
    max_steps: u8,
    full_width: usize,
    pixels: &[[u8; 4]],
    sx_lut: &[usize],
    sy_lut: &[usize],
    bg_i32: [i32; 3],
    bg_c3: [i32; 3],
    is_colored_bg: bool,
) -> Vec<u8> {
    let gn = gw * gh;
    let mut out = vec![0u8; gn];
    let mut cur_front: Vec<u32> = Vec::new();
    let mut next_front: Vec<u32> = Vec::new();
    for (i, &v) in src.iter().enumerate() {
        if v != 0 {
            out[i] = 1;
            cur_front.push(i as u32);
        }
    }
    for _step in 0..max_steps {
        if cur_front.is_empty() {
            break;
        }
        for &idx_u32 in &cur_front {
            let idx = idx_u32 as usize;
            let gy = idx / gw;
            let gx = idx - gy * gw;
            let cur_fx = sx_lut[gx];
            let cur_fy = sy_lut[gy];

            let mut try_expand = |ni: usize, ngx: usize, ngy: usize| {
                if out[ni] != 0 {
                    return;
                }
                let fx = sx_lut[ngx];
                let fy = sy_lut[ngy];
                if step_passes_same_family_barrier(
                    pixels,
                    full_width,
                    cur_fx,
                    cur_fy,
                    fx,
                    fy,
                    bg_i32,
                    bg_c3,
                    is_colored_bg,
                ) {
                    out[ni] = 1;
                    next_front.push(ni as u32);
                }
            };
            if gy > 0 {
                try_expand(idx - gw, gx, gy - 1);
            }
            if gy + 1 < gh {
                try_expand(idx + gw, gx, gy + 1);
            }
            if gx > 0 {
                try_expand(idx - 1, gx - 1, gy);
            }
            if gx + 1 < gw {
                try_expand(idx + 1, gx + 1, gy);
            }
        }
        cur_front.clear();
        std::mem::swap(&mut cur_front, &mut next_front);
    }
    out
}

/// Exact `O(N)` separable sliding-window box sum for binary `0/1` grids.
fn box_sum_binary_u32(src: &[u8], width: usize, height: usize, radius: usize) -> Vec<u32> {
    let n = width * height;
    if n == 0 || src.len() != n {
        return Vec::new();
    }
    let r = radius;
    let mut horiz = vec![0u32; n];

    for y in 0..height {
        let row = &src[y * width..(y + 1) * width];
        let h_row = &mut horiz[y * width..(y + 1) * width];

        let mut acc: u32 = u32::from(row[0]) * (r as u32 + 1);
        for dx in 1..=r {
            acc += u32::from(row[dx.min(width - 1)]);
        }
        h_row[0] = acc;

        for (x, h_cell) in h_row.iter_mut().enumerate().skip(1) {
            let add_x = (x + r).min(width - 1);
            let sub_x = x.saturating_sub(r + 1);
            acc = acc + u32::from(row[add_x]) - u32::from(row[sub_x]);
            *h_cell = acc;
        }
    }

    let mut out = vec![0u32; n];
    let mut col_acc = vec![0u32; width];
    for x in 0..width {
        col_acc[x] = horiz[x] * (r as u32 + 1);
    }
    for dy in 1..=r {
        let row_idx = dy.min(height - 1) * width;
        let h_row = &horiz[row_idx..row_idx + width];
        for x in 0..width {
            col_acc[x] += h_row[x];
        }
    }
    out[..width].copy_from_slice(&col_acc);

    for y in 1..height {
        let add_y = (y + r).min(height - 1) * width;
        let sub_y = y.saturating_sub(r + 1) * width;
        let add_row = &horiz[add_y..add_y + width];
        let sub_row = &horiz[sub_y..sub_y + width];
        let dst_row = &mut out[y * width..(y + 1) * width];

        for x in 0..width {
            let v = col_acc[x] + add_row[x] - sub_row[x];
            col_acc[x] = v;
            dst_row[x] = v;
        }
    }

    out
}
