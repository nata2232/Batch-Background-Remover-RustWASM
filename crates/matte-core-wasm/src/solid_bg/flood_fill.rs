//! High-speed full-resolution Scanline Span Flood Fill (const-generic chroma guard,
//! 1px crop-frame rescue) and component-level interior hole classification with
//! strict AI consensus (`mean_ai < 15`) and Shaded-White Specular Highlight Guard.

use super::ai_shield::AiToneShield;
use super::bg_field::StudioBgField;
use super::border_profile::{rgb_chroma_u8, rgb_dist_sq_i32};
use super::edt::{compute_bounded_edt_px, EDT_MAX_RADIUS};
use super::{STATE_BG, STATE_FG, STATE_HOLE_VISITED};

const MIN_INTERIOR_HOLE_PX: usize = 2;
const MIN_AI_HOLE_PX: usize = 4;
const AI_HOLE_STRICT_MEAN_MAX: u64 = 15;
const AI_HOLE_SEED_PREFILTER_MAX: u8 = 24;
const AI_HOLE_ZERO_ALPHA_MAX: u8 = 10;
const TOPO_PARTIAL_AI_MEAN_MAX: u64 = 195;
const TOPO_WALL_MIN_NORM_MAX: f32 = 48.0;
const TOPO_WALL_MED_NORM_MAX: f32 = 85.0;

