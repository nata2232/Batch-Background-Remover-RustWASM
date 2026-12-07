use std::collections::VecDeque;

/// Matting pipeline mode selectable per batch or per image.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MattingMode {
    /// Natural photo pipeline: AI mask + Trimap-Constrained Guided Filter + Blur-Fusion Decontamination.
    PhotoAi = 0,
    /// Hybrid AI + Solid/Canvas Background pipeline for POD designs, logos, stickers & illustrations.
    SolidGraphic = 1,
}

impl MattingMode {
    pub fn from_code(code: u8) -> Self {
        match code {
            1 => Self::SolidGraphic,
            _ => Self::PhotoAi,
        }
    }
}

/// Configuration for the Solid / Graphic BG hybrid matting engine.
#[derive(Debug, Clone, Copy)]
pub struct SolidBgConfig {
    /// Multiplier on adaptive color tolerance (`0.75` tight, `1.0` balanced, `1.35` strong).
    pub tolerance: f32,
    /// When false (default), removes outer border-connected BG + AI-confirmed interior counters (O/P/R/A)
    /// while safely protecting sealed same-color interiors (e.g. white duck body, black eyes).
    /// When true, also removes all enclosed BG-colored pockets regardless of AI mask.
    pub remove_all_interior_holes: bool,
}

impl Default for SolidBgConfig {
    fn default() -> Self {
        Self {
            tolerance: 1.0,
            remove_all_interior_holes: false,
        }
    }
}

/// Robust perimeter color & uniformity profile of an image's outer 3px border ring.
#[derive(Debug, Clone, Copy)]
pub struct BorderBgProfile {
    pub is_uniform_bg: bool,
    pub bg_rgb: [f32; 3],
    pub inlier_ratio: f32,
    pub p90_inlier: f32,
    pub p95_inlier: f32,
    pub p99_inlier: f32,
    pub max_channel_std: f32,
}

const BORDER_RING_PX: usize = 3;
const MIN_INTERIOR_HOLE_PX: usize = 12;
const SOLID_UNMIX_DENOM_MIN: f32 = 0.15;

