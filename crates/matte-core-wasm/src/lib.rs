pub mod brush_refine;
pub mod crop_export;
pub mod decontamination;
pub mod guided_filter;
pub mod png_encode;
pub mod solid_bg;
pub mod trimap_band;

use wasm_bindgen::prelude::*;

use crate::brush_refine::{BrushMode, BrushRoiPatch, BrushSessionCore};
use crate::crop_export::{
    apply_export_preset, compute_clean_bbox, downscale_straight_rgba_thumbnail,
    filter_speckles_with_trimap, AspectRatioMode, CleanAlphaBBox, ExportPresetOptions,
    CLEAN_BBOX_ALPHA_THRESHOLD, SPECKLE_MIN_PIXELS,
};
use crate::decontamination::{decontaminate_foreground_in_place, DecontaminationConfig};
use crate::guided_filter::{trimap_guided_filter, GuidedFilterConfig};
use crate::png_encode::{decode_straight_rgba_png, encode_straight_rgba_png};
use crate::solid_bg::{
    analyze_border_background, classify_auto_matting_mode, refine_photo_ai_studio_edges_in_place,
    run_solid_graphic_matte_in_place, AutoModeReason, MattingMode, SolidBgConfig,
};
use crate::trimap_band::{
    adaptive_trimap_radius, build_trimap_from_coarse_mask, compress_mask_lz4, decompress_mask_lz4,
    upsample_mask_bilinear_u8,
};

#[wasm_bindgen]
pub fn core_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

#[wasm_bindgen]
pub fn simd128_enabled() -> bool {
    cfg!(target_feature = "simd128")
}

/// Runs a minimal in-memory sanity check for both pure-Rust PNG (straight-alpha)
/// and pure-Rust JPG encoders. Returns bitmask: bit 0 = PNG ok, bit 1 = JPG ok.
#[wasm_bindgen]
pub fn self_test_encoders() -> u8 {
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

/// Full Milestone 2 optical post-processing result returned across WASM boundary.
#[wasm_bindgen]
pub struct OpticalMatteOutput {
    base_png: Vec<u8>,
    mask_lz4: Vec<u8>,
    thumb_png: Vec<u8>,
    bbox: CleanAlphaBBox,
    thumb_w: u32,
    thumb_h: u32,
    speckles_removed: u32,
    solid_bg_detected: bool,
    resolved_matting_mode: u8,
    auto_reason_code: u8,
}

#[wasm_bindgen]
impl OpticalMatteOutput {
    pub fn take_base_png(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.base_png)
    }

    pub fn take_mask_lz4(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.mask_lz4)
    }

    pub fn take_thumb_png(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.thumb_png)
    }

    pub fn bbox_x(&self) -> u32 {
        self.bbox.x
    }

    pub fn bbox_y(&self) -> u32 {
        self.bbox.y
    }

    pub fn bbox_w(&self) -> u32 {
        self.bbox.width
    }

    pub fn bbox_h(&self) -> u32 {
        self.bbox.height
    }

    pub fn thumb_w(&self) -> u32 {
        self.thumb_w
    }

    pub fn thumb_h(&self) -> u32 {
        self.thumb_h
    }

    pub fn speckles_removed(&self) -> u32 {
        self.speckles_removed
    }

    pub fn solid_bg_detected(&self) -> bool {
        self.solid_bg_detected
    }

    /// Actual engine executed for this image: `0 = PhotoAi`, `1 = SolidGraphic`.
    pub fn resolved_matting_mode(&self) -> u8 {
        self.resolved_matting_mode
    }

    /// Typed `AutoModeReason` code explaining how the engine was chosen (`0..=6`).
    pub fn auto_reason_code(&self) -> u8 {
        self.auto_reason_code
    }
}

