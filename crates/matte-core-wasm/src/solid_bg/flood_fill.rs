//! High-speed full-resolution Scanline Span Flood Fill (const-generic chroma guard,
//! 1px crop-frame rescue) and component-level interior hole classification with
//! strict AI consensus (`mean_ai < 15`) and Shaded-White Specular Highlight Guard.

use super::border_profile::{rgb_chroma_u8, rgb_dist_sq_i32};
use super::{STATE_BG, STATE_FG, STATE_HOLE_VISITED};

const MIN_INTERIOR_HOLE_PX: usize = 2;
const MIN_AI_HOLE_PX: usize = 4;
const AI_HOLE_STRICT_MEAN_MAX: u64 = 15;
const AI_HOLE_SEED_PREFILTER_MAX: u8 = 24;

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

/// High-speed Scanline Span Flood Fill from all 4 borders at full native resolution.
/// Const-generic `CHECK_CHROMA` + slice-zipped neighbor scans eliminate per-pixel bounds
/// checks across the 16.7M pixel loop (`< 65ms` at 3840x4352).
#[inline(never)]
pub(super) fn scanline_flood_fill<const CHECK_CHROMA: bool>(
    width: usize,
    height: usize,
    pixels: &[[u8; 4]],
    state: &mut [u8],
    bg_i32: [i32; 3],
    tight_bg_tol_sq_i32: i32,
    max_bg_chroma_u8: u8,
) -> Vec<(u32, u32, u32, u8)> {
    let Some(n) = width.checked_mul(height) else {
        return Vec::new();
    };
    if pixels.len() < n || state.len() < n || n == 0 {
        return Vec::new();
    }
    let pixels = &pixels[..n];
    let state = &mut state[..n];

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

    // Crop-frame rescue: if an outer edge is blocked (<15% BG hits — e.g. 1-2px screenshot border)
    // while the inset=2 line is >=75% solid BG, seed from inset=2 so Flood Fill isn't locked out.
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
    hq: &mut Vec<u32>,
    interior_bg_pixels: &mut Vec<u32>,
    any_kept_interior: &mut bool,
) {
    hq.clear();
    let mut h_head = 0usize;
    let mut ai_sum = 0u64;
    state[start] = STATE_HOLE_VISITED;
    hq.push(start as u32);

    while h_head < hq.len() {
        let idx = hq[h_head] as usize;
        h_head += 1;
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

    let comp_len = hq.len();
    let mut should_cut = if remove_all_interior_holes {
        comp_len >= MIN_INTERIOR_HOLE_PX
    } else {
        let mean_ai = ai_sum / comp_len.max(1) as u64;
        comp_len >= MIN_AI_HOLE_PX && mean_ai < AI_HOLE_STRICT_MEAN_MAX
    };

    // Shaded-white specular highlight guard (e.g. bright #FFFFFF highlight on cool-gray shaded sock)
    if should_cut && !remove_all_interior_holes && is_light_bg {
        let max_highlight_px = (220.0 * scale * scale) as usize;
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
    state: &mut [u8],
    bg_i32: [i32; 3],
    tight_bg_tol_sq_i32: i32,
    max_bg_chroma_u8: u8,
    remove_all_interior_holes: bool,
    is_light_bg: bool,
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

    if remove_all_interior_holes {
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
                    state,
                    bg_i32,
                    tight_bg_tol_sq_i32,
                    max_bg_chroma_u8,
                    true,
                    is_light_bg,
                    scale,
                    &mut hq,
                    &mut interior_bg_pixels,
                    &mut any_kept_interior,
                );
            }
        }
    } else {
        // Fast chunked prefilter avoids allocating `hole_seeds` while staying bounds-check-free
        // on 16.7M+ pixel scans when no AI-confirmed hole candidates exist in a 64-pixel span.
        let mut base = 0usize;
        while base < n {
            let end = (base + 64).min(n);
            let has_candidate = state[base..end]
                .iter()
                .zip(&coarse_alpha[base..end])
                .any(|(&st, &ca)| st == STATE_FG && ca < AI_HOLE_SEED_PREFILTER_MAX);
            if has_candidate {
                for start in base..end {
                    if state[start] == STATE_FG
                        && coarse_alpha[start] < AI_HOLE_SEED_PREFILTER_MAX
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
                            state,
                            bg_i32,
                            tight_bg_tol_sq_i32,
                            max_bg_chroma_u8,
                            false,
                            is_light_bg,
                            scale,
                            &mut hq,
                            &mut interior_bg_pixels,
                            &mut any_kept_interior,
                        );
                    }
                }
            }
            base = end;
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
