use png::{BitDepth, ColorType, Compression, Encoder, FilterType};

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

    let mut out = Vec::with_capacity(expected_len / 2);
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

#[cfg(test)]
mod tests {
    use super::*;
    use png::Decoder;

    #[test]
    fn straight_alpha_rgb_is_preserved_bit_for_bit() {
        let input: [u8; 8] = [
            200, 100, 50, 128, // semi-transparent pixel
            250, 15, 25, 0, // fully transparent pixel with non-zero RGB
        ];
        let encoded = encode_straight_rgba_png(&input, 2, 1).expect("PNG encoding must succeed");

        let decoder = Decoder::new(encoded.as_slice());
        let mut reader = decoder.read_info().expect("PNG decode must succeed");
        let mut decoded = vec![0u8; reader.output_buffer_size()];
        let info = reader
            .next_frame(&mut decoded)
            .expect("PNG frame read must succeed");

        assert_eq!(info.width, 2);
        assert_eq!(info.height, 1);
        assert_eq!(&decoded[..input.len()], &input);
    }
}