/// Executes the complete full-resolution optical matting pipeline inside Rust/WASM
/// with default `MattingMode::PhotoAi` (natural photos).
pub fn run_optical_matte_pipeline(
    rgba_in: &[u8],
    width: u32,
    height: u32,
    coarse_mask: &[f32],
    mask_w: u32,
    mask_h: u32,
    thumb_max_px: u32,
) -> Result<OpticalMatteOutput, String> {
    run_optical_matte_pipeline_with_mode(
        rgba_in,
        width,
        height,
        coarse_mask,
        mask_w,
        mask_h,
        thumb_max_px,
        MattingMode::PhotoAi,
        SolidBgConfig::default(),
    )
}

/// Executes the full-resolution optical matting pipeline with selectable mode (copying `rgba_in`).
#[allow(clippy::too_many_arguments)]
pub fn run_optical_matte_pipeline_with_mode(
    rgba_in: &[u8],
    width: u32,
    height: u32,
    coarse_mask: &[f32],
    mask_w: u32,
    mask_h: u32,
    thumb_max_px: u32,
    mode: MattingMode,
    solid_cfg: SolidBgConfig,
) -> Result<OpticalMatteOutput, String> {
    run_optical_matte_pipeline_in_place(
        rgba_in.to_vec(),
        width,
        height,
        coarse_mask,
        mask_w,
        mask_h,
        thumb_max_px,
        mode,
        solid_cfg,
    )
}

