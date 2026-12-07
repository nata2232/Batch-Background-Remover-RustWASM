use png::{BitDepth, ColorType, Compression, Decoder, Encoder, FilterType};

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
    let mut buf = vec![0u8; reader.output_buffer_size()];
    let info = reader
        .next_frame(&mut buf)
        .map_err(|err| format!("PNG frame decode failed: {err}"))?;

    if info.color_type != ColorType::Rgba || info.bit_depth != BitDepth::Eight {
        return Err("Expected 8-bit RGBA PNG input".to_string());
    }
    buf.truncate(info.buffer_size());
    Ok((buf, info.width, info.height))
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
}
