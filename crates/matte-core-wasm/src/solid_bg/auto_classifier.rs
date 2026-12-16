//! Multi-signal `Auto (Smart)` matting mode classifier (`< 1ms` at 4K, O(1) stack memory)
//! and gentle Studio Zero-Halo edge unmixing for `Photo / AI` mode on uniform backdrops.

use super::border_profile::{rgb_chroma_u8, rgb_dist_u8, BorderBgProfile};
use super::{AutoModeReason, MattingMode};

/// Documented classification thresholds for the 128x128 strided Auto matting router.
struct AutoClassifierTuning {
    min_matching_sides: u8,
    min_border_inlier_ratio: f32,
    max_side_vignette_diff: f32,
    max_border_p90: f32,
    max_border_channel_std: f32,
    studio_shadow_veto_ratio: f32,
    studio_shadow_max_flat_ratio: f32,
    graphic_min_flat_or_sharp_ratio: f32,
    graphic_max_shadow_ratio: f32,
    ai_rescue_min_flat_ratio: f32,
    ai_rescue_min_missed_ratio: f32,
    ai_rescue_max_fuzzy_ratio: f32,
}

const AUTO_TUNING: AutoClassifierTuning = AutoClassifierTuning {
    min_matching_sides: 3,
    min_border_inlier_ratio: 0.80,
    max_side_vignette_diff: 14.0,
    max_border_p90: 24.0,
    max_border_channel_std: 14.0,
    studio_shadow_veto_ratio: 0.015,
    studio_shadow_max_flat_ratio: 0.65,
    graphic_min_flat_or_sharp_ratio: 0.56,
    graphic_max_shadow_ratio: 0.025,
    ai_rescue_min_flat_ratio: 0.42,
    ai_rescue_min_missed_ratio: 0.012,
    ai_rescue_max_fuzzy_ratio: 0.20,
};

/// Multi-signal Smart Auto classifier (`< 1ms` at 4K, strictly O(1) stack memory via 128x128 strided probe).
/// Routes POD graphics, logos, stickers, canvas illustrations, and AI-missed solid-BG typography to
/// `MattingMode::SolidGraphic`, while routing natural photos, portraits with hair/vignette, outdoor
/// sky photos, and studio product shots with soft drop shadows to `MattingMode::PhotoAi`.
pub fn classify_auto_matting_mode(
    rgba_in: &[u8],
    coarse_u8: &[u8],
    width: usize,
    height: usize,
    profile: BorderBgProfile,
) -> (MattingMode, AutoModeReason) {
    if !profile.is_uniform_bg
        || profile.sides_matching_bg < AUTO_TUNING.min_matching_sides
        || profile.inlier_ratio < AUTO_TUNING.min_border_inlier_ratio
        || profile.max_side_med_diff > AUTO_TUNING.max_side_vignette_diff
        || profile.p90_inlier > AUTO_TUNING.max_border_p90
        || profile.max_channel_std > AUTO_TUNING.max_border_channel_std
    {
        return (
            MattingMode::PhotoAi,
            AutoModeReason::AutoPhotoNonUniformBorder,
        );
    }

    let n = width * height;
    if n == 0 || rgba_in.len() != n * 4 || coarse_u8.len() != n || width < 8 || height < 8 {
        return (
            MattingMode::PhotoAi,
            AutoModeReason::AutoPhotoNonUniformBorder,
        );
    }

    let pixels: &[[u8; 4]] = bytemuck::cast_slice(rgba_in);
    let bg = profile.bg_rgb;
    let tight_tol = (profile.p99_inlier * 1.15 + 5.0).clamp(12.0, 32.0);
    let shadow_lo = tight_tol + 6.0;
    let fg_lo = tight_tol + 12.0;
    let missed_lo = (tight_tol * 2.5).max(70.0);

    let inset = if width >= 32 && height >= 32 { 2usize } else { 0usize };
    let usable_w = (width - inset * 2).max(2);
    let usable_h = (height - inset * 2).max(2);
    let grid_w = usable_w.min(128);
    let grid_h = usable_h.min(128);
    let dx = (width / 256).max(1);
    let dy = (height / 256).max(1);

    let mut total_samples = 0u32;
    let mut ext_samples = 0u32;
    let mut smooth_shadow_samples = 0u32;
    let mut missed_graphic_samples = 0u32;
    let mut fg_samples = 0u32;
    let mut fg_flat_or_sharp_samples = 0u32;
    let mut ai_fg_samples = 0u32;
    let mut ai_fuzzy_samples = 0u32;

    for gy in 0..grid_h {
        let y = inset + (gy * (usable_h - 1)) / grid_h.saturating_sub(1).max(1);
        let y1 = (y + dy).min(height - 1);
        let row = y * width;
        let row1 = y1 * width;

        for gx in 0..grid_w {
            let x = inset + (gx * (usable_w - 1)) / grid_w.saturating_sub(1).max(1);
            let x1 = (x + dx).min(width - 1);

            let p0 = pixels[row + x];
            let px1 = pixels[row + x1];
            let py1 = pixels[row1 + x];

            let gx_diff = p0[0]
                .abs_diff(px1[0])
                .max(p0[1].abs_diff(px1[1]))
                .max(p0[2].abs_diff(px1[2]));
            let gy_diff = p0[0]
                .abs_diff(py1[0])
                .max(p0[1].abs_diff(py1[1]))
                .max(p0[2].abs_diff(py1[2]));
            let grad = gx_diff.max(gy_diff);

            let dist = rgb_dist_u8(p0[0], p0[1], p0[2], bg);
            let chroma = rgb_chroma_u8(p0[0], p0[1], p0[2]);
            let ai_a = coarse_u8[row + x];

            total_samples += 1;

            if ai_a >= 20 {
                ai_fg_samples += 1;
                if (25..=230).contains(&ai_a) {
                    ai_fuzzy_samples += 1;
                }
            } else {
                ext_samples += 1;
                if dist > shadow_lo && dist <= 120.0 && chroma <= 26 && grad <= 12 {
                    smooth_shadow_samples += 1;
                }
                if dist > missed_lo && (grad >= 22 || chroma >= 45 || dist > 130.0) {
                    missed_graphic_samples += 1;
                }
            }

            if dist > fg_lo {
                fg_samples += 1;
                if grad <= 7 || grad >= 45 {
                    fg_flat_or_sharp_samples += 1;
                }
            }
        }
    }

    let shadow_ratio = f32::from(smooth_shadow_samples as u16) / ext_samples.max(1) as f32;
    let missed_ratio = f32::from(missed_graphic_samples as u16) / total_samples.max(1) as f32;
    let fg_flat_ratio = if fg_samples >= 24 {
        fg_flat_or_sharp_samples as f32 / fg_samples as f32
    } else {
        0.0
    };
    let ai_fuzzy_ratio = if ai_fg_samples >= 24 {
        ai_fuzzy_samples as f32 / ai_fg_samples as f32
    } else {
        0.0
    };

    if shadow_ratio >= AUTO_TUNING.studio_shadow_veto_ratio
        && fg_flat_ratio < AUTO_TUNING.studio_shadow_max_flat_ratio
    {
        return (MattingMode::PhotoAi, AutoModeReason::AutoPhotoStudioShadow);
    }

    if fg_flat_ratio >= AUTO_TUNING.graphic_min_flat_or_sharp_ratio
        && shadow_ratio < AUTO_TUNING.graphic_max_shadow_ratio
    {
        return (MattingMode::SolidGraphic, AutoModeReason::AutoSolidGraphic);
    }

    if profile.sides_matching_bg == 4
        && profile.p90_inlier <= 8.0
        && profile.max_side_med_diff <= 6.0
        && shadow_ratio < 0.01
        && fg_flat_ratio >= AUTO_TUNING.ai_rescue_min_flat_ratio
        && missed_ratio >= AUTO_TUNING.ai_rescue_min_missed_ratio
        && ai_fuzzy_ratio < AUTO_TUNING.ai_rescue_max_fuzzy_ratio
    {
        return (
            MattingMode::SolidGraphic,
            AutoModeReason::AutoSolidRescuedAiMissed,
        );
    }

    (MattingMode::PhotoAi, AutoModeReason::AutoPhotoPhotographic)
}