/// Executes the full-resolution optical matting pipeline **in-place** on owned `rgba_buf`,
/// eliminating the redundant full-frame RGBA clone (`-144 MB` peak RAM at 36 MP in both
/// `PhotoAi` and `SolidGraphic` modes).
#[allow(clippy::too_many_arguments)]
pub fn run_optical_matte_pipeline_in_place(
    mut rgba_buf: Vec<u8>,
    width: u32,
    height: u32,
    coarse_mask: &[f32],
    mask_w: u32,
    mask_h: u32,
    thumb_max_px: u32,
    mode: MattingMode,
    solid_cfg: SolidBgConfig,
) -> Result<OpticalMatteOutput, String> {
    let w = width as usize;
    let h = height as usize;
    let mw = mask_w as usize;
    let mh = mask_h as usize;

    let expected_rgba = w
        .checked_mul(h)
        .and_then(|px| px.checked_mul(4))
        .ok_or_else(|| "Image dimensions overflow".to_string())?;
    let expected_mask = mw
        .checked_mul(mh)
        .ok_or_else(|| "Mask dimensions overflow".to_string())?;

    if w == 0 || h == 0 || rgba_buf.len() != expected_rgba {
        return Err("Invalid RGBA buffer size for optical matting".to_string());
    }
    if mw == 0 || mh == 0 || coarse_mask.len() != expected_mask {
        return Err("Invalid coarse mask buffer size for optical matting".to_string());
    }

    // Sub-millisecond border uniformity probe (also powers UI "Solid BG detected" recommendation)
    let border_profile = analyze_border_background(&rgba_buf, w, h);
    let solid_bg_detected = border_profile.is_uniform_bg;
    let coarse_u8 = upsample_mask_bilinear_u8(coarse_mask, mw, mh, w, h);

    let (resolved_mode, auto_reason) = match mode {
        MattingMode::Auto => {
            classify_auto_matting_mode(&rgba_buf, &coarse_u8, w, h, border_profile)
        }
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
        SolidBgConfig {
            tolerance: solid_cfg.tolerance.max(1.35),
            remove_all_interior_holes: solid_cfg.remove_all_interior_holes,
        }
    } else {
        solid_cfg
    };

    let (refined_alpha, bbox, speckles_removed) = if resolved_mode == MattingMode::SolidGraphic {
        let alpha_out = run_solid_graphic_matte_in_place(
            &mut rgba_buf,
            &coarse_u8,
            w,
            h,
            border_profile,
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

        decontaminate_foreground_in_place(
            &mut rgba_buf,
            &alpha_out,
            w,
            h,
            DecontaminationConfig::default(),
        );
        if solid_bg_detected {
            refine_photo_ai_studio_edges_in_place(&mut rgba_buf, &alpha_out, border_profile);
        }
        (alpha_out, clean_bbox, removed)
    };

    let mask_lz4 = compress_mask_lz4(&refined_alpha);
    drop(refined_alpha);

    let (thumb_rgba, thumb_w, thumb_h) =
        downscale_straight_rgba_thumbnail(&rgba_buf, w, h, (thumb_max_px as usize).clamp(32, 300));
    let thumb_png = encode_straight_rgba_png(&thumb_rgba, thumb_w, thumb_h)?;
    drop(thumb_rgba);

    let base_png = encode_straight_rgba_png(&rgba_buf, width, height)?;
    drop(rgba_buf);

    Ok(OpticalMatteOutput {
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

#[wasm_bindgen]
#[allow(clippy::too_many_arguments)]
pub fn process_optical_matte(
    rgba_in: Vec<u8>,
    width: u32,
    height: u32,
    coarse_mask: &[f32],
    mask_w: u32,
    mask_h: u32,
    thumb_max_px: u32,
    matting_mode: u8,
    solid_tolerance: f32,
    remove_interior_holes: bool,
) -> Result<OpticalMatteOutput, JsValue> {
    run_optical_matte_pipeline_in_place(
        rgba_in,
        width,
        height,
        coarse_mask,
        mask_w,
        mask_h,
        thumb_max_px,
        MattingMode::from_code(matting_mode),
        SolidBgConfig {
            tolerance: solid_tolerance,
            remove_all_interior_holes: remove_interior_holes,
        },
    )
    .map_err(|err| JsValue::from_str(&err))
}

#[wasm_bindgen]
#[allow(clippy::too_many_arguments)]
pub fn export_from_base_png(
    base_png: &[u8],
    bbox_x: u32,
    bbox_y: u32,
    bbox_w: u32,
    bbox_h: u32,
    auto_trim: bool,
    padding_pct: u8,
    aspect_mode: u8,
    bg_solid: bool,
    bg_r: u8,
    bg_g: u8,
    bg_b: u8,
    output_jpg: bool,
    jpg_quality: u8,
) -> Result<Vec<u8>, JsValue> {
    let (rgba, w, h) = decode_straight_rgba_png(base_png).map_err(|e| JsValue::from_str(&e))?;
    apply_export_preset(
        &rgba,
        w as usize,
        h as usize,
        CleanAlphaBBox {
            x: bbox_x,
            y: bbox_y,
            width: bbox_w,
            height: bbox_h,
        },
        ExportPresetOptions {
            auto_trim,
            padding_percent: padding_pct,
            aspect_mode: AspectRatioMode::from_code(aspect_mode),
            bg_solid,
            bg_rgb: [bg_r, bg_g, bg_b],
            output_jpg,
            jpg_quality,
        },
    )
    .map_err(|e| JsValue::from_str(&e))
}

/// Dirty-ROI RGBA patch returned to JS after a local brush stroke or undo.
#[wasm_bindgen]
pub struct BrushPatchOutput {
    x: u32,
    y: u32,
    width: u32,
    height: u32,
    rgba: Vec<u8>,
}

#[wasm_bindgen]
impl BrushPatchOutput {
    pub fn x(&self) -> u32 {
        self.x
    }

    pub fn y(&self) -> u32 {
        self.y
    }

    pub fn width(&self) -> u32 {
        self.width
    }

    pub fn height(&self) -> u32 {
        self.height
    }

    pub fn take_rgba(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.rgba)
    }
}

impl From<BrushRoiPatch> for BrushPatchOutput {
    fn from(patch: BrushRoiPatch) -> Self {
        Self {
            x: patch.x,
            y: patch.y,
            width: patch.width,
            height: patch.height,
            rgba: patch.rgba,
        }
    }
}

/// Stateful WASM brush refinement session held inside `optical.worker.ts` while modal is open.
#[wasm_bindgen]
pub struct BrushSession {
    core: BrushSessionCore,
}

#[wasm_bindgen]
impl BrushSession {
    /// Initializes a brush session from full-res original RGBA, encoded `.base.png`,
    /// and optional `.mask.lz4` (falls back to `.base.png` alpha channel if empty).
    #[wasm_bindgen(constructor)]
    pub fn new(
        orig_rgba: &[u8],
        base_png: &[u8],
        mask_lz4: &[u8],
    ) -> Result<BrushSession, JsValue> {
        let (work_rgba, w, h) =
            decode_straight_rgba_png(base_png).map_err(|e| JsValue::from_str(&e))?;
        let width = w as usize;
        let height = h as usize;
        let n = width * height;

        if orig_rgba.len() != n * 4 {
            return Err(JsValue::from_str(
                "Original RGBA dimensions do not match base PNG",
            ));
        }

        let alpha = if !mask_lz4.is_empty() {
            match decompress_mask_lz4(mask_lz4) {
                Ok(restored) if restored.len() == n => restored,
                _ => {
                    let px: &[[u8; 4]] = bytemuck::cast_slice(&work_rgba);
                    px.iter().map(|p| p[3]).collect()
                }
            }
        } else {
            let px: &[[u8; 4]] = bytemuck::cast_slice(&work_rgba);
            px.iter().map(|p| p[3]).collect()
        };

        let core = BrushSessionCore::new(orig_rgba.to_vec(), work_rgba, alpha, width, height)
            .map_err(|e| JsValue::from_str(&e))?;
        Ok(Self { core })
    }

    pub fn width(&self) -> u32 {
        self.core.width() as u32
    }

    pub fn height(&self) -> u32 {
        self.core.height() as u32
    }

    pub fn can_undo(&self) -> bool {
        self.core.can_undo()
    }

    pub fn copy_work_rgba(&self) -> Vec<u8> {
        self.core.work_rgba().to_vec()
    }

    pub fn apply_stroke(
        &mut self,
        points: &[f32],
        radius: f32,
        mode_code: u8,
        hardness: f32,
    ) -> Option<BrushPatchOutput> {
        self.core
            .apply_stroke(points, radius, BrushMode::from_code(mode_code), hardness)
            .map(BrushPatchOutput::from)
    }

    pub fn undo(&mut self) -> Option<BrushPatchOutput> {
        self.core.undo().map(BrushPatchOutput::from)
    }

    pub fn commit(&self, thumb_max_px: u32) -> Result<OpticalMatteOutput, JsValue> {
        let res = self
            .core
            .commit(thumb_max_px)
            .map_err(|e| JsValue::from_str(&e))?;
        Ok(OpticalMatteOutput {
            base_png: res.base_png,
            mask_lz4: res.mask_lz4,
            thumb_png: res.thumb_png,
            bbox: res.bbox,
            thumb_w: res.thumb_w,
            thumb_h: res.thumb_h,
            speckles_removed: 0,
            solid_bg_detected: false,
            resolved_matting_mode: 0,
            auto_reason_code: 0,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn self_test_passes_both_encoders() {
        assert_eq!(self_test_encoders(), 3);
    }

    #[test]
    fn full_optical_pipeline_produces_valid_base_png_mask_lz4_and_thumb() {
        let w = 120usize;
        let h = 90usize;
        let mut rgba = vec![0u8; w * h * 4];
        let mut mask = vec![0.0f32; 32 * 32];

        for y in 0..h {
            for x in 0..w {
                let i = (y * w + x) * 4;
                let inside = (30..90).contains(&x) && (20..70).contains(&y);
                if inside {
                    rgba[i..i + 4].copy_from_slice(&[240, 240, 240, 255]);
                } else {
                    rgba[i..i + 4].copy_from_slice(&[20, 180, 40, 255]);
                }
            }
        }
        for my in 0..32 {
            for mx in 0..32 {
                let inside = (8..24).contains(&mx) && (7..25).contains(&my);
                mask[my * 32 + mx] = if inside { 1.0 } else { 0.0 };
            }
        }

        let mut out = run_optical_matte_pipeline(&rgba, w as u32, h as u32, &mask, 32, 32, 64)
            .expect("optical pipeline must succeed");
        let base_png = out.take_base_png();
        let mask_lz4 = out.take_mask_lz4();
        let thumb_png = out.take_thumb_png();

        assert!(base_png.starts_with(&[0x89, b'P', b'N', b'G']));
        assert!(thumb_png.starts_with(&[0x89, b'P', b'N', b'G']));
        assert!(out.thumb_w() <= 64 && out.thumb_h() <= 64);

        let restored_mask = trimap_band::decompress_mask_lz4(&mask_lz4).expect("lz4 valid");
        assert_eq!(restored_mask.len(), w * h);
        // White center must remain hard-locked at 255
        assert_eq!(restored_mask[45 * w + 60], 255);
        // Green backdrop corner must remain hard-locked at 0
        assert_eq!(restored_mask[0], 0);
    }

    #[test]
    #[ignore]
    fn bench_12mp_optical_pipeline_breakdown() {
        use std::time::Instant;
        let w = 4000usize;
        let h = 3000usize;
        let mut rgba = vec![0u8; w * h * 4];
        let mut coarse_mask = vec![0.0f32; 1024 * 1024];

        for y in 0..h {
            let inside_y = (400..2600).contains(&y);
            let row = y * w;
            for x in 0..w {
                let i = (row + x) * 4;
                if inside_y && (800..3200).contains(&x) {
                    rgba[i] = 240;
                    rgba[i + 1] = 235;
                    rgba[i + 2] = 230;
                    rgba[i + 3] = 255;
                } else {
                    rgba[i] = 40;
                    rgba[i + 1] = 170;
                    rgba[i + 2] = 60;
                    rgba[i + 3] = 255;
                }
            }
        }
        for my in 0..1024 {
            let inside_y = (136..888).contains(&my);
            for mx in 0..1024 {
                coarse_mask[my * 1024 + mx] =
                    if inside_y && (204..820).contains(&mx) { 1.0 } else { 0.0 };
            }
        }

        let t0 = Instant::now();
        let coarse_u8 = upsample_mask_bilinear_u8(&coarse_mask, 1024, 1024, w, h);
        let t1 = Instant::now();
        let r = adaptive_trimap_radius(w as u32, h as u32);
        let trimap = build_trimap_from_coarse_mask(&coarse_mask, 1024, 1024, w, h);
        let t2 = Instant::now();
        let gf_cfg = GuidedFilterConfig::for_dimensions(w, h, r);
        let mut refined = trimap_guided_filter(&rgba, &coarse_u8, &trimap, w, h, gf_cfg);
        let t3 = Instant::now();
        let (_bbox, _speckles) = filter_speckles_with_trimap(
            &mut refined,
            Some(&trimap),
            w,
            h,
            SPECKLE_MIN_PIXELS,
            CLEAN_BBOX_ALPHA_THRESHOLD,
        );
        let t4 = Instant::now();
        decontaminate_foreground_in_place(&mut rgba, &refined, w, h, DecontaminationConfig::default());
        let t5 = Instant::now();
        let _lz4 = compress_mask_lz4(&refined);
        let _png = encode_straight_rgba_png(&rgba, w as u32, h as u32).expect("png");
        let t6 = Instant::now();
        let (thumb, tw, th) = downscale_straight_rgba_thumbnail(&rgba, w, h, 300);
        let _tpng = encode_straight_rgba_png(&thumb, tw, th).expect("thumb");
        let t7 = Instant::now();

        println!(
            "12MP (4000x3000) breakdown:\n  upsample: {:?}\n  trimap: {:?}\n  guided_filter: {:?}\n  speckle+bbox: {:?}\n  decontamination: {:?}\n  lz4+png: {:?}\n  thumb: {:?}\n  TOTAL: {:?}",
            t1 - t0,
            t2 - t1,
            t3 - t2,
            t4 - t3,
            t5 - t4,
            t6 - t5,
            t7 - t6,
            t7 - t0,
        );
    }
}
