//! Modular Zero-Halo Solid/Canvas Background Matting & Smart Auto Classification engine.
//!
//! Submodules:
//! - [`ai_shield`]: Coarse-grid morphological opening + same-tone AI core shield (`< 1.5ms`).
//! - [`border_profile`]: 4-edge symmetry/vignette probe & algebraic Color-to-Alpha context.
//! - [`auto_classifier`]: `< 1ms` 128x128 strided Auto router.
//! - [`edt`]: Bounded exact $O(N)$ Meijster EDT (`1 B/px`) & clean-room MIT `edtaa3` sub-pixel SDF.
//! - [`flood_fill`]: Scanline span flood fill (const-generic chroma guard) & topological holes.
//! - [`narrow_band`]: Wall-stopped BFS, isotropic EDT, `BandCoreMap`, 2-Color + 3-Color Simplex unmixing.

mod ai_shield;
pub mod auto_classifier;
pub mod bg_field;
pub mod border_profile;
mod color_space;
mod edt;
mod flood_fill;
mod narrow_band;
#[cfg(test)]
mod tests;

pub use auto_classifier::{classify_auto_matting_mode, classify_auto_matting_mode_with_field};
pub use bg_field::{
    fit_checkerboard_bg_field, fit_smooth_studio_bg_field, SmoothStudioBgFit, StudioBgField,
};
pub use border_profile::{analyze_border_background, BorderBgProfile};

use ai_shield::AiToneShield;
use border_profile::UnmixContext;
use flood_fill::{detect_interior_holes, scanline_flood_fill, scanline_flood_fill_with_field};
use narrow_band::run_narrow_band_unmix_in_place;

/// Matting pipeline mode selectable per batch or per image.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MattingMode {
    /// Natural photo pipeline: AI mask + Trimap-Constrained Guided Filter + Blur-Fusion Decontamination.
    PhotoAi = 0,
    /// Hybrid AI + 2-Color Core-Guided Zero-Halo Solid/Canvas Background pipeline for POD designs,
    /// logos, stickers & illustrations.
    SolidGraphic = 1,
    /// Smart per-image auto-classifier routing each image automatically to `SolidGraphic` or `PhotoAi`.
    Auto = 2,
}

impl MattingMode {
    pub fn from_code(code: u8) -> Self {
        match code {
            1 => Self::SolidGraphic,
            2 => Self::Auto,
            _ => Self::PhotoAi,
        }
    }

    pub fn to_resolved_code(self) -> u8 {
        match self {
            Self::SolidGraphic => 1,
            Self::PhotoAi | Self::Auto => 0,
        }
    }
}

/// Typed diagnostic code explaining how the final matting engine was selected.
/// Worker passes ONLY this numeric code to UI (`src/core/i18n.ts`), never display text.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AutoModeReason {
    Manual = 0,
    AutoSolidGraphic = 1,
    AutoPhotoNonUniformBorder = 2,
    AutoPhotoStudioShadow = 3,
    AutoPhotoPhotographic = 4,
    AutoSolidRescuedAiMissed = 5,
    ManualSolidFallbackPhoto = 6,
}

impl AutoModeReason {
    pub fn to_code(self) -> u8 {
        self as u8
    }
}

