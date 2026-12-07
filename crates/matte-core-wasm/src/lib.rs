pub mod brush_refine;
pub mod crop_export;
pub mod decontamination;
pub mod guided_filter;
pub mod png_encode;
pub mod trimap_band;

use wasm_bindgen::prelude::*;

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

    if let Ok(png_bytes) = png_encode::encode_straight_rgba_png(&rgba, 2, 2) {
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn self_test_passes_both_encoders() {
        assert_eq!(self_test_encoders(), 3);
    }
}