#[inline(always)]
pub(super) fn is_strict_bg_pixel(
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

#[inline(always)]
fn is_strict_bg_at(
    x: usize,
    y: usize,
    px: [u8; 4],
    bg_i32: [i32; 3],
    bg_field: Option<&StudioBgField>,
    tight_bg_tol_sq_i32: i32,
    max_bg_chroma_u8: u8,
) -> bool {
    let d2 = if let Some(field) = bg_field {
        field.bg_dist_sq_i32(x, y, px)
    } else {
        rgb_dist_sq_i32(px[0], px[1], px[2], bg_i32)
    };
    if d2 > tight_bg_tol_sq_i32 {
        return false;
    }
    if max_bg_chroma_u8 < 255 && rgb_chroma_u8(px[0], px[1], px[2]) > max_bg_chroma_u8 {
        return false;
    }
    true
}

/// High-speed Scanline Span Flood Fill from all 4 borders at full native resolution.
/// Const-generic `CHECK_CHROMA` + `USE_SHIELD` + slice-zipped neighbor scans eliminate per-pixel
/// bounds checks and keep zero overhead when `AiToneShield` is inactive (`< 65ms` at 3840x4352).
#[inline(never)]
#[allow(clippy::too_many_arguments)]
pub(super) fn scanline_flood_fill<const CHECK_CHROMA: bool, const USE_SHIELD: bool>(
    width: usize,
    height: usize,
    pixels: &[[u8; 4]],
    coarse_alpha: &[u8],
    shield: &AiToneShield,
    state: &mut [u8],
    bg_i32: [i32; 3],
    tight_bg_tol_sq_i32: i32,
    max_bg_chroma_u8: u8,
) -> Vec<(u32, u32, u32, u8)> {
    let Some(n) = width.checked_mul(height) else {
        return Vec::new();
    };
    if pixels.len() < n || coarse_alpha.len() < n || state.len() < n || n == 0 {
        return Vec::new();
    }
    let pixels = &pixels[..n];
    let coarse_alpha = &coarse_alpha[..n];
    let state = &mut state[..n];

    #[inline(always)]
    #[allow(clippy::too_many_arguments)]
    fn matches_bg<const CHK: bool, const SHD: bool>(
        x: usize,
        y: usize,
        px: [u8; 4],
        ai: u8,
        shield: &AiToneShield,
        bg_i32: [i32; 3],
        tol_sq: i32,
        max_ch: u8,
    ) -> bool {
        if SHD && shield.blocks_bg_flood(x, y, ai) {
            return false;
        }
        if rgb_dist_sq_i32(px[0], px[1], px[2], bg_i32) > tol_sq {
            return false;
        }
        if CHK && rgb_chroma_u8(px[0], px[1], px[2]) > max_ch {
            return false;
        }
        true
    }

    let mut span_stack: Vec<(u32, u32)> =
        Vec::with_capacity(height.saturating_mul(4).min(n).min(65_536));
    let mut top_hits = 0usize;
    let mut bot_hits = 0usize;
    let mut left_hits = 0usize;
    let mut right_hits = 0usize;

    for x in 0..width {
        if state[x] == STATE_FG
            && matches_bg::<CHECK_CHROMA, USE_SHIELD>(
                x,
                0,
                pixels[x],
                coarse_alpha[x],
                shield,
                bg_i32,
                tight_bg_tol_sq_i32,
                max_bg_chroma_u8,
            )
        {
            span_stack.push((0, x as u32));
            top_hits += 1;
        }
        let bot_y = height - 1;
        let bot = bot_y * width + x;
        if state[bot] == STATE_FG
            && matches_bg::<CHECK_CHROMA, USE_SHIELD>(
                x,
                bot_y,
                pixels[bot],
                coarse_alpha[bot],
                shield,
                bg_i32,
                tight_bg_tol_sq_i32,
                max_bg_chroma_u8,
            )
        {
            span_stack.push((bot_y as u32, x as u32));
            bot_hits += 1;
        }
    }
    for y in 1..height.saturating_sub(1) {
        let left = y * width;
        if state[left] == STATE_FG
            && matches_bg::<CHECK_CHROMA, USE_SHIELD>(
                0,
                y,
                pixels[left],
                coarse_alpha[left],
                shield,
                bg_i32,
                tight_bg_tol_sq_i32,
                max_bg_chroma_u8,
            )
        {
            span_stack.push((y as u32, 0));
            left_hits += 1;
        }
        let right_x = width - 1;
        let right = left + right_x;
        if state[right] == STATE_FG
            && matches_bg::<CHECK_CHROMA, USE_SHIELD>(
                right_x,
                y,
                pixels[right],
                coarse_alpha[right],
                shield,
                bg_i32,
                tight_bg_tol_sq_i32,
                max_bg_chroma_u8,
            )
        {
            span_stack.push((y as u32, right_x as u32));
            right_hits += 1;
        }
    }

    // Crop-frame rescue: if an outer edge is blocked (<15% BG hits — e.g. 1-2px screenshot border)
    // while the inset=2 line is >=75% solid BG, seed from inset=2 so Flood Fill isn't locked out.
    if width >= 32 && height >= 32 {
        let inset = 2usize;
        if top_hits * 20 < width * 3 {
            let row = inset * width;
            let hits = (inset..width - inset)
                .filter(|&x| {
                    matches_bg::<CHECK_CHROMA, USE_SHIELD>(
                        x,
                        inset,
                        pixels[row + x],
                        coarse_alpha[row + x],
                        shield,
                        bg_i32,
                        tight_bg_tol_sq_i32,
                        max_bg_chroma_u8,
                    )
                })
                .count();
            if hits * 4 >= (width - inset * 2) * 3 {
                for x in inset..width - inset {
                    if matches_bg::<CHECK_CHROMA, USE_SHIELD>(
                        x,
                        inset,
                        pixels[row + x],
                        coarse_alpha[row + x],
                        shield,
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
                    matches_bg::<CHECK_CHROMA, USE_SHIELD>(
                        x,
                        by,
                        pixels[row + x],
                        coarse_alpha[row + x],
                        shield,
                        bg_i32,
                        tight_bg_tol_sq_i32,
                        max_bg_chroma_u8,
                    )
                })
                .count();
            if hits * 4 >= (width - inset * 2) * 3 {
                for x in inset..width - inset {
                    if matches_bg::<CHECK_CHROMA, USE_SHIELD>(
                        x,
                        by,
                        pixels[row + x],
                        coarse_alpha[row + x],
                        shield,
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
                    let idx = y * width + inset;
                    matches_bg::<CHECK_CHROMA, USE_SHIELD>(
                        inset,
                        y,
                        pixels[idx],
                        coarse_alpha[idx],
                        shield,
                        bg_i32,
                        tight_bg_tol_sq_i32,
                        max_bg_chroma_u8,
                    )
                })
                .count();
            if hits * 4 >= (height - inset * 2) * 3 {
                for y in inset..height - inset {
                    let idx = y * width + inset;
                    if matches_bg::<CHECK_CHROMA, USE_SHIELD>(
                        inset,
                        y,
                        pixels[idx],
                        coarse_alpha[idx],
                        shield,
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
                    let idx = y * width + rx;
                    matches_bg::<CHECK_CHROMA, USE_SHIELD>(
                        rx,
                        y,
                        pixels[idx],
                        coarse_alpha[idx],
                        shield,
                        bg_i32,
                        tight_bg_tol_sq_i32,
                        max_bg_chroma_u8,
                    )
                })
                .count();
            if hits * 4 >= (height - inset * 2) * 3 {
                for y in inset..height - inset {
                    let idx = y * width + rx;
                    if matches_bg::<CHECK_CHROMA, USE_SHIELD>(
                        rx,
                        y,
                        pixels[idx],
                        coarse_alpha[idx],
                        shield,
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

    let mut bg_spans: Vec<(u32, u32, u32, u8)> = Vec::with_capacity(height.min(65_536));

    while let Some((y_u32, sx_u32)) = span_stack.pop() {
        let y = y_u32 as usize;
        let row = y * width;
        let sx = sx_u32 as usize;
        if state[row + sx] == STATE_BG {
            continue;
        }
        if !matches_bg::<CHECK_CHROMA, USE_SHIELD>(
            sx,
            y,
            pixels[row + sx],
            coarse_alpha[row + sx],
            shield,
            bg_i32,
            tight_bg_tol_sq_i32,
            max_bg_chroma_u8,
        ) {
            continue;
        }

        let row_state = &state[row..row + width];
        let row_px = &pixels[row..row + width];
        let row_ai = if USE_SHIELD {
            &coarse_alpha[row..row + width]
        } else {
            &[]
        };

        let mut xl = sx;
        if USE_SHIELD {
            while xl > 0
                && row_state[xl - 1] == STATE_FG
                && matches_bg::<CHECK_CHROMA, true>(
                    xl - 1,
                    y,
                    row_px[xl - 1],
                    row_ai[xl - 1],
                    shield,
                    bg_i32,
                    tight_bg_tol_sq_i32,
                    max_bg_chroma_u8,
                )
            {
                xl -= 1;
            }
        } else {
            while xl > 0
                && row_state[xl - 1] == STATE_FG
                && matches_bg::<CHECK_CHROMA, false>(
                    0,
                    0,
                    row_px[xl - 1],
                    0,
                    shield,
                    bg_i32,
                    tight_bg_tol_sq_i32,
                    max_bg_chroma_u8,
                )
            {
                xl -= 1;
            }
        }
        let mut xr = sx;
        if USE_SHIELD {
            while xr + 1 < width
                && row_state[xr + 1] == STATE_FG
                && matches_bg::<CHECK_CHROMA, true>(
                    xr + 1,
                    y,
                    row_px[xr + 1],
                    row_ai[xr + 1],
                    shield,
                    bg_i32,
                    tight_bg_tol_sq_i32,
                    max_bg_chroma_u8,
                )
            {
                xr += 1;
            }
        } else {
            while xr + 1 < width
                && row_state[xr + 1] == STATE_FG
                && matches_bg::<CHECK_CHROMA, false>(
                    0,
                    0,
                    row_px[xr + 1],
                    0,
                    shield,
                    bg_i32,
                    tight_bg_tol_sq_i32,
                    max_bg_chroma_u8,
                )
            {
                xr += 1;
            }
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
            let up_y_usize = y - 1;
            let up_start = row - width + xl;
            let up_end = row - width + xr;
            let up_y = up_y_usize as u32;
            let mut in_run = false;
            let mut saw_non_bg = false;
            if USE_SHIELD {
                for (x_cur, ((&st, &px), &ai)) in (xl..=xr).zip(
                    state[up_start..=up_end]
                        .iter()
                        .zip(&pixels[up_start..=up_end])
                        .zip(&coarse_alpha[up_start..=up_end]),
                ) {
                    if st == STATE_BG {
                        in_run = false;
                    } else if st == STATE_FG
                        && matches_bg::<CHECK_CHROMA, true>(
                            x_cur,
                            up_y_usize,
                            px,
                            ai,
                            shield,
                            bg_i32,
                            tight_bg_tol_sq_i32,
                            max_bg_chroma_u8,
                        )
                    {
                        if !in_run {
                            span_stack.push((up_y, x_cur as u32));
                            in_run = true;
                        }
                    } else {
                        in_run = false;
                        saw_non_bg = true;
                    }
                }
            } else {
                for (x_cur, (&st, &px)) in (xl as u32..).zip(
                    state[up_start..=up_end]
                        .iter()
                        .zip(&pixels[up_start..=up_end]),
                ) {
                    if st == STATE_BG {
                        in_run = false;
                    } else if st == STATE_FG
                        && matches_bg::<CHECK_CHROMA, false>(
                            0,
                            0,
                            px,
                            0,
                            shield,
                            bg_i32,
                            tight_bg_tol_sq_i32,
                            max_bg_chroma_u8,
                        )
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
            }
            if saw_non_bg {
                flags |= 4;
            }
        }
        if y + 1 < height {
            let dn_y_usize = y + 1;
            let dn_start = row + width + xl;
            let dn_end = row + width + xr;
            let dn_y = dn_y_usize as u32;
            let mut in_run = false;
            let mut saw_non_bg = false;
            if USE_SHIELD {
                for (x_cur, ((&st, &px), &ai)) in (xl..=xr).zip(
                    state[dn_start..=dn_end]
                        .iter()
                        .zip(&pixels[dn_start..=dn_end])
                        .zip(&coarse_alpha[dn_start..=dn_end]),
                ) {
                    if st == STATE_BG {
                        in_run = false;
                    } else if st == STATE_FG
                        && matches_bg::<CHECK_CHROMA, true>(
                            x_cur,
                            dn_y_usize,
                            px,
                            ai,
                            shield,
                            bg_i32,
                            tight_bg_tol_sq_i32,
                            max_bg_chroma_u8,
                        )
                    {
                        if !in_run {
                            span_stack.push((dn_y, x_cur as u32));
                            in_run = true;
                        }
                    } else {
                        in_run = false;
                        saw_non_bg = true;
                    }
                }
            } else {
                for (x_cur, (&st, &px)) in (xl as u32..).zip(
                    state[dn_start..=dn_end]
                        .iter()
                        .zip(&pixels[dn_start..=dn_end]),
                ) {
                    if st == STATE_BG {
                        in_run = false;
                    } else if st == STATE_FG
                        && matches_bg::<CHECK_CHROMA, false>(
                            0,
                            0,
                            px,
                            0,
                            shield,
                            bg_i32,
                            tight_bg_tol_sq_i32,
                            max_bg_chroma_u8,
                        )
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

/// Scanline span flood fill using a spatially varying [`StudioBgField`] (`B(x, y)`) for smooth
/// studio lighting gradients, softbox vignettes, and cyclorama backdrops.
#[inline(never)]
#[allow(clippy::too_many_arguments)]
pub(super) fn scanline_flood_fill_with_field(
    width: usize,
    height: usize,
    pixels: &[[u8; 4]],
    coarse_alpha: &[u8],
    shield: &AiToneShield,
    state: &mut [u8],
    field: &StudioBgField,
    tight_bg_tol_sq_i32: i32,
    max_bg_chroma_u8: u8,
) -> Vec<(u32, u32, u32, u8)> {
    let Some(n) = width.checked_mul(height) else {
        return Vec::new();
    };
    if pixels.len() < n || coarse_alpha.len() < n || state.len() < n || n == 0 {
        return Vec::new();
    }
    let pixels = &pixels[..n];
    let coarse_alpha = &coarse_alpha[..n];
    let state = &mut state[..n];
    let use_shield = shield.is_active();
    let check_chroma = max_bg_chroma_u8 < 255;

    let matches_xy = |x: usize, y: usize, px: [u8; 4], ai: u8| -> bool {
        if use_shield && shield.blocks_bg_flood(x, y, ai) {
            return false;
        }
        if field.bg_dist_sq_i32(x, y, px) > tight_bg_tol_sq_i32 {
            return false;
        }
        if check_chroma && rgb_chroma_u8(px[0], px[1], px[2]) > max_bg_chroma_u8 {
            return false;
        }
        true
    };

    let mut span_stack: Vec<(u32, u32)> =
        Vec::with_capacity(height.saturating_mul(4).min(n).min(65_536));
    for x in 0..width {
        if state[x] == STATE_FG && matches_xy(x, 0, pixels[x], coarse_alpha[x]) {
            span_stack.push((0, x as u32));
        }
        let bot_y = height - 1;
        let bot = bot_y * width + x;
        if state[bot] == STATE_FG && matches_xy(x, bot_y, pixels[bot], coarse_alpha[bot]) {
            span_stack.push((bot_y as u32, x as u32));
        }
    }
    for y in 1..height.saturating_sub(1) {
        let left = y * width;
        if state[left] == STATE_FG && matches_xy(0, y, pixels[left], coarse_alpha[left]) {
            span_stack.push((y as u32, 0));
        }
        let right_x = width - 1;
        let right = left + right_x;
        if state[right] == STATE_FG && matches_xy(right_x, y, pixels[right], coarse_alpha[right]) {
            span_stack.push((y as u32, right_x as u32));
        }
    }

    let mut bg_spans: Vec<(u32, u32, u32, u8)> = Vec::with_capacity(height.min(65_536));
    while let Some((y_u32, sx_u32)) = span_stack.pop() {
        let y = y_u32 as usize;
        let row = y * width;
        let sx = sx_u32 as usize;
        if state[row + sx] == STATE_BG || !matches_xy(sx, y, pixels[row + sx], coarse_alpha[row + sx])
        {
            continue;
        }

        let mut xl = sx;
        while xl > 0
            && state[row + xl - 1] == STATE_FG
            && matches_xy(xl - 1, y, pixels[row + xl - 1], coarse_alpha[row + xl - 1])
        {
            xl -= 1;
        }
        let mut xr = sx;
        while xr + 1 < width
            && state[row + xr + 1] == STATE_FG
            && matches_xy(xr + 1, y, pixels[row + xr + 1], coarse_alpha[row + xr + 1])
        {
            xr += 1;
        }

        let mut flags = 0u8;
        if xl > 0 && state[row + xl - 1] == STATE_FG {
            flags |= 1;
        }
        if xr + 1 < width && state[row + xr + 1] == STATE_FG {
            flags |= 2;
        }
        state[row + xl..=row + xr].fill(STATE_BG);

        if y > 0 {
            let up_y = y - 1;
            let up_row = row - width;
            let mut in_run = false;
            let mut saw_non_bg = false;
            for x in xl..=xr {
                let st = state[up_row + x];
                if st == STATE_BG {
                    in_run = false;
                } else if st == STATE_FG
                    && matches_xy(x, up_y, pixels[up_row + x], coarse_alpha[up_row + x])
                {
                    if !in_run {
                        span_stack.push((up_y as u32, x as u32));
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
            let dn_y = y + 1;
            let dn_row = row + width;
            let mut in_run = false;
            let mut saw_non_bg = false;
            for x in xl..=xr {
                let st = state[dn_row + x];
                if st == STATE_BG {
                    in_run = false;
                } else if st == STATE_FG
                    && matches_xy(x, dn_y, pixels[dn_row + x], coarse_alpha[dn_row + x])
                {
                    if !in_run {
                        span_stack.push((dn_y as u32, x as u32));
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

#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn flood_interior_hole_component(
    start: usize,
    width: usize,
    height: usize,
    pixels: &[[u8; 4]],
    coarse_alpha: &[u8],
    shield: &AiToneShield,
    state: &mut [u8],
    edt_ext: &[u8],
    edt_cap: u8,
    bg_i32: [i32; 3],
    bg_field: Option<&StudioBgField>,
    tight_bg_tol_sq_i32: i32,
    max_bg_chroma_u8: u8,
    remove_all_interior_holes: bool,
    is_light_bg: bool,
    is_dark_bg: bool,
    scale: f32,
    hq: &mut Vec<u32>,
    interior_bg_pixels: &mut Vec<u32>,
    any_kept_interior: &mut bool,
) {
    hq.clear();
    let mut h_head = 0usize;
    let mut ai_sum = 0u64;
    let mut zero_ai_count = 0usize;
    let mut checker_b1_hits = 0usize;
    let mut checker_b2_hits = 0usize;
    let mut checker_flat_hits = 0usize;
    let is_checker = bg_field.is_some_and(StudioBgField::is_checkerboard);
    let is_unphased_checker = bg_field.is_some_and(StudioBgField::is_unphased_checkerboard);
    state[start] = STATE_HOLE_VISITED;
    hq.push(start as u32);

    while h_head < hq.len() {
        let idx = hq[h_head] as usize;
        h_head += 1;
        let ai_v = coarse_alpha[idx];
        ai_sum += u64::from(ai_v);
        if ai_v <= AI_HOLE_ZERO_ALPHA_MAX {
            zero_ai_count += 1;
        }

        let y = idx / width;
        let x = idx - y * width;
        if is_checker {
            if let Some(field) = bg_field {
                if let Some(is_b1) = field.checkerboard_tile_parity(x, y, pixels[idx]) {
                    if is_b1 {
                        checker_b1_hits += 1;
                    } else {
                        checker_b2_hits += 1;
                    }
                    if is_unphased_checker && x + 1 < width && y + 1 < height {
                        let p0 = pixels[idx];
                        let px1 = pixels[idx + 1];
                        let py1 = pixels[idx + width];
                        let gx = p0[0].abs_diff(px1[0]).max(p0[1].abs_diff(px1[1])).max(p0[2].abs_diff(px1[2]));
                        let gy = p0[0].abs_diff(py1[0]).max(p0[1].abs_diff(py1[1])).max(p0[2].abs_diff(py1[2]));
                        if gx <= 6 && gy <= 6 {
                            checker_flat_hits += 1;
                        }
                    }
                }
            }
        }

        if y > 0 {
            let ni = idx - width;
            if state[ni] == STATE_FG
                && !shield.blocks_interior_hole(x, y - 1, coarse_alpha[ni])
                && is_strict_bg_at(
                    x,
                    y - 1,
                    pixels[ni],
                    bg_i32,
                    bg_field,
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
                && !shield.blocks_interior_hole(x, y + 1, coarse_alpha[ni])
                && is_strict_bg_at(
                    x,
                    y + 1,
                    pixels[ni],
                    bg_i32,
                    bg_field,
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
                && !shield.blocks_interior_hole(x - 1, y, coarse_alpha[ni])
                && is_strict_bg_at(
                    x - 1,
                    y,
                    pixels[ni],
                    bg_i32,
                    bg_field,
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
                && !shield.blocks_interior_hole(x + 1, y, coarse_alpha[ni])
                && is_strict_bg_at(
                    x + 1,
                    y,
                    pixels[ni],
                    bg_i32,
                    bg_field,
                    tight_bg_tol_sq_i32,
                    max_bg_chroma_u8,
                )
            {
                state[ni] = STATE_HOLE_VISITED;
                hq.push(ni as u32);
            }
        }
    }

    let comp_len = hq.len();
    let proven_checker_hole = if !is_checker {
        false
    } else if !is_unphased_checker {
        checker_b1_hits >= 4 && checker_b2_hits >= 4
    } else {
        // AI phase-slipped checkerboard proof: pocket must contain BOTH dark (B1) and light (B2)
        // tiles with strong flat-tile concentration (rejects single-tone white fills and
        // high-frequency neutral embroidery/fur textures!).
        let total_hits = checker_b1_hits + checker_b2_hits;
        let min_hits = checker_b1_hits.min(checker_b2_hits);
        min_hits >= 10
            && total_hits.saturating_mul(100) >= comp_len.saturating_mul(55)
            && min_hits.saturating_mul(100) >= comp_len.saturating_mul(12)
            && checker_flat_hits.saturating_mul(100) >= comp_len.saturating_mul(42)
    };
    let mut should_cut = if remove_all_interior_holes {
        comp_len >= MIN_INTERIOR_HOLE_PX
    } else if proven_checker_hole {
        // M3 Dual-Tile Proof: enclosed pocket contains both B1 & B2 flat checkerboard tiles!
        true
    } else {
        let mean_ai = ai_sum / comp_len.max(1) as u64;
        let strict_ai = comp_len >= MIN_AI_HOLE_PX && mean_ai < AI_HOLE_STRICT_MEAN_MAX;
        // Patent-Free Topological Partial-AI Hole Rescue (M2):
        // Rescues real frame/letter pockets where 1024px BiRefNet blurred the rim (`mean_ai` 15..195)
        // yet clearly saw transparent background inside (`>= 15%` pixels with `coarse_alpha <= 10`)
        // AND exact Meijster exterior EDT confirms a bounded enclosing wall (`wall_min/scale <= 48`,
        // `wall_med/scale <= 85`), while never cutting deep `ai=254` white text, emblem shields,
        // hair shadows, or uncertain `ai=24` shoe toes (`zero_ai_count == 0`).
        let topo_partial_ai = if !strict_ai
            && comp_len >= MIN_AI_HOLE_PX
            && edt_cap > 0
            && edt_ext.len() >= width * height
            && mean_ai <= TOPO_PARTIAL_AI_MEAN_MAX
            && zero_ai_count.saturating_mul(100) >= comp_len.saturating_mul(15)
        {
            let mut wall_hist = [0u32; 256];
            let mut rim_cnt = 0u32;
            let mut wall_min = edt_cap;
            for &c_idx in hq.iter() {
                let idx = c_idx as usize;
                let y = idx / width;
                let x = idx - y * width;
                let on_rim = (y > 0 && state[idx - width] == STATE_FG)
                    || (y + 1 < height && state[idx + width] == STATE_FG)
                    || (x > 0 && state[idx - 1] == STATE_FG)
                    || (x + 1 < width && state[idx + 1] == STATE_FG);
                if on_rim {
                    let d = edt_ext[idx].min(edt_cap);
                    if d < wall_min {
                        wall_min = d;
                    }
                    wall_hist[usize::from(d)] += 1;
                    rim_cnt += 1;
                }
            }
            if rim_cnt > 0 && wall_min < edt_cap {
                let half_target = rim_cnt.div_ceil(2);
                let mut acc = 0u32;
                let mut wall_med = edt_cap;
                for (d_val, &cnt) in wall_hist.iter().enumerate() {
                    acc += cnt;
                    if acc >= half_target {
                        wall_med = d_val as u8;
                        break;
                    }
                }
                let wall_min_norm = f32::from(wall_min) / scale;
                let wall_med_norm = f32::from(wall_med) / scale;
                wall_min_norm <= TOPO_WALL_MIN_NORM_MAX
                    && ((wall_med < edt_cap && wall_med_norm <= TOPO_WALL_MED_NORM_MAX)
                        || (wall_med == edt_cap
                            && (wall_min_norm <= 30.0
                                || zero_ai_count.saturating_mul(2) >= comp_len)))
            } else {
                false
            }
        } else {
            false
        };
        strict_ai || topo_partial_ai
    };

    // Shaded-white specular highlight guard (e.g. bright #FFFFFF highlight on cool-gray shaded sock/lace).
    // Never override a verified dual-phase M3 checkerboard hole.
    if should_cut && !remove_all_interior_holes && !proven_checker_hole && is_light_bg {
        let max_highlight_px = ((180.0 * scale * scale).min(2400.0)) as usize;
        if comp_len <= max_highlight_px {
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

            for &c_idx in hq.iter() {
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
                    if is_shaded_white_gray(pixels[idx - probe_off], bg_i32, tight_bg_tol_sq_i32) {
                        shaded_gray_hits += 1;
                    }
                }
                if x + probe_off < width && state[idx + 1] == STATE_FG {
                    border_probes += 1;
                    if is_shaded_white_gray(pixels[idx + probe_off], bg_i32, tight_bg_tol_sq_i32) {
                        shaded_gray_hits += 1;
                    }
                }
            }

            if border_probes >= 4 && shaded_gray_hits * 10 >= border_probes * 3 {
                should_cut = false;
            }
        }
    }

    // Dark-BG Thin Ink Crevice Guard: on pure/near-black backgrounds where `#000` is also the
    // illustration ink color, protect narrow enclosed crevices (claw scale lines, petal outlines,
    // flower center stamen pockets) when AI did NOT detect the surrounding object (`border_ai < 15`),
    // using exact scale-invariant hydraulic thickness (`area / perim_edges / scale`) and
    // isoperimetric elongation (`perim_edges^2 / area`) so compact letter counters (`>= 3px` norm)
    // cut identically across 1K..6K while thin ink grooves stay sealed across all scales.
    if should_cut && !remove_all_interior_holes && is_dark_bg {
        let mut border_ai_sum = 0u64;
        let mut border_ai_cnt = 0u64;
        for &c_idx in hq.iter() {
            let idx = c_idx as usize;
            let y = idx / width;
            let x = idx - y * width;
            if y > 0 && state[idx - width] == STATE_FG {
                border_ai_sum += u64::from(coarse_alpha[idx - width]);
                border_ai_cnt += 1;
            }
            if y + 1 < height && state[idx + width] == STATE_FG {
                border_ai_sum += u64::from(coarse_alpha[idx + width]);
                border_ai_cnt += 1;
            }
            if x > 0 && state[idx - 1] == STATE_FG {
                border_ai_sum += u64::from(coarse_alpha[idx - 1]);
                border_ai_cnt += 1;
            }
            if x + 1 < width && state[idx + 1] == STATE_FG {
                border_ai_sum += u64::from(coarse_alpha[idx + 1]);
                border_ai_cnt += 1;
            }
        }
        let border_mean_ai = border_ai_sum / border_ai_cnt.max(1);
        let perim_edges = border_ai_cnt.max(1) as f32;
        let area_f = comp_len.max(1) as f32;
        let hyd_norm = (area_f / perim_edges) / scale;
        let iso_ratio = (perim_edges * perim_edges) / area_f;
        let is_thin_ink_crevice = hyd_norm < 0.72 || (hyd_norm < 1.15 && iso_ratio >= 28.0);
        if border_mean_ai < AI_HOLE_STRICT_MEAN_MAX && is_thin_ink_crevice {
            should_cut = false;
        }
    }

    if should_cut {
        for &c_idx in hq.iter() {
            state[c_idx as usize] = STATE_BG;
        }
        // Only record perimeter pixels touching `STATE_FG` for narrow-band seeding (cuts hole RAM 5-20x)
        for &c_idx in hq.iter() {
            let idx = c_idx as usize;
            let y = idx / width;
            let x = idx - y * width;
            if (y > 0 && state[idx - width] == STATE_FG)
                || (y + 1 < height && state[idx + width] == STATE_FG)
                || (x > 0 && state[idx - 1] == STATE_FG)
                || (x + 1 < width && state[idx + 1] == STATE_FG)
            {
                interior_bg_pixels.push(c_idx);
            }
        }
    } else {
        *any_kept_interior = true;
    }
}

/// Detects component-level interior background holes (letter counters O/P/R/A, net squares,
/// geometric cutouts) while protecting AI-uncertain white subject parts and shaded highlights.
#[inline(never)]
#[allow(clippy::too_many_arguments)]
pub(super) fn detect_interior_holes(
    width: usize,
    height: usize,
    pixels: &[[u8; 4]],
    coarse_alpha: &[u8],
    shield: &AiToneShield,
    state: &mut [u8],
    edt_buf: &mut Vec<u8>,
    bg_i32: [i32; 3],
    bg_field: Option<&StudioBgField>,
    tight_bg_tol_sq_i32: i32,
    max_bg_chroma_u8: u8,
    remove_all_interior_holes: bool,
    is_light_bg: bool,
    is_dark_bg: bool,
    scale: f32,
) -> Vec<u32> {
    let Some(n) = width.checked_mul(height) else {
        return Vec::new();
    };
    if n == 0 || pixels.len() < n || coarse_alpha.len() < n || state.len() < n {
        return Vec::new();
    }
    let pixels = &pixels[..n];
    let coarse_alpha = &coarse_alpha[..n];
    let state = &mut state[..n];
    let mut interior_bg_pixels: Vec<u32> = Vec::new();
    let mut hq: Vec<u32> = Vec::new();
    let mut any_kept_interior = false;
    let mut edt_cap = 0u8;
    let is_checker = bg_field.is_some_and(StudioBgField::is_checkerboard);
    let matches_strict_idx = |idx: usize| -> bool {
        if let Some(field) = bg_field {
            let y = idx / width;
            let x = idx - y * width;
            is_strict_bg_at(
                x,
                y,
                pixels[idx],
                bg_i32,
                Some(field),
                tight_bg_tol_sq_i32,
                max_bg_chroma_u8,
            )
        } else {
            is_strict_bg_pixel(pixels[idx], bg_i32, tight_bg_tol_sq_i32, max_bg_chroma_u8)
        }
    };

    if remove_all_interior_holes || is_checker {
        let shield_active = shield.is_active();
        for start in 0..n {
            if state[start] == STATE_FG && matches_strict_idx(start) {
                if shield_active {
                    let sy = start / width;
                    let sx = start - sy * width;
                    if shield.blocks_interior_hole(sx, sy, coarse_alpha[start]) {
                        continue;
                    }
                }
                if !remove_all_interior_holes && edt_cap == 0 {
                    let cap = (96.0 * scale).ceil().clamp(64.0, f32::from(EDT_MAX_RADIUS)) as u8;
                    compute_bounded_edt_px(state, width, height, cap, edt_buf);
                    edt_cap = cap;
                }
                flood_interior_hole_component(
                    start,
                    width,
                    height,
                    pixels,
                    coarse_alpha,
                    shield,
                    state,
                    edt_buf,
                    edt_cap,
                    bg_i32,
                    bg_field,
                    tight_bg_tol_sq_i32,
                    max_bg_chroma_u8,
                    remove_all_interior_holes,
                    is_light_bg,
                    is_dark_bg,
                    scale,
                    &mut hq,
                    &mut interior_bg_pixels,
                    &mut any_kept_interior,
                );
            }
        }
    } else {
        // Fast SWAR u64 prefilter skips 8 pixels in 2 integer instructions whenever all 8 are
        // `STATE_BG` (`255`) / `STATE_HOLE_VISITED` (`254`) or all 8 have `coarse_alpha >= 128`
        // (> `AI_HOLE_SEED_PREFILTER_MAX = 24`), lazily computing exterior Meijster EDT ONLY on
        // the first real interior hole candidate.
        const HI_BIT_MASK: u64 = 0x8080_8080_8080_8080;
        const NON_FG_MASK: u64 = 0xFEFE_FEFE_FEFE_FEFE;
        let mut base = 0usize;
        while base + 8 <= n {
            let st_w = u64::from_ne_bytes([
                state[base],
                state[base + 1],
                state[base + 2],
                state[base + 3],
                state[base + 4],
                state[base + 5],
                state[base + 6],
                state[base + 7],
            ]);
            if (st_w & NON_FG_MASK) != NON_FG_MASK {
                let ai_w = u64::from_ne_bytes([
                    coarse_alpha[base],
                    coarse_alpha[base + 1],
                    coarse_alpha[base + 2],
                    coarse_alpha[base + 3],
                    coarse_alpha[base + 4],
                    coarse_alpha[base + 5],
                    coarse_alpha[base + 6],
                    coarse_alpha[base + 7],
                ]);
                if (ai_w & HI_BIT_MASK) != HI_BIT_MASK {
                    for start in base..base + 8 {
                        if state[start] == STATE_FG
                            && coarse_alpha[start] < AI_HOLE_SEED_PREFILTER_MAX
                            && matches_strict_idx(start)
                        {
                            if edt_cap == 0 {
                                let cap = (96.0 * scale)
                                    .ceil()
                                    .clamp(64.0, f32::from(EDT_MAX_RADIUS))
                                    as u8;
                                compute_bounded_edt_px(state, width, height, cap, edt_buf);
                                edt_cap = cap;
                            }
                            flood_interior_hole_component(
                                start,
                                width,
                                height,
                                pixels,
                                coarse_alpha,
                                shield,
                                state,
                                edt_buf,
                                edt_cap,
                                bg_i32,
                                bg_field,
                                tight_bg_tol_sq_i32,
                                max_bg_chroma_u8,
                                false,
                                is_light_bg,
                                is_dark_bg,
                                scale,
                                &mut hq,
                                &mut interior_bg_pixels,
                                &mut any_kept_interior,
                            );
                        }
                    }
                }
            }
            base += 8;
        }
        for start in base..n {
            if state[start] == STATE_FG
                && coarse_alpha[start] < AI_HOLE_SEED_PREFILTER_MAX
                && matches_strict_idx(start)
            {
                if edt_cap == 0 {
                    let cap = (96.0 * scale).ceil().clamp(64.0, f32::from(EDT_MAX_RADIUS)) as u8;
                    compute_bounded_edt_px(state, width, height, cap, edt_buf);
                    edt_cap = cap;
                }
                flood_interior_hole_component(
                    start,
                    width,
                    height,
                    pixels,
                    coarse_alpha,
                    shield,
                    state,
                    edt_buf,
                    edt_cap,
                    bg_i32,
                    bg_field,
                    tight_bg_tol_sq_i32,
                    max_bg_chroma_u8,
                    false,
                    is_light_bg,
                    is_dark_bg,
                    scale,
                    &mut hq,
                    &mut interior_bg_pixels,
                    &mut any_kept_interior,
                );
            }
        }
    }

    if any_kept_interior {
        for st in state.iter_mut() {
            if *st == STATE_HOLE_VISITED {
                *st = STATE_FG;
            }
        }
    }

    interior_bg_pixels
}
