use png::{BitDepth, ColorType, Compression, Decoder, Encoder, FilterType, Transformations};

/// Hard pixel-count ceiling when decoding untrusted/OPFS PNG bytes inside WASM32
/// (`8000x8000 = 64 MP`, `256 MB` RGBA) to prevent OOM traps from corrupted headers.
pub const MAX_DECODED_PNG_PIXELS: usize = 64_000_000;

/// Encodes straight-alpha RGBA8 pixels directly to PNG without any premultiplication loss.
pub fn encode_straight_rgba_png(
    rgba: &[u8],
    width: u32,
    height: u32,
) -> Result<Vec<u8>, String> {
    let expected_len = (width as usize)
        .checked_mul(height as usize)
        .and_then(|px| px.checked_mul(4))
        .ok_or_else(|| "Image dimensions overflow".to_string())?;

    if width == 0 || height == 0 || rgba.len() != expected_len {
        return Err("Invalid RGBA buffer length or image dimensions".to_string());
    }

    let mut out = Vec::with_capacity(expected_len / 4);
    {
        let mut encoder = Encoder::new(&mut out, width, height);
        encoder.set_color(ColorType::Rgba);
        encoder.set_depth(BitDepth::Eight);
        encoder.set_compression(Compression::Fast);
        encoder.set_filter(FilterType::Sub);

        let mut writer = encoder
            .write_header()
            .map_err(|err| format!("PNG header write failed: {err}"))?;
        writer
            .write_image_data(rgba)
            .map_err(|err| format!("PNG pixel write failed: {err}"))?;
    }

    Ok(out)
}

/// Decodes a straight-alpha RGBA8 `.base.png` stored in OPFS back into raw RGBA8 bytes + dimensions.
pub fn decode_straight_rgba_png(png_bytes: &[u8]) -> Result<(Vec<u8>, u32, u32), String> {
    let decoder = Decoder::new(png_bytes);
    let mut reader = decoder
        .read_info()
        .map_err(|err| format!("PNG header decode failed: {err}"))?;
    let header_info = reader.info();
    let pixel_count = (header_info.width as usize)
        .checked_mul(header_info.height as usize)
        .ok_or_else(|| "PNG dimensions overflow".to_string())?;
    if pixel_count == 0 || pixel_count > MAX_DECODED_PNG_PIXELS {
        return Err(format!(
            "PNG dimensions exceed safety limit ({}x{})",
            header_info.width, header_info.height
        ));
    }
    let out_size = reader.output_buffer_size();
    let max_bytes = MAX_DECODED_PNG_PIXELS.saturating_mul(8);
    if out_size == 0 || out_size > max_bytes {
        return Err("PNG output buffer size exceeds safety limit".to_string());
    }
    let mut buf = vec![0u8; out_size];
    let info = reader
        .next_frame(&mut buf)
        .map_err(|err| format!("PNG frame decode failed: {err}"))?;

    if info.color_type != ColorType::Rgba || info.bit_depth != BitDepth::Eight {
        return Err("Expected 8-bit RGBA PNG input".to_string());
    }
    buf.truncate(info.buffer_size());
    Ok((buf, info.width, info.height))
}

