//! Multi-signal `Auto (Smart)` matting mode classifier (`< 1ms` at 4K, O(1) stack memory).

use super::bg_field::SmoothStudioBgFit;
use super::border_profile::{rgb_chroma_u8, rgb_dist_u8, BorderBgProfile};
use super::{AutoModeReason, MattingMode};

/// Documented classification thresholds for the 128x128 strided Auto matting router.
struct AutoClassifierTuning {
    min_matching_sides: u8,
    min_border_inlier_ratio: f32,
    max_side_vignette_diff: f32,
    max_border_p90: f32,
    max_border_channel_std: f32,
    smooth_fit_max_p90: f32,
    smooth_fit_max_p99: f32,
    smooth_fit_min_inlier: f32,
    smooth_fit_max_shadow_ratio: f32,
    smooth_fit_max_dark_contact_ratio: f32,
    smooth_fit_max_fuzzy_ratio: f32,
    digital_solid_min_inlier: f32,
    digital_solid_max_p90: f32,
    digital_solid_max_side_diff: f32,
    digital_solid_max_std: f32,
    digital_solid_max_shadow_ratio: f32,
    digital_solid_max_fuzzy_ratio: f32,
    digital_solid_min_flat_ratio: f32,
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
    smooth_fit_max_p90: 7.0,
    smooth_fit_max_p99: 16.0,
    smooth_fit_min_inlier: 0.85,
    smooth_fit_max_shadow_ratio: 0.003,
    smooth_fit_max_dark_contact_ratio: 0.012,
    smooth_fit_max_fuzzy_ratio: 0.16,
    digital_solid_min_inlier: 0.96,
    digital_solid_max_p90: 6.0,
    digital_solid_max_side_diff: 6.0,
    digital_solid_max_std: 3.5,
    digital_solid_max_shadow_ratio: 0.005,
    digital_solid_max_fuzzy_ratio: 0.18,
    digital_solid_min_flat_ratio: 0.20,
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
    classify_auto_matting_mode_with_field(rgba_in, coarse_u8, width, height, profile, None)
}