#[inline]
fn rgb_dist(r: f32, g: f32, b: f32, bg: [f32; 3]) -> f32 {
    let dr = r - bg[0];
    let dg = g - bg[1];
    let db = b - bg[2];
    (dr * dr + dg * dg + db * db).sqrt()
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

/// Analyzes the outer 3px perimeter ring of `rgba` to determine if the image sits on a
/// uniform solid or subtly textured canvas background (even if a subject touches up to ~35% of an edge).
pub fn analyze_border_background(rgba: &[u8], width: usize, height: usize) -> BorderBgProfile {
    let default_false = BorderBgProfile {
        is_uniform_bg: false,
        bg_rgb: [0.0, 0.0, 0.0],
        inlier_ratio: 0.0,
        p90_inlier: 255.0,
        p95_inlier: 255.0,
        p99_inlier: 255.0,
        max_channel_std: 255.0,
    };

    if width < 8 || height < 8 || rgba.len() != width * height * 4 {
        return default_false;
    }

    let pixels: &[[u8; 4]] = bytemuck::cast_slice(rgba);
    let ring = BORDER_RING_PX.min(width / 2).min(height / 2).max(1);
    let est_samples = (width * ring * 2 + height * ring * 2).min(width * height);

    let mut samples: Vec<[u8; 3]> = Vec::with_capacity(est_samples);
    // Stride large borders slightly so 6000px images stay sub-millisecond while keeping ~6k+ samples
    let step = (width.max(height) / 1024).max(1);

    for y in 0..ring {
        let top_row = y * width;
        let bot_row = (height - 1 - y) * width;
        let mut x = 0;
        while x < width {
            let t = pixels[top_row + x];
            samples.push([t[0], t[1], t[2]]);
            let b = pixels[bot_row + x];
            samples.push([b[0], b[1], b[2]]);
            x += step;
        }
    }
    let mut y = ring;
    while y + ring < height {
        let row = y * width;
        for dx in 0..ring {
            let l = pixels[row + dx];
            samples.push([l[0], l[1], l[2]]);
            let r = pixels[row + (width - 1 - dx)];
            samples.push([r[0], r[1], r[2]]);
        }
        y += step;
    }

    if samples.len() < 16 {
        return default_false;
    }

    // Pass 1: initial channel-wise median across all border samples
    let mut rs: Vec<u8> = samples.iter().map(|p| p[0]).collect();
    let mut gs: Vec<u8> = samples.iter().map(|p| p[1]).collect();
    let mut bs: Vec<u8> = samples.iter().map(|p| p[2]).collect();
    let rough_med = [
        median_u8_channel(&mut rs),
        median_u8_channel(&mut gs),
        median_u8_channel(&mut bs),
    ];

    // Pass 2: filter inliers within 40 Euclidean RGB units so a subject touching one edge
    // cannot skew the background color or noise threshold.
    let mut inliers: Vec<[u8; 3]> = Vec::with_capacity(samples.len());
    for &p in &samples {
        let d = rgb_dist(f32::from(p[0]), f32::from(p[1]), f32::from(p[2]), rough_med);
        if d <= 40.0 {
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
            max_channel_std: 255.0,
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

    let mut sum_r = 0.0f64;
    let mut sum_g = 0.0f64;
    let mut sum_b = 0.0f64;
    let mut dists: Vec<f32> = Vec::with_capacity(inliers.len());
    for &p in &inliers {
        let r = f32::from(p[0]);
        let g = f32::from(p[1]);
        let b = f32::from(p[2]);
        sum_r += f64::from(r);
        sum_g += f64::from(g);
        sum_b += f64::from(b);
        dists.push(rgb_dist(r, g, b, bg_rgb));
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
    let p90_inlier = percentile_sorted(&dists, 0.90);
    let p95_inlier = percentile_sorted(&dists, 0.95);
    let p99_inlier = percentile_sorted(&dists, 0.99);

    // Covers flat solid (#000000, #273242, #FFFFFF) and subtly textured linen/paper canvases (#EBEBEB).
    let is_uniform_bg = inlier_ratio >= 0.65 && p90_inlier <= 26.0 && max_channel_std <= 16.0;

    BorderBgProfile {
        is_uniform_bg,
        bg_rgb,
        inlier_ratio,
        p90_inlier,
        p95_inlier,
        p99_inlier,
        max_channel_std,
    }
}

/// Runs the Hybrid AI + Solid/Canvas Background Matting engine:
/// 1. Border-connected 4-neighbor flood-fill eliminates 100% of outer solid/canvas background
///    (including blobs around low-contrast white subjects & narrow gaps between grass/leaves/rings)
///    without ever entering sealed interior foreground regions.
/// 2. AI-confirmed interior holes (`dist <= t_hard && coarse_alpha < 102`) cleanly remove letter
///    counters (`O`, `P`, `R`, `A`, `o`, `e`, `a`) without touching white bodies or black eyes.
/// 3. Optional `remove_all_interior_holes` removes all enclosed BG-colored pockets (`>= 12px`).
/// 4. 2px anti-aliased edge ramp + exact linear color unmixing (`F = (C - (1-a)B) / max(a, 0.15)`)
///    produces halo-free Straight-Alpha RGBA while keeping 100% of thin rings, water ripples & tiny stars.
pub fn run_solid_graphic_matte(
    rgba_in: &[u8],
    coarse_alpha: &[u8],
    width: usize,
    height: usize,
    profile: BorderBgProfile,
    cfg: SolidBgConfig,
) -> (Vec<u8>, Vec<u8>) {
    let n = width * height;
    if n == 0 || rgba_in.len() != n * 4 || coarse_alpha.len() != n {
        return (rgba_in.to_vec(), coarse_alpha.to_vec());
    }

    let tol = cfg.tolerance.clamp(0.5, 2.0);
    let t_hard = (profile.p99_inlier * 1.2 + 5.0).clamp(14.0, 42.0) * tol;
    let t_soft = (t_hard * 2.15).max(t_hard + 26.0);
    let t_hole = (profile.p95_inlier * 1.15 + 4.0).clamp(12.0, 36.0) * tol;
    let bg = profile.bg_rgb;

    let pixels: &[[u8; 4]] = bytemuck::cast_slice(rgba_in);

    // Precompute Euclidean color distance to border background once
    let mut dist = vec![0.0f32; n];
    for i in 0..n {
        let [r, g, b, _] = pixels[i];
        dist[i] = rgb_dist(f32::from(r), f32::from(g), f32::from(b), bg);
    }

    // 1. Border-connected 4-neighbor BFS flood-fill
    // bg_mask: 0 = FG/unvisited, 1 = outer BG, 2 = interior hole BG
    let mut bg_mask = vec![0u8; n];
    let mut queue: VecDeque<usize> = VecDeque::with_capacity((width + height) * 4);

    for x in 0..width {
        let top = x;
        if dist[top] <= t_hard {
            bg_mask[top] = 1;
            queue.push_back(top);
        }
        let bot = (height - 1) * width + x;
        if dist[bot] <= t_hard && bg_mask[bot] == 0 {
            bg_mask[bot] = 1;
            queue.push_back(bot);
        }
    }
    for y in 1..height.saturating_sub(1) {
        let left = y * width;
        if dist[left] <= t_hard && bg_mask[left] == 0 {
            bg_mask[left] = 1;
            queue.push_back(left);
        }
        let right = left + width - 1;
        if dist[right] <= t_hard && bg_mask[right] == 0 {
            bg_mask[right] = 1;
            queue.push_back(right);
        }
    }

    while let Some(idx) = queue.pop_front() {
        let y = idx / width;
        let x = idx - y * width;

        if y > 0 {
            let ni = idx - width;
            if bg_mask[ni] == 0 && dist[ni] <= t_hard {
                bg_mask[ni] = 1;
                queue.push_back(ni);
            }
        }
        if y + 1 < height {
            let ni = idx + width;
            if bg_mask[ni] == 0 && dist[ni] <= t_hard {
                bg_mask[ni] = 1;
                queue.push_back(ni);
            }
        }
        if x > 0 {
            let ni = idx - 1;
            if bg_mask[ni] == 0 && dist[ni] <= t_hard {
                bg_mask[ni] = 1;
                queue.push_back(ni);
            }
        }
        if x + 1 < width {
            let ni = idx + 1;
            if bg_mask[ni] == 0 && dist[ni] <= t_hard {
                bg_mask[ni] = 1;
                queue.push_back(ni);
            }
        }
    }

    // 2. AI-confirmed interior holes:
    // Cuts counters inside O/P/R/A/o/e/a where AI says BG (< 0.40 -> < 102) AND pixel matches BG color.
    // Protects sealed same-color bodies (white duck) & black interior eyes where AI alpha >= 102.
    for i in 0..n {
        if bg_mask[i] == 0 && dist[i] <= t_hard && coarse_alpha[i] < 102 {
            bg_mask[i] = 2;
        }
    }

    // 3. Optional aggressive interior hole pass (for vector/logo graphics with enclosed BG pockets)
    if cfg.remove_all_interior_holes {
        let mut visited = vec![0u8; n];
        let mut comp: Vec<usize> = Vec::with_capacity(256);
        for start in 0..n {
            if bg_mask[start] != 0 || visited[start] != 0 || dist[start] > t_hole {
                continue;
            }
            comp.clear();
            queue.clear();
            visited[start] = 1;
            queue.push_back(start);

            while let Some(idx) = queue.pop_front() {
                comp.push(idx);
                let y = idx / width;
                let x = idx - y * width;

                if y > 0 {
                    let ni = idx - width;
                    if bg_mask[ni] == 0 && visited[ni] == 0 && dist[ni] <= t_hole {
                        visited[ni] = 1;
                        queue.push_back(ni);
                    }
                }
                if y + 1 < height {
                    let ni = idx + width;
                    if bg_mask[ni] == 0 && visited[ni] == 0 && dist[ni] <= t_hole {
                        visited[ni] = 1;
                        queue.push_back(ni);
                    }
                }
                if x > 0 {
                    let ni = idx - 1;
                    if bg_mask[ni] == 0 && visited[ni] == 0 && dist[ni] <= t_hole {
                        visited[ni] = 1;
                        queue.push_back(ni);
                    }
                }
                if x + 1 < width {
                    let ni = idx + 1;
                    if bg_mask[ni] == 0 && visited[ni] == 0 && dist[ni] <= t_hole {
                        visited[ni] = 1;
                        queue.push_back(ni);
                    }
                }
            }

            if comp.len() >= MIN_INTERIOR_HOLE_PX {
                for &idx in &comp {
                    bg_mask[idx] = 2;
                }
            }
        }
    }

    // 4. Dilate BG mask by 2px to form the anti-aliased edge transition band
    let mut band = vec![0u8; n];
    for i in 0..n {
        band[i] = u8::from(bg_mask[i] != 0);
    }
    let mut next_band = vec![0u8; n];
    for _ in 0..2 {
        for y in 0..height {
            let row = y * width;
            for x in 0..width {
                let idx = row + x;
                let mut hit = band[idx];
                if hit == 0 && y > 0 {
                    hit |= band[idx - width];
                }
                if hit == 0 && y + 1 < height {
                    hit |= band[idx + width];
                }
                if hit == 0 && x > 0 {
                    hit |= band[idx - 1];
                }
                if hit == 0 && x + 1 < width {
                    hit |= band[idx + 1];
                }
                next_band[idx] = hit;
            }
        }
        std::mem::swap(&mut band, &mut next_band);
    }

    // 5. Compute Straight-Alpha RGBA + exact linear color unmixing on semi-transparent edges
    let mut out_rgba = vec![0u8; n * 4];
    let out_px: &mut [[u8; 4]] = bytemuck::cast_slice_mut(&mut out_rgba);
    let mut out_alpha = vec![255u8; n];

    let ramp_lo = t_hard * 0.85;
    let ramp_span = (t_soft - ramp_lo).max(1.0);

    for i in 0..n {
        if bg_mask[i] != 0 {
            out_alpha[i] = 0;
            out_px[i] = [0, 0, 0, 0];
            continue;
        }

        let [sr, sg, sb, _] = pixels[i];
        if band[i] != 0 {
            let a_f = ((dist[i] - ramp_lo) / ramp_span).clamp(0.0, 1.0);
            let a_u8 = (a_f * 255.0 + 0.5) as u8;
            out_alpha[i] = a_u8;

            if a_u8 == 0 {
                out_px[i] = [0, 0, 0, 0];
            } else if a_u8 == 255 {
                out_px[i] = [sr, sg, sb, 255];
            } else {
                // Exact linear unmix: F = (C - (1 - alpha) * B) / max(alpha, 0.15)
                let a = f32::from(a_u8) / 255.0;
                let inv_a = 1.0 - a;
                let inv_denom = 1.0 / a.max(SOLID_UNMIX_DENOM_MIN);
                let fr = ((f32::from(sr) - inv_a * bg[0]) * inv_denom)
                    .clamp(0.0, 255.0)
                    .round() as u8;
                let fg = ((f32::from(sg) - inv_a * bg[1]) * inv_denom)
                    .clamp(0.0, 255.0)
                    .round() as u8;
                let fb = ((f32::from(sb) - inv_a * bg[2]) * inv_denom)
                    .clamp(0.0, 255.0)
                    .round() as u8;
                out_px[i] = [fr, fg, fb, a_u8];
            }
        } else {
            out_alpha[i] = 255;
            out_px[i] = [sr, sg, sb, 255];
        }
    }

    (out_rgba, out_alpha)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_uniform_solid_and_textured_canvas_but_rejects_busy_photo() {
        let w = 64usize;
        let h = 64usize;

        // 1. Flat solid navy (#273242) with colorful graphic in center
        let mut solid = vec![0u8; w * h * 4];
        for y in 0..h {
            for x in 0..w {
                let i = (y * w + x) * 4;
                if (16..48).contains(&x) && (16..48).contains(&y) {
                    solid[i..i + 4].copy_from_slice(&[240, 120, 30, 255]);
                } else {
                    solid[i..i + 4].copy_from_slice(&[39, 50, 66, 255]);
                }
            }
        }
        let prof_solid = analyze_border_background(&solid, w, h);
        assert!(prof_solid.is_uniform_bg);
        assert!((prof_solid.bg_rgb[0] - 39.0).abs() <= 1.0);

        // 2. Textured linen canvas (#EBEBEB +/- 6)
        let mut canvas = vec![0u8; w * h * 4];
        for y in 0..h {
            for x in 0..w {
                let i = (y * w + x) * 4;
                let weave: i16 = if (x + y) % 2 == 0 { 5 } else { -5 };
                let v = (235i16 + weave) as u8;
                canvas[i..i + 4].copy_from_slice(&[v, v, v, 255]);
            }
        }
        let prof_canvas = analyze_border_background(&canvas, w, h);
        assert!(prof_canvas.is_uniform_bg);

        // 3. Busy natural photo (diverse multi-colored border)
        let mut photo = vec![0u8; w * h * 4];
        for y in 0..h {
            for x in 0..w {
                let i = (y * w + x) * 4;
                photo[i..i + 4].copy_from_slice(&[
                    ((x * 4) % 255) as u8,
                    ((y * 4) % 255) as u8,
                    (((x + y) * 3) % 255) as u8,
                    255,
                ]);
            }
        }
        let prof_photo = analyze_border_background(&photo, w, h);
        assert!(!prof_photo.is_uniform_bg);
    }

    #[test]
    fn preserves_sealed_white_subject_on_offwhite_canvas_and_cuts_outer_blob_plus_ai_letter_hole() {
        // Reproduces the exact "white duck on off-white canvas + letter O hole" geometry
        let w = 80usize;
        let h = 80usize;
        let mut rgba = vec![0u8; w * h * 4];
        let mut coarse_ai = vec![0u8; w * h];

        // Fill with off-white textured canvas [235, 235, 235]
        for y in 0..h {
            for x in 0..w {
                let i = (y * w + x) * 4;
                let n = if (x + y) % 2 == 0 { 238u8 } else { 232u8 };
                rgba[i..i + 4].copy_from_slice(&[n, n, n, 255]);
            }
        }

        // Simulate AI over-retaining a large white blob around the duck (x=10..55, y=10..70)
        for y in 10..70 {
            for x in 10..55 {
                coarse_ai[y * w + x] = 255;
            }
        }

        // Draw sealed white duck (x=20..44, y=20..60) with solid 2px black outline
        for y in 20..60 {
            for x in 20..44 {
                let i = (y * w + x) * 4;
                let on_outline = x < 22 || x >= 42 || y < 22 || y >= 58;
                if on_outline {
                    rgba[i..i + 4].copy_from_slice(&[15, 15, 15, 255]);
                } else {
                    // Duck body shares exact canvas brightness!
                    rgba[i..i + 4].copy_from_slice(&[236, 236, 236, 255]);
                }
            }
        }

        // Draw letter 'O' (x=60..74, y=20..36) with black border & canvas counter where AI says alpha=0
        for y in 20..36 {
            for x in 60..74 {
                let i = (y * w + x) * 4;
                let on_ring = x < 63 || x >= 71 || y < 23 || y >= 33;
                if on_ring {
                    rgba[i..i + 4].copy_from_slice(&[12, 12, 12, 255]);
                    coarse_ai[y * w + x] = 255;
                } else {
                    // Interior counter of 'O'
                    coarse_ai[y * w + x] = 0;
                }
            }
        }

        let profile = analyze_border_background(&rgba, w, h);
        assert!(profile.is_uniform_bg);

        let (_out_rgba, out_alpha) = run_solid_graphic_matte(
            &rgba,
            &coarse_ai,
            w,
            h,
            profile,
            SolidBgConfig::default(),
        );

        // 1. Outer white blob that AI mistakenly kept (x=14, y=14) MUST be completely erased!
        assert_eq!(out_alpha[14 * w + 14], 0);
        // 2. Sealed white duck belly (x=32, y=40) MUST stay 100% solid opaque!
        assert_eq!(out_alpha[40 * w + 32], 255);
        // 3. Letter 'O' black stroke MUST stay opaque, while interior counter (x=67, y=28) MUST be erased!
        assert_eq!(out_alpha[21 * w + 67], 255);
        assert_eq!(out_alpha[28 * w + 67], 0);
    }

    #[test]
    fn rescues_thin_stars_and_ripples_on_pure_black_bg_while_preserving_sealed_black_eye() {
        let w = 64usize;
        let h = 64usize;
        let mut rgba = vec![0u8; w * h * 4];
        let mut coarse_ai = vec![0u8; w * h];

        // Pure black background [2, 2, 2]
        let px_slice: &mut [[u8; 4]] = bytemuck::cast_slice_mut(&mut rgba);
        px_slice.fill([2, 2, 2, 255]);

        // White duck head (x=20..44, y=20..44) with sealed pure-black eye at (30..34, 28..32)
        for y in 20..44 {
            for x in 20..44 {
                let i = (y * w + x) * 4;
                coarse_ai[y * w + x] = 255;
                if (30..34).contains(&x) && (28..32).contains(&y) {
                    rgba[i..i + 4].copy_from_slice(&[2, 2, 2, 255]);
                } else {
                    rgba[i..i + 4].copy_from_slice(&[250, 250, 250, 255]);
                }
            }
        }

        // Tiny 4-pixel white star at (10..12, 10..12) that AI completely missed (coarse_ai = 0)
        for y in 10..12 {
            for x in 10..12 {
                let i = (y * w + x) * 4;
                rgba[i..i + 4].copy_from_slice(&[245, 245, 245, 255]);
            }
        }

        let profile = analyze_border_background(&rgba, w, h);
        assert!(profile.is_uniform_bg);

        let (_out_rgba, out_alpha) = run_solid_graphic_matte(
            &rgba,
            &coarse_ai,
            w,
            h,
            profile,
            SolidBgConfig::default(),
        );

        // Tiny star rescued even though AI missed it!
        assert!(out_alpha[10 * w + 10] > 200);
        // Sealed black eye preserved!
        assert_eq!(out_alpha[30 * w + 32], 255);
        // Outer pure black erased!
        assert_eq!(out_alpha[5 * w + 5], 0);
    }
}