/// Gentle Studio Zero-Halo Unmixing pass for `Photo / AI` mode when a uniform solid backdrop
/// is detected (`profile.is_uniform_bg == true`).
/// Never modifies the AI mask shape (preserving soft-shadow removal), but strictly strips
/// residual backdrop color spill on semi-transparent boundary pixels (`1..=234`).
pub fn refine_photo_ai_studio_edges_in_place(
    work_rgba: &mut [u8],
    alpha: &[u8],
    profile: BorderBgProfile,
) {
    if !profile.is_uniform_bg || work_rgba.len() != alpha.len() * 4 {
        return;
    }
    let bg = profile.bg_rgb;
    let out_px: &mut [[u8; 4]] = bytemuck::cast_slice_mut(work_rgba);

    for (px, &a_u8) in out_px.iter_mut().zip(alpha.iter()) {
        if a_u8 == 0 || a_u8 >= 235 {
            continue;
        }
        let a = f32::from(a_u8) / 255.0;
        let strength = ((235.0 - f32::from(a_u8)) / 235.0) * 0.65;
        let inv_denom = 1.0 / a.max(0.18);
        let inv_a = 1.0 - a;

        let sr = f32::from(px[0]);
        let sg = f32::from(px[1]);
        let sb = f32::from(px[2]);

        let ur = ((sr - inv_a * bg[0]) * inv_denom).clamp(0.0, 255.0);
        let ug = ((sg - inv_a * bg[1]) * inv_denom).clamp(0.0, 255.0);
        let ub = ((sb - inv_a * bg[2]) * inv_denom).clamp(0.0, 255.0);

        px[0] = (sr * (1.0 - strength) + ur * strength + 0.5) as u8;
        px[1] = (sg * (1.0 - strength) + ug * strength + 0.5) as u8;
        px[2] = (sb * (1.0 - strength) + ub * strength + 0.5) as u8;
    }
}
