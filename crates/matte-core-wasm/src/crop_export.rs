use jpeg_encoder::{ColorType, Encoder};

/// Composites straight-alpha RGBA8 foreground over an opaque RGB8 background.
pub fn composite_rgba_over_rgb(rgba: &[u8], bg_rgb: [u8; 3]) -> Vec<u8> {
    let aligned_len = (rgba.len() / 4) * 4;
    let pixels: &[[u8; 4]] = bytemuck::cast_slice(&rgba[..aligned_len]);
    let mut rgb = Vec::with_capacity(pixels.len() * 3);

    for &[sr, sg, sb, sa] in pixels {
        let a = u16::from(sa);
        let inv_a = 255u16 - a;
        let r = ((u16::from(sr) * a + u16::from(bg_rgb[0]) * inv_a + 127) / 255) as u8;
        let g = ((u16::from(sg) * a + u16::from(bg_rgb[1]) * inv_a + 127) / 255) as u8;
        let b = ((u16::from(sb) * a + u16::from(bg_rgb[2]) * inv_a + 127) / 255) as u8;
        rgb.push(r);
        rgb.push(g);
        rgb.push(b);
    }

    rgb
}

/// Encodes opaque RGB8 pixels to JPEG inside Rust/WASM (no Canvas 2D dependency).
pub fn encode_rgb_jpeg(
    rgb: &[u8],
    width: u16,
    height: u16,
    quality: u8,
) -> Result<Vec<u8>, String> {
    let expected_len = usize::from(width) * usize::from(height) * 3;
    if width == 0 || height == 0 || rgb.len() != expected_len {
        return Err("Invalid RGB buffer length or JPEG dimensions".to_string());
    }

    let clamped_quality = quality.clamp(1, 100);
    let mut out = Vec::with_capacity(expected_len / 4);
    let encoder = Encoder::new(&mut out, clamped_quality);
    encoder
        .encode(rgb, width, height, ColorType::Rgb)
        .map_err(|err| format!("JPEG encode failed: {err}"))?;

    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn composites_straight_alpha_onto_white_background() {
        let rgba: [u8; 8] = [0, 0, 0, 0, 200, 100, 50, 255];
        let rgb = composite_rgba_over_rgb(&rgba, [255, 255, 255]);
        assert_eq!(rgb, vec![255, 255, 255, 200, 100, 50]);
    }

    #[test]
    fn encodes_valid_jpeg_markers() {
        let rgb = vec![240u8, 120, 60].repeat(4);
        let bytes = encode_rgb_jpeg(&rgb, 2, 2, 92).expect("JPEG encode must succeed");
        assert!(bytes.starts_with(&[0xFF, 0xD8, 0xFF]));
        assert!(bytes.ends_with(&[0xFF, 0xD9]));
    }
}
