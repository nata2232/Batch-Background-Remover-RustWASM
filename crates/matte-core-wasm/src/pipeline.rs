//! Full-resolution optical matting orchestration pipeline.
//! Separated from `lib.rs` so `lib.rs` stays strictly a thin `#[wasm_bindgen]` boundary layer.

use crate::brush_refine::BrushSessionCore;
use crate::crop_export::{
    self, compute_clean_bbox, downscale_straight_rgba_thumbnail, filter_speckles_with_trimap,
    CleanAlphaBBox, CLEAN_BBOX_ALPHA_THRESHOLD, SPECKLE_MIN_PIXELS,
};
use crate::decontamination::{
    decontaminate_foreground_with_field_in_place, DecontaminationConfig,
};
use crate::guided_filter::{trimap_guided_filter, GuidedFilterConfig};
use crate::png_encode::{
    decode_straight_rgba_png, encode_straight_rgba_png, MAX_DECODED_PNG_PIXELS,
};
use crate::solid_bg::{
    analyze_border_background, classify_auto_matting_mode_with_field, fit_checkerboard_bg_field,
    fit_smooth_studio_bg_field, run_solid_graphic_matte_with_field_in_place, AutoModeReason,
    BorderBgProfile, MattingMode, SolidBgConfig,
};
use crate::trimap_band::{
    adaptive_trimap_radius, build_trimap_from_coarse_mask, compress_mask_lz4,
    decompress_mask_lz4_bounded, upsample_mask_bilinear_u8,
};

/// Minimum edge-choke tolerance applied when `MattingMode::Auto` resolves to `SolidGraphic`
/// (`Strong` preset, stripping JPEG/AI-upscaler gray haze on POD designs).
const AUTO_SOLID_MIN_TOLERANCE: f32 = 1.35;

pub struct PipelineMatteResult {
    pub base_png: Vec<u8>,
    pub mask_lz4: Vec<u8>,
    pub thumb_png: Vec<u8>,
    pub bbox: CleanAlphaBBox,
    pub thumb_w: u32,
    pub thumb_h: u32,
    pub speckles_removed: u32,
    pub solid_bg_detected: bool,
    pub resolved_matting_mode: u8,
    pub auto_reason_code: u8,
}

/// Runs a minimal in-memory sanity check for both pure-Rust PNG (straight-alpha)
/// and pure-Rust JPG encoders. Returns bitmask: bit 0 = PNG ok, bit 1 = JPG ok.
pub fn run_encoder_self_test() -> u8 {
    let rgba: [u8; 16] = [
        200, 100, 50, 128, 255, 255, 255, 255, 10, 20, 30, 0, 0, 128, 255, 200,
    ];
    let mut flags = 0u8;

    if let Ok(png_bytes) = encode_straight_rgba_png(&rgba, 2, 2) {
        if png_bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
            flags |= 1;
        }
    }

    let rgb = crop_export::composite_rgba_over_rgb(&rgba, [255, 255, 255]);
    if let Ok(jpg_bytes) = crop_export::encode_rgb_jpeg(&rgb, 2, 2, 92) {
        if jpg_bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
            flags |= 2;
        }
    }

    flags
}

/// Initializes a `BrushSessionCore` from full-res original RGBA, `.base.png`, and optional `.mask.lz4`
/// (falling back cleanly to the `.base.png` alpha channel if LZ4 is absent or mismatched).
pub fn open_brush_session_core(
    orig_rgba: Vec<u8>,
    base_png: &[u8],
    mask_lz4: &[u8],
) -> Result<BrushSessionCore, String> {
    let (work_rgba, w, h) = decode_straight_rgba_png(base_png)?;
    let width = w as usize;
    let height = h as usize;
    let n = width
        .checked_mul(height)
        .ok_or_else(|| "Brush dimensions overflow".to_string())?;
    let expected_rgba = n
        .checked_mul(4)
        .ok_or_else(|| "Brush RGBA size overflow".to_string())?;

    if orig_rgba.len() != expected_rgba {
        return Err("Original RGBA dimensions do not match base PNG".to_string());
    }

    let alpha = if !mask_lz4.is_empty() {
        match decompress_mask_lz4_bounded(mask_lz4, n) {
            Ok(restored) => restored,
            Err(_) => {
                let px: &[[u8; 4]] = bytemuck::cast_slice(&work_rgba);
                px.iter().map(|p| p[3]).collect()
            }
        }
    } else {
        let px: &[[u8; 4]] = bytemuck::cast_slice(&work_rgba);
        px.iter().map(|p| p[3]).collect()
    };

    BrushSessionCore::new(orig_rgba, work_rgba, alpha, width, height)
}

