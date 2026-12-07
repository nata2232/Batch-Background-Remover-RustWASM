/// Computes adaptive morphological trimap transition-band radius:
/// `clamp(round(max(W, H) * 0.005), 4, 28)`.
pub fn adaptive_trimap_radius(width: u32, height: u32) -> u32 {
    let long_edge = f64::from(width.max(height));
    let raw = (long_edge * 0.005).round() as u32;
    raw.clamp(4, 28)
}

/// Compresses a single-channel 8-bit alpha mask for OPFS `.mask.lz4` storage.
pub fn compress_mask_lz4(mask: &[u8]) -> Vec<u8> {
    lz4_flex::block::compress_prepend_size(mask)
}

/// Decompresses an OPFS `.mask.lz4` payload back into a single-channel 8-bit alpha mask.
pub fn decompress_mask_lz4(compressed: &[u8]) -> Result<Vec<u8>, String> {
    lz4_flex::block::decompress_size_prepended(compressed)
        .map_err(|err| format!("LZ4 mask decompress failed: {err}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clamps_adaptive_radius_to_spec_bounds() {
        assert_eq!(adaptive_trimap_radius(400, 300), 4);
        assert_eq!(adaptive_trimap_radius(4000, 3000), 20);
        assert_eq!(adaptive_trimap_radius(6000, 4000), 28);
    }

    #[test]
    fn roundtrips_mask_with_lz4_compression() {
        let mut mask = vec![0u8; 4096];
        for px in &mut mask[1024..3072] {
            *px = 255;
        }
        let compressed = compress_mask_lz4(&mask);
        assert!(compressed.len() < mask.len());
        let restored = decompress_mask_lz4(&compressed).expect("LZ4 decode must succeed");
        assert_eq!(restored, mask);
    }
}