/// Decodes an arbitrary user-uploaded PNG (RGBA8, RGB8, Gray8, GrayAlpha8, Palette, or 16-bit)
/// directly to **straight-alpha RGBA8** inside Rust/WASM without touching `OffscreenCanvas 2D`
/// (eliminates premultiplied-alpha RGB quantization and Brave/Firefox canvas fingerprinting noise).
/// Only decodes when PNG dimensions match `(expected_width, expected_height)` so downscaled
/// images fall back cleanly to hardware-accelerated bilinear scaling.
pub fn decode_input_png_to_rgba(
    png_bytes: &[u8],
    expected_width: u32,
    expected_height: u32,
) -> Result<Vec<u8>, String> {
    let mut decoder = Decoder::new(png_bytes);
    decoder.set_transformations(Transformations::EXPAND | Transformations::STRIP_16);
    let mut reader = decoder
        .read_info()
        .map_err(|err| format!("PNG input header decode failed: {err}"))?;

    let header_info = reader.info();
    if header_info.width != expected_width || header_info.height != expected_height {
        return Err(format!(
            "PNG dimensions {}x{} differ from target {}x{}",
            header_info.width, header_info.height, expected_width, expected_height
        ));
    }
    let pixel_count = (header_info.width as usize)
        .checked_mul(header_info.height as usize)
        .ok_or_else(|| "PNG input dimensions overflow".to_string())?;
    if pixel_count == 0 || pixel_count > MAX_DECODED_PNG_PIXELS {
        return Err("PNG input exceeds safety pixel ceiling".to_string());
    }
    let out_size = reader.output_buffer_size();
    let max_bytes = MAX_DECODED_PNG_PIXELS.saturating_mul(8);
    if out_size == 0 || out_size > max_bytes {
        return Err("PNG input buffer size exceeds safety limit".to_string());
    }

    let mut raw = vec![0u8; out_size];
    let info = reader
        .next_frame(&mut raw)
        .map_err(|err| format!("PNG input frame decode failed: {err}"))?;
    if info.bit_depth != BitDepth::Eight {
        return Err("Unsupported PNG bit depth after STRIP_16".to_string());
    }
    raw.truncate(info.buffer_size());

    match info.color_type {
        ColorType::Rgba => {
            if raw.len() != pixel_count * 4 {
                return Err("Unexpected RGBA PNG frame size".to_string());
            }
            Ok(raw)
        }
        ColorType::Rgb => {
            if raw.len() != pixel_count * 3 {
                return Err("Unexpected RGB PNG frame size".to_string());
            }
            let mut rgba = vec![255u8; pixel_count * 4];
            for (src, dst) in raw.chunks_exact(3).zip(rgba.chunks_exact_mut(4)) {
                dst[0] = src[0];
                dst[1] = src[1];
                dst[2] = src[2];
                dst[3] = 255;
            }
            Ok(rgba)
        }
        ColorType::GrayscaleAlpha => {
            if raw.len() != pixel_count * 2 {
                return Err("Unexpected GrayAlpha PNG frame size".to_string());
            }
            let mut rgba = vec![0u8; pixel_count * 4];
            for (src, dst) in raw.chunks_exact(2).zip(rgba.chunks_exact_mut(4)) {
                let g = src[0];
                dst[0] = g;
                dst[1] = g;
                dst[2] = g;
                dst[3] = src[1];
            }
            Ok(rgba)
        }
        ColorType::Grayscale => {
            if raw.len() != pixel_count {
                return Err("Unexpected Grayscale PNG frame size".to_string());
            }
            let mut rgba = vec![255u8; pixel_count * 4];
            for (&g, dst) in raw.iter().zip(rgba.chunks_exact_mut(4)) {
                dst[0] = g;
                dst[1] = g;
                dst[2] = g;
                dst[3] = 255;
            }
            Ok(rgba)
        }
        ColorType::Indexed => Err("Unexpected Indexed PNG after EXPAND".to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn straight_alpha_rgb_is_preserved_bit_for_bit() {
        let input: [u8; 8] = [
            200, 100, 50, 128, // semi-transparent pixel
            250, 15, 25, 0, // fully transparent pixel with non-zero RGB
        ];
        let encoded = encode_straight_rgba_png(&input, 2, 1).expect("PNG encoding must succeed");
        let (decoded, w, h) = decode_straight_rgba_png(&encoded).expect("PNG decode must succeed");
        assert_eq!((w, h), (2, 1));
        assert_eq!(decoded, input);
    }

    #[test]
    fn input_png_decoder_preserves_low_alpha_and_expands_rgb_cleanly() {
        // Low-alpha straight RGBA (alpha = 1 & 5 would be destroyed by premultiplied Canvas 2D!)
        let low_alpha: [u8; 8] = [213, 87, 42, 1, 17, 240, 199, 5];
        let rgba_png = encode_straight_rgba_png(&low_alpha, 2, 1).expect("encode");
        let restored = decode_input_png_to_rgba(&rgba_png, 2, 1).expect("decode RGBA");
        assert_eq!(restored, low_alpha);

        // Dimension mismatch returns Err so worker falls back to resize path
        assert!(decode_input_png_to_rgba(&rgba_png, 4, 4).is_err());

        // RGB8 PNG expands cleanly with alpha = 255
        let mut rgb_png = Vec::new();
        {
            let mut enc = Encoder::new(&mut rgb_png, 2, 1);
            enc.set_color(ColorType::Rgb);
            enc.set_depth(BitDepth::Eight);
            let mut writer = enc.write_header().expect("header");
            writer
                .write_image_data(&[10, 20, 30, 200, 150, 100])
                .expect("write");
        }
        let expanded = decode_input_png_to_rgba(&rgb_png, 2, 1).expect("decode RGB");
        assert_eq!(expanded, vec![10, 20, 30, 255, 200, 150, 100, 255]);
    }
}