/// Executes the full-resolution optical matting pipeline **in-place** on owned `rgba_buf`,
/// eliminating the redundant full-frame RGBA clone (`-144 MB` peak RAM at 36 MP in both
/// `PhotoAi` and `SolidGraphic` modes).
#[allow(clippy::too_many_arguments)]
pub fn run_pipeline_in_place(
    mut rgba_buf: Vec<u8>,
    width: u32,
    height: u32,
    coarse_mask: &[f32],
    mask_w: u32,
    mask_h: u32,
    thumb_max_px: u32,
    mode: MattingMode,
    solid_cfg: SolidBgConfig,
) -> Result<PipelineMatteResult, String> {
    let w = width as usize;
    let h = height as usize;
    let mw = mask_w as usize;
    let mh = mask_h as usize;

    let pixel_count = w
        .checked_mul(h)
        .ok_or_else(|| "Image dimensions overflow".to_string())?;
    if pixel_count == 0 || pixel_count > MAX_DECODED_PNG_PIXELS {
        return Err(format!(
            "Image dimensions ({width}x{height}) exceed safety limit ({MAX_DECODED_PNG_PIXELS} pixels)"
        ));
    }
    let expected_rgba = pixel_count
        .checked_mul(4)
        .ok_or_else(|| "Image RGBA buffer size overflow".to_string())?;
    let expected_mask = mw
        .checked_mul(mh)
        .ok_or_else(|| "Mask dimensions overflow".to_string())?;
    if expected_mask == 0 || expected_mask > MAX_DECODED_PNG_PIXELS {
        return Err(format!(
            "Mask dimensions ({mask_w}x{mask_h}) exceed safety limit ({MAX_DECODED_PNG_PIXELS} pixels)"
        ));
    }

    if rgba_buf.len() != expected_rgba {
        return Err("Invalid RGBA buffer size for optical matting".to_string());
    }
    if coarse_mask.len() != expected_mask {
        return Err("Invalid coarse mask buffer size for optical matting".to_string());
    }

    // Preserve pre-existing input transparency (e.g. transparent PNGs with hidden RGB under alpha=0):
    // composite translucent/transparent pixels onto neutral #808080 (matching inference pre-composite)
    // before border/matting analysis, then intersect final alpha with `orig_input_alpha` so hidden
    // RGB under `alpha == 0` can never poison border detection or resurrect as opaque foreground.
    let orig_input_alpha: Option<Vec<u8>> = {
        let px_in: &[[u8; 4]] = bytemuck::cast_slice(&rgba_buf);
        if px_in.iter().any(|p| p[3] < 255) {
            let saved: Vec<u8> = px_in.iter().map(|p| p[3]).collect();
            for px in bytemuck::cast_slice_mut::<u8, [u8; 4]>(&mut rgba_buf) {
                let a = u16::from(px[3]);
                if a < 255 {
                    let inv = 255u16 - a;
                    px[0] = ((u16::from(px[0]) * a + 128u16 * inv + 127) / 255) as u8;
                    px[1] = ((u16::from(px[1]) * a + 128u16 * inv + 127) / 255) as u8;
                    px[2] = ((u16::from(px[2]) * a + 128u16 * inv + 127) / 255) as u8;
                    px[3] = 255;
                }
            }
            Some(saved)
        } else {
            None
        }
    };

    let border_profile = analyze_border_background(&rgba_buf, w, h);
    let coarse_u8 = upsample_mask_bilinear_u8(coarse_mask, mw, mh, w, h);
    let smooth_studio_fit = fit_checkerboard_bg_field(&rgba_buf, w, h, border_profile)
        .or_else(|| fit_smooth_studio_bg_field(&rgba_buf, &coarse_u8, w, h, border_profile));
    let solid_bg_detected = border_profile.is_uniform_bg || smooth_studio_fit.is_some();

    let (resolved_mode, auto_reason) = match mode {
        MattingMode::Auto => classify_auto_matting_mode_with_field(
            &rgba_buf,
            &coarse_u8,
            w,
            h,
            border_profile,
            smooth_studio_fit.as_ref(),
        ),
        MattingMode::SolidGraphic => {
            if solid_bg_detected {
                (MattingMode::SolidGraphic, AutoModeReason::Manual)
            } else {
                (
                    MattingMode::PhotoAi,
                    AutoModeReason::ManualSolidFallbackPhoto,
                )
            }
        }
        MattingMode::PhotoAi => (MattingMode::PhotoAi, AutoModeReason::Manual),
    };

    let effective_solid_cfg = if mode == MattingMode::Auto {
        let clean_tol = if solid_cfg.tolerance.is_finite() {
            solid_cfg.tolerance
        } else {
            AUTO_SOLID_MIN_TOLERANCE
        };
        SolidBgConfig {
            tolerance: clean_tol.max(AUTO_SOLID_MIN_TOLERANCE),
            remove_all_interior_holes: solid_cfg.remove_all_interior_holes,
        }
    } else {
        SolidBgConfig {
            tolerance: if solid_cfg.tolerance.is_finite() {
                solid_cfg.tolerance
            } else {
                1.0
            },
            remove_all_interior_holes: solid_cfg.remove_all_interior_holes,
        }
    };

    let (mut refined_alpha, mut bbox, speckles_removed) = if resolved_mode == MattingMode::SolidGraphic {
        let (effective_profile, field_ref) = if let Some(ref fit) = smooth_studio_fit {
            (
                BorderBgProfile {
                    is_uniform_bg: true,
                    bg_rgb: fit.field.mean_rgb(),
                    p90_inlier: fit.residual_p90,
                    p95_inlier: fit.residual_p99,
                    p99_inlier: fit.residual_p99,
                    ch_noise_p99: fit.ch_noise_p99,
                    border_chroma_p99: fit.border_chroma_p99,
                    ..border_profile
                },
                Some(&fit.field),
            )
        } else {
            (border_profile, None)
        };
        let alpha_out = run_solid_graphic_matte_with_field_in_place(
            &mut rgba_buf,
            &coarse_u8,
            w,
            h,
            effective_profile,
            field_ref,
            effective_solid_cfg,
        );
        drop(coarse_u8);
        let clean_bbox = compute_clean_bbox(&alpha_out, w, h, CLEAN_BBOX_ALPHA_THRESHOLD);
        (alpha_out, clean_bbox, 0u32)
    } else {
        let trimap_radius = adaptive_trimap_radius(width, height);
        let trimap = build_trimap_from_coarse_mask(coarse_mask, mw, mh, w, h);

        let gf_cfg = GuidedFilterConfig::for_dimensions(w, h, trimap_radius);
        let mut alpha_out = trimap_guided_filter(&rgba_buf, &coarse_u8, &trimap, w, h, gf_cfg);
        drop(coarse_u8);

        let (clean_bbox, removed) = filter_speckles_with_trimap(
            &mut alpha_out,
            Some(&trimap),
            w,
            h,
            SPECKLE_MIN_PIXELS,
            CLEAN_BBOX_ALPHA_THRESHOLD,
        );
        drop(trimap);

        decontaminate_foreground_with_field_in_place(
            &mut rgba_buf,
            &alpha_out,
            smooth_studio_fit.as_ref().map(|f| &f.field),
            w,
            h,
            DecontaminationConfig {
                studio_bg_rgb: border_profile.is_uniform_bg.then_some(border_profile.bg_rgb),
                ..DecontaminationConfig::default()
            },
        );
        (alpha_out, clean_bbox, removed)
    };

    if let Some(orig_alpha) = orig_input_alpha {
        let px_mut: &mut [[u8; 4]] = bytemuck::cast_slice_mut(&mut rgba_buf);
        let mut changed = false;
        for ((a_out, px), &orig_a) in refined_alpha
            .iter_mut()
            .zip(px_mut.iter_mut())
            .zip(orig_alpha.iter())
        {
            if orig_a == 255 {
                continue;
            }
            let combined = (*a_out).min(orig_a);
            if combined != *a_out {
                *a_out = combined;
                changed = true;
            }
            if combined == 0 {
                *px = [0, 0, 0, 0];
            } else {
                px[3] = combined;
            }
        }
        if changed {
            bbox = compute_clean_bbox(&refined_alpha, w, h, CLEAN_BBOX_ALPHA_THRESHOLD);
        }
    }

    let mask_lz4 = compress_mask_lz4(&refined_alpha);
    drop(refined_alpha);

    let (thumb_rgba, thumb_w, thumb_h) =
        downscale_straight_rgba_thumbnail(&rgba_buf, w, h, (thumb_max_px as usize).clamp(32, 300));
    let thumb_png = encode_straight_rgba_png(&thumb_rgba, thumb_w, thumb_h)?;
    drop(thumb_rgba);

    let base_png = encode_straight_rgba_png(&rgba_buf, width, height)?;
    drop(rgba_buf);

    Ok(PipelineMatteResult {
        base_png,
        mask_lz4,
        thumb_png,
        bbox,
        thumb_w,
        thumb_h,
        speckles_removed,
        solid_bg_detected,
        resolved_matting_mode: resolved_mode.to_resolved_code(),
        auto_reason_code: auto_reason.to_code(),
    })
}