/// Configuration for the Solid / Graphic BG Zero-Halo Unmixing & Defringe engine.
#[derive(Debug, Clone, Copy)]
pub struct SolidBgConfig {
    /// Edge cleanup / choke strength (strictly affects boundary unmixing/choke, NEVER bloats BG matching):
    /// - `<= 1.15`: **Balanced** (`low_clip = 0.08`, `gamma = 1.15`, `choke = 0`)
    /// - `1.15..=1.50`: **Strong** (`low_clip = 0.18`, `gamma = 1.45`, `choke = floor(0.5 * scale)`)
    /// - `> 1.50`: **Tight** (`low_clip = 0.28`, `gamma = 1.80`, `choke = ceil(1.0 * scale)`)
    pub tolerance: f32,
    /// When false (default), removes outer border-connected BG + strongly AI-confirmed interior holes.
    /// When true, also removes all enclosed pockets strictly matching BG color & chroma.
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

#[derive(Debug, Clone, Copy)]
pub(super) struct SolidPresetParams {
    pub low_clip: f32,
    pub gamma: f32,
    pub choke_steps: u8,
}

// Compact 1-byte/pixel state encoding (strictly 1 byte/px O(N) state array):
// - 0            : STATE_FG (deep unvisited interior foreground — primary clean core RGB seed!)
// - 1..=60       : STATE_BAND pixel; during Phase 3 BFS stores integer step `1..=30`, then
//                  overwritten by exact Meijster half-pixel isotropic Euclidean distance `1..=60`
//                  (`0.5..=30.0 px`) so `edt_buf` drops BEFORE `BandCoreMap` (+0 MB peak RAM!).
// - bit 6 (0x40) : STATE_RIDGE_BIT (exempts verified 1-2px continuous stroke ridges from choke_steps)
// - bit 7 (0x80) : STATE_WALL_BASE (solid ink stop) combined with low 6-bit distance `1..=60`
//                  (max combined value `128 + 64 + 60 = 252 < 254`, zero collision with 254/255!)
// - 254          : STATE_HOLE_VISITED (temporary BFS marker for component-level interior holes)
// - 255          : STATE_BG (definite background)
pub(super) const STATE_FG: u8 = 0;
pub(super) const STATE_BAND_BFS_MAX: u8 = 30;
pub(super) const STATE_BAND_MAX: u8 = 60;
pub(super) const STATE_RIDGE_BIT: u8 = 64;
pub(super) const STATE_WALL_BASE: u8 = 128;
pub(super) const STATE_HOLE_VISITED: u8 = 254;
pub(super) const STATE_BG: u8 = 255;

#[inline(always)]
pub(super) fn is_band_or_wall(st: u8) -> bool {
    let raw = st & !STATE_RIDGE_BIT;
    (1..=STATE_BAND_MAX).contains(&raw)
        || (STATE_WALL_BASE..=STATE_WALL_BASE + STATE_BAND_MAX).contains(&raw)
}

#[inline(always)]
pub(super) fn is_wall_state(st: u8) -> bool {
    st != STATE_HOLE_VISITED && st != STATE_BG && (st & STATE_WALL_BASE) != 0
}

#[inline(always)]
pub(super) fn band_step_of(st: u8) -> u8 {
    st & 0x3F
}

fn preset_params(tolerance: f32, scale: f32) -> SolidPresetParams {
    let tol = if tolerance.is_finite() {
        tolerance
    } else {
        1.0
    };
    if tol <= 1.15 {
        SolidPresetParams {
            low_clip: 0.08,
            gamma: 1.15,
            choke_steps: 0,
        }
    } else if tol <= 1.50 {
        SolidPresetParams {
            low_clip: 0.18,
            gamma: 1.45,
            choke_steps: (0.5 * scale).floor().clamp(0.0, 4.0) as u8,
        }
    } else {
        SolidPresetParams {
            low_clip: 0.28,
            gamma: 1.80,
            choke_steps: (1.0 * scale).ceil().clamp(1.0, 6.0) as u8,
        }
    }
}

/// Runs the full-resolution **Vector-Grade 2-Color Core-Guided Zero-Halo** pipeline
/// returning a newly allocated RGBA output buffer (convenience wrapper over `run_solid_graphic_matte_in_place`).
pub fn run_solid_graphic_matte(
    rgba_in: &[u8],
    coarse_alpha: &[u8],
    width: usize,
    height: usize,
    profile: BorderBgProfile,
    cfg: SolidBgConfig,
) -> (Vec<u8>, Vec<u8>) {
    let mut work = rgba_in.to_vec();
    let alpha =
        run_solid_graphic_matte_in_place(&mut work, coarse_alpha, width, height, profile, cfg);
    (work, alpha)
}

/// Runs the full-resolution **Vector-Grade 2-Color Core-Guided Zero-Halo** pipeline **in-place**
/// on `rgba` (`1 byte/px` state + compact `BandCoreMap` for narrow-band pixels only), cutting peak
/// RAM by 1 full RGBA frame (`-67 MB` at 4K, `-144 MB` at 36 MP).
pub fn run_solid_graphic_matte_in_place(
    rgba: &mut [u8],
    coarse_alpha: &[u8],
    width: usize,
    height: usize,
    profile: BorderBgProfile,
    cfg: SolidBgConfig,
) -> Vec<u8> {
    run_solid_graphic_matte_with_field_in_place(
        rgba,
        coarse_alpha,
        width,
        height,
        profile,
        None,
        cfg,
    )
}

/// Same as [`run_solid_graphic_matte_in_place`], optionally accepting a fitted spatially varying
/// [`StudioBgField`] (`QuadraticPoly` or `HarmonicGrid`) for smooth gradient/vignette studio
/// backdrops while keeping the flat-solid `None` path at zero overhead.
pub fn run_solid_graphic_matte_with_field_in_place(
    rgba: &mut [u8],
    coarse_alpha: &[u8],
    width: usize,
    height: usize,
    profile: BorderBgProfile,
    bg_field: Option<&StudioBgField>,
    cfg: SolidBgConfig,
) -> Vec<u8> {
    let Some(n) = width.checked_mul(height) else {
        return coarse_alpha.to_vec();
    };
    let Some(expected_rgba) = n.checked_mul(4) else {
        return coarse_alpha.to_vec();
    };
    if n == 0 || rgba.len() != expected_rgba || coarse_alpha.len() != n {
        return coarse_alpha.to_vec();
    }

    let scale = (width.max(height) as f32 / 1024.0).clamp(1.0, 6.0);
    let preset = preset_params(cfg.tolerance, scale);
    let bg = bg_field.map_or(profile.bg_rgb, StudioBgField::mean_rgb);
    let bg_i32 = [
        bg[0].round() as i32,
        bg[1].round() as i32,
        bg[2].round() as i32,
    ];
    let unmix = UnmixContext::new(bg, profile.ch_noise_p99);

    let tight_bg_tol = (profile.p99_inlier * 1.15 + 5.0).clamp(12.0, 32.0);
    let tight_bg_tol_sq_i32 = (tight_bg_tol * tight_bg_tol).ceil() as i32;

    let bg_chroma = bg[0].max(bg[1]).max(bg[2]) - bg[0].min(bg[1]).min(bg[2]);
    let bg_luma = 0.299 * bg[0] + 0.587 * bg[1] + 0.114 * bg[2];
    let enforce_chroma_guard = bg_chroma <= 10.0 && bg_luma >= 100.0;
    let raw_max_chroma = (profile.border_chroma_p99 + 14.0).clamp(16.0, 26.0);
    let max_bg_chroma_u8 = if enforce_chroma_guard && (tight_bg_tol * 1.415 > raw_max_chroma) {
        raw_max_chroma.round() as u8
    } else {
        255u8
    };
    let pastel_chroma_u8 = raw_max_chroma.round() as u8;

    let mut state = vec![STATE_FG; n];
    let mut edt_buf: Vec<u8> = Vec::new();

    let (shield, bg_spans, interior_bg_pixels) = {
        let pixels: &[[u8; 4]] = bytemuck::cast_slice(rgba);
        let shield = AiToneShield::build(
            width,
            height,
            pixels,
            coarse_alpha,
            bg_i32,
            bg_field,
            tight_bg_tol_sq_i32,
        );
        let spans = if let Some(field) = bg_field {
            scanline_flood_fill_with_field(
                width,
                height,
                pixels,
                coarse_alpha,
                &shield,
                &mut state,
                field,
                tight_bg_tol_sq_i32,
                max_bg_chroma_u8,
            )
        } else {
            match (max_bg_chroma_u8 != 255, shield.is_active()) {
                (false, false) => scanline_flood_fill::<false, false>(
                    width,
                    height,
                    pixels,
                    coarse_alpha,
                    &shield,
                    &mut state,
                    bg_i32,
                    tight_bg_tol_sq_i32,
                    max_bg_chroma_u8,
                ),
                (false, true) => scanline_flood_fill::<false, true>(
                    width,
                    height,
                    pixels,
                    coarse_alpha,
                    &shield,
                    &mut state,
                    bg_i32,
                    tight_bg_tol_sq_i32,
                    max_bg_chroma_u8,
                ),
                (true, false) => scanline_flood_fill::<true, false>(
                    width,
                    height,
                    pixels,
                    coarse_alpha,
                    &shield,
                    &mut state,
                    bg_i32,
                    tight_bg_tol_sq_i32,
                    max_bg_chroma_u8,
                ),
                (true, true) => scanline_flood_fill::<true, true>(
                    width,
                    height,
                    pixels,
                    coarse_alpha,
                    &shield,
                    &mut state,
                    bg_i32,
                    tight_bg_tol_sq_i32,
                    max_bg_chroma_u8,
                ),
            }
        };
        let is_light_bg = bg_luma >= 180.0;
        let is_dark_bg = bg_luma <= 24.0;
        let holes = detect_interior_holes(
            width,
            height,
            pixels,
            coarse_alpha,
            &shield,
            &mut state,
            &mut edt_buf,
            bg_i32,
            bg_field,
            tight_bg_tol_sq_i32,
            max_bg_chroma_u8,
            cfg.remove_all_interior_holes,
            is_light_bg,
            is_dark_bg,
            scale,
        );
        (shield, spans, holes)
    };

    run_narrow_band_unmix_in_place(
        rgba,
        coarse_alpha,
        &shield,
        width,
        height,
        &mut state,
        edt_buf,
        bg_spans,
        interior_bg_pixels,
        bg,
        bg_i32,
        bg_field,
        unmix,
        preset,
        scale,
        tight_bg_tol,
        enforce_chroma_guard,
        pastel_chroma_u8,
    )
}