/// Same as [`classify_auto_matting_mode`], additionally accepting a fitted [`SmoothStudioBgFit`]
/// so flat/sharp graphics, badges, and embroidered patches photographed on smooth vignette studio
/// backdrops route to `MattingMode::SolidGraphic` (with spatial `StudioBgField`), while soft-shaded
/// portraits and drop-shadow studio photos stay in `MattingMode::PhotoAi`.
pub fn classify_auto_matting_mode_with_field(
    rgba_in: &[u8],
    coarse_u8: &[u8],
    width: usize,
    height: usize,
    profile: BorderBgProfile,
    smooth_studio_fit: Option<&SmoothStudioBgFit>,
) -> (MattingMode, AutoModeReason) {
    // M3: Verified periodic 2-tone neutral fake PNG checkerboard background -> route straight to
    // SolidGraphic (with `StudioBgField::Checkerboard` dual-mode `{B1, B2}` seam unmixing).
    if smooth_studio_fit.is_some_and(|fit| fit.field.is_checkerboard()) {
        return (MattingMode::SolidGraphic, AutoModeReason::AutoSolidGraphic);
    }

    let flat_border_ok = profile.is_uniform_bg
        && profile.sides_matching_bg >= AUTO_TUNING.min_matching_sides
        && profile.inlier_ratio >= AUTO_TUNING.min_border_inlier_ratio
        && profile.max_side_med_diff <= AUTO_TUNING.max_side_vignette_diff
        && profile.p90_inlier <= AUTO_TUNING.max_border_p90
        && profile.max_channel_std <= AUTO_TUNING.max_border_channel_std;

    let smooth_fit = if !flat_border_ok {
        smooth_studio_fit.filter(|fit| {
            fit.residual_p90 <= AUTO_TUNING.smooth_fit_max_p90
                && fit.residual_p99 <= AUTO_TUNING.smooth_fit_max_p99
                && profile.inlier_ratio >= AUTO_TUNING.smooth_fit_min_inlier
        })
    } else {
        None
    };

    if !flat_border_ok && smooth_fit.is_none() {
        return (
            MattingMode::PhotoAi,
            AutoModeReason::AutoPhotoNonUniformBorder,
        );
    }

    let Some(n) = width.checked_mul(height) else {
        return (
            MattingMode::PhotoAi,
            AutoModeReason::AutoPhotoNonUniformBorder,
        );
    };
    let Some(expected_rgba) = n.checked_mul(4) else {
        return (
            MattingMode::PhotoAi,
            AutoModeReason::AutoPhotoNonUniformBorder,
        );
    };
    if n == 0 || rgba_in.len() != expected_rgba || coarse_u8.len() != n || width < 8 || height < 8 {
        return (
            MattingMode::PhotoAi,
            AutoModeReason::AutoPhotoNonUniformBorder,
        );
    }

    let pixels: &[[u8; 4]] = bytemuck::cast_slice(rgba_in);
    let bg = smooth_fit.map_or(profile.bg_rgb, |f| f.field.mean_rgb());
    let base_p99 = smooth_fit.map_or(profile.p99_inlier, |f| f.residual_p99);
    let tight_tol = (base_p99 * 1.15 + 5.0).clamp(12.0, 32.0);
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
    let mut dark_contact_shadow_samples = 0u32;
    let mut missed_graphic_samples = 0u32;
    let mut fg_samples = 0u32;
    let mut fg_flat_or_sharp_samples = 0u32;
    let mut ai_fg_samples = 0u32;
    let mut ai_fuzzy_samples = 0u32;

    let denom_h = grid_h.saturating_sub(1).max(1) as u64;
    let denom_w = grid_w.saturating_sub(1).max(1) as u64;
    for gy in 0..grid_h {
        let y = inset + ((gy as u64 * (usable_h - 1) as u64) / denom_h) as usize;
        let y1 = (y + dy).min(height - 1);
        let row = y * width;
        let row1 = y1 * width;

        for gx in 0..grid_w {
            let x = inset + ((gx as u64 * (usable_w - 1) as u64) / denom_w) as usize;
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

            let bg_xy = smooth_fit.map_or(bg, |f| f.field.eval(x, y));
            let dist = rgb_dist_u8(p0[0], p0[1], p0[2], bg_xy);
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
                if smooth_fit.is_some() && dist > 8.0 && dist <= 120.0 && chroma <= 26 {
                    let p_luma =
                        0.299 * f32::from(p0[0]) + 0.587 * f32::from(p0[1]) + 0.114 * f32::from(p0[2]);
                    let b_luma = 0.299 * bg_xy[0] + 0.587 * bg_xy[1] + 0.114 * bg_xy[2];
                    if p_luma + 8.0 < b_luma {
                        dark_contact_shadow_samples += 1;
                    }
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
    let dark_contact_ratio =
        f32::from(dark_contact_shadow_samples as u16) / ext_samples.max(1) as f32;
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

    if flat_border_ok
        && fg_flat_ratio >= AUTO_TUNING.graphic_min_flat_or_sharp_ratio
        && shadow_ratio < AUTO_TUNING.graphic_max_shadow_ratio
    {
        return (MattingMode::SolidGraphic, AutoModeReason::AutoSolidGraphic);
    }

    // M4a: Tight smooth studio backdrop fit (vignette / soft gradient studio paper) with flat/sharp
    // graphic/badge/patch subject, crisp silhouette, and ZERO physical 3D contact shadow ring
    // (physical studio product photos like patches with contact shadows stay cleanly in PhotoAi).
    if smooth_fit.is_some()
        && profile.sides_matching_bg >= AUTO_TUNING.min_matching_sides
        && fg_flat_ratio >= AUTO_TUNING.graphic_min_flat_or_sharp_ratio
        && shadow_ratio < AUTO_TUNING.smooth_fit_max_shadow_ratio
        && dark_contact_ratio < AUTO_TUNING.smooth_fit_max_dark_contact_ratio
        && ai_fuzzy_ratio < AUTO_TUNING.smooth_fit_max_fuzzy_ratio
    {
        return (MattingMode::SolidGraphic, AutoModeReason::AutoSolidGraphic);
    }

    // M4b: Pure Digital Solid-BG route for soft-shaded illustrations, 3D renders, cursive POD text,
    // and watercolor clipart placed on ultra-clean 4-side digital backdrops (`p90 <= 6`, zero drop
    // shadow, non-wispy silhouette) that fail the flat-color `fg_flat_ratio >= 0.56` check.
    if flat_border_ok
        && profile.sides_matching_bg == 4
        && profile.inlier_ratio >= AUTO_TUNING.digital_solid_min_inlier
        && profile.p90_inlier <= AUTO_TUNING.digital_solid_max_p90
        && profile.max_side_med_diff <= AUTO_TUNING.digital_solid_max_side_diff
        && profile.max_channel_std <= AUTO_TUNING.digital_solid_max_std
        && shadow_ratio < AUTO_TUNING.digital_solid_max_shadow_ratio
        && ai_fuzzy_ratio < AUTO_TUNING.digital_solid_max_fuzzy_ratio
        && fg_flat_ratio >= AUTO_TUNING.digital_solid_min_flat_ratio
    {
        return (MattingMode::SolidGraphic, AutoModeReason::AutoSolidGraphic);
    }

    if flat_border_ok
        && profile.sides_matching_bg == 4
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
