use png::{BitDepth, ColorType, Compression, Decoder, Encoder, FilterType, Limits, Transformations};

/// Hard pixel-count ceiling when decoding untrusted/OPFS PNG bytes inside WASM32
/// (`8000x8000 = 64 MP`, `256 MB` RGBA) to prevent OOM traps from corrupted headers.
pub const MAX_DECODED_PNG_PIXELS: usize = 64_000_000;

/// Tight internal decoder allocation cap (`8 MiB`) to prevent crafted metadata (`zTXt`/`iCCP`)
/// or degenerate scanline bombs from permanently bloating WASM linear memory.
const MAX_PNG_METADATA_BYTES: usize = 8 * 1024 * 1024;

/// Scans PNG chunk headers without allocating to detect an `eXIf` chunk before `IEND`.
/// Since `png 0.17` does not apply EXIF orientation transforms, PNGs carrying `eXIf` are
/// rejected cleanly so `optical.worker.ts` falls back to `createImageBitmap({ imageOrientation: 'from-image' })`.
fn has_exif_chunk(png_bytes: &[u8]) -> bool {
    const PNG_SIG: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
    if png_bytes.len() < PNG_SIG.len() || png_bytes[..8] != PNG_SIG {
        return false;
    }
    let mut pos = 8usize;
    while let Some(header) = png_bytes.get(pos..pos.saturating_add(8)) {
        let len = u32::from_be_bytes([header[0], header[1], header[2], header[3]]) as usize;
        let chunk_type = &header[4..8];
        if chunk_type == b"eXIf" {
            return true;
        }
        if chunk_type == b"IEND" {
            return false;
        }
        let Some(next) = pos.checked_add(12).and_then(|p| p.checked_add(len)) else {
            return false;
        };
        if next > png_bytes.len() {
            return false;
        }
        pos = next;
    }
    false
}

/// Zero-allocation peek at PNG `IHDR` dimensions (offset 8..24) to validate pixel bounds
/// and size internal scanline decoder limits cleanly for valid ultra-wide strips (e.g. `2.1M x 1`).
fn peek_png_ihdr_dimensions(png_bytes: &[u8]) -> Option<(u32, u32)> {
    const PNG_SIG: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
    if png_bytes.len() < 24 || png_bytes[..8] != PNG_SIG {
        return None;
    }
    let ihdr_len = u32::from_be_bytes([png_bytes[8], png_bytes[9], png_bytes[10], png_bytes[11]]);
    if ihdr_len != 13 || &png_bytes[12..16] != b"IHDR" {
        return None;
    }
    let w = u32::from_be_bytes([png_bytes[16], png_bytes[17], png_bytes[18], png_bytes[19]]);
    let h = u32::from_be_bytes([png_bytes[20], png_bytes[21], png_bytes[22], png_bytes[23]]);
    Some((w, h))
}

fn new_hardened_png_decoder(png_bytes: &[u8]) -> Result<Decoder<&[u8]>, String> {
    let mut limit_bytes = MAX_PNG_METADATA_BYTES;
    if let Some((w, h)) = peek_png_ihdr_dimensions(png_bytes) {
        let pixels = (w as usize)
            .checked_mul(h as usize)
            .ok_or_else(|| "PNG dimensions overflow".to_string())?;
        if pixels == 0 || pixels > MAX_DECODED_PNG_PIXELS {
            return Err(format!("PNG dimensions exceed safety limit ({w}x{h})"));
        }
        // Valid wide strips (e.g. 2_100_000 x 1) need >= 2 scanlines of filter scratch inside `png`
        let scanline_budget = (w as usize)
            .saturating_mul(24)
            .saturating_add(256 * 1024);
        limit_bytes = MAX_PNG_METADATA_BYTES
            .max(scanline_budget)
            .min(MAX_DECODED_PNG_PIXELS.saturating_mul(4));
    }
    let limits = Limits { bytes: limit_bytes };
    let mut decoder = Decoder::new_with_limits(png_bytes, limits);
    decoder.set_ignore_text_chunk(true);
    decoder.set_ignore_iccp_chunk(true);
    Ok(decoder)
}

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
    let decoder = new_hardened_png_decoder(png_bytes)?;
    let mut reader = decoder
        .read_info()
        .map_err(|err| format!("PNG header decode failed: {err}"))?;
    let (out_color, out_depth) = reader.output_color_type();
    if out_color != ColorType::Rgba || out_depth != BitDepth::Eight {
        return Err("Expected 8-bit RGBA PNG input".to_string());
    }
    let header_info = reader.info();
    let width = header_info.width;
    let height = header_info.height;
    let pixel_count = (width as usize)
        .checked_mul(height as usize)
        .ok_or_else(|| "PNG dimensions overflow".to_string())?;
    if pixel_count == 0 || pixel_count > MAX_DECODED_PNG_PIXELS {
        return Err(format!("PNG dimensions exceed safety limit ({width}x{height})"));
    }
    let expected_bytes = pixel_count
        .checked_mul(4)
        .ok_or_else(|| "PNG RGBA buffer size overflow".to_string())?;
    let out_size = reader.output_buffer_size();
    let max_bytes = MAX_DECODED_PNG_PIXELS.saturating_mul(4);
    if out_size == 0 || out_size != expected_bytes || out_size > max_bytes {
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
/// Only decodes when PNG dimensions match `(expected_width, expected_height)` and no `eXIf`
/// orientation chunk is present so rotated/downscaled PNGs fall back cleanly to native decode.
pub fn decode_input_png_to_rgba(
    png_bytes: &[u8],
    expected_width: u32,
    expected_height: u32,
) -> Result<Vec<u8>, String> {
    if has_exif_chunk(png_bytes) {
        return Err(
            "PNG contains eXIf orientation chunk; falling back to native image decoder".to_string(),
        );
    }

    let mut decoder = new_hardened_png_decoder(png_bytes)?;
    decoder.set_transformations(Transformations::EXPAND | Transformations::STRIP_16);
    let mut reader = decoder
        .read_info()
        .map_err(|err| format!("PNG input header decode failed: {err}"))?;

    let (out_color, out_depth) = reader.output_color_type();
    if out_depth != BitDepth::Eight {
        return Err("Unsupported PNG bit depth after STRIP_16".to_string());
    }
    let src_channels = match out_color {
        ColorType::Rgba => 4usize,
        ColorType::Rgb => 3usize,
        ColorType::GrayscaleAlpha => 2usize,
        ColorType::Grayscale => 1usize,
        ColorType::Indexed => return Err("Unexpected Indexed PNG after EXPAND".to_string()),
    };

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
    let rgba_bytes = pixel_count
        .checked_mul(4)
        .ok_or_else(|| "PNG RGBA output size overflow".to_string())?;
    let expected_raw_bytes = pixel_count
        .checked_mul(src_channels)
        .ok_or_else(|| "PNG raw frame size overflow".to_string())?;
    let out_size = reader.output_buffer_size();
    if out_size == 0 || out_size != expected_raw_bytes || out_size > rgba_bytes {
        return Err("PNG input buffer size exceeds safety limit".to_string());
    }

    // Single 4*N RGBA allocation: decode raw channels into the prefix, then expand backward in-place
    // (eliminates simultaneous 3*N + 4*N peak RAM on RGB8 / Gray8 / GrayAlpha8 PNGs).
    let mut buf = vec![0u8; rgba_bytes];
    let info = reader
        .next_frame(&mut buf[..expected_raw_bytes])
        .map_err(|err| format!("PNG input frame decode failed: {err}"))?;
    if info.bit_depth != BitDepth::Eight || info.color_type != out_color {
        return Err("Unexpected PNG frame color format".to_string());
    }
    if info.buffer_size() != expected_raw_bytes {
        return Err("Unexpected PNG frame size".to_string());
    }

    match info.color_type {
        ColorType::Rgba => Ok(buf),
        ColorType::Rgb => {
            for i in (0..pixel_count).rev() {
                let si = i * 3;
                let di = i * 4;
                let r = buf[si];
                let g = buf[si + 1];
                let b = buf[si + 2];
                buf[di] = r;
                buf[di + 1] = g;
                buf[di + 2] = b;
                buf[di + 3] = 255;
            }
            Ok(buf)
        }
        ColorType::GrayscaleAlpha => {
            for i in (0..pixel_count).rev() {
                let si = i * 2;
                let di = i * 4;
                let g = buf[si];
                let a = buf[si + 1];
                buf[di] = g;
                buf[di + 1] = g;
                buf[di + 2] = g;
                buf[di + 3] = a;
            }
            Ok(buf)
        }
        ColorType::Grayscale => {
            for i in (0..pixel_count).rev() {
                let g = buf[i];
                let di = i * 4;
                buf[di] = g;
                buf[di + 1] = g;
                buf[di + 2] = g;
                buf[di + 3] = 255;
            }
            Ok(buf)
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

        // Straight RGBA OPFS decoder rejects non-RGBA8 PNGs before allocating full frame
        assert!(decode_straight_rgba_png(&rgb_png).is_err());
    }

    #[test]
    fn decodes_multiformat_pngs_in_place_and_rejects_exif_chunk() {
        // 1) Grayscale 8-bit
        let mut gray_png = Vec::new();
        {
            let mut enc = Encoder::new(&mut gray_png, 2, 1);
            enc.set_color(ColorType::Grayscale);
            enc.set_depth(BitDepth::Eight);
            let mut writer = enc.write_header().expect("gray header");
            writer.write_image_data(&[42, 200]).expect("gray data");
        }
        assert_eq!(
            decode_input_png_to_rgba(&gray_png, 2, 1).expect("gray decode"),
            vec![42, 42, 42, 255, 200, 200, 200, 255]
        );

        // 2) GrayscaleAlpha 8-bit
        let mut ga_png = Vec::new();
        {
            let mut enc = Encoder::new(&mut ga_png, 2, 1);
            enc.set_color(ColorType::GrayscaleAlpha);
            enc.set_depth(BitDepth::Eight);
            let mut writer = enc.write_header().expect("ga header");
            writer
                .write_image_data(&[90, 12, 180, 240])
                .expect("ga data");
        }
        assert_eq!(
            decode_input_png_to_rgba(&ga_png, 2, 1).expect("ga decode"),
            vec![90, 90, 90, 12, 180, 180, 180, 240]
        );

        // 3) Palette (Indexed) with tRNS alpha
        let mut pal_png = Vec::new();
        {
            let mut enc = Encoder::new(&mut pal_png, 2, 1);
            enc.set_color(ColorType::Indexed);
            enc.set_depth(BitDepth::Eight);
            enc.set_palette(vec![255, 0, 0, 0, 255, 0]);
            enc.set_trns(vec![128, 255]);
            let mut writer = enc.write_header().expect("pal header");
            writer.write_image_data(&[0, 1]).expect("pal data");
        }
        assert_eq!(
            decode_input_png_to_rgba(&pal_png, 2, 1).expect("pal decode"),
            vec![255, 0, 0, 128, 0, 255, 0, 255]
        );

        // 4) 16-bit RGBA (STRIP_16 in input decoder, rejected pre-alloc in straight OPFS decoder)
        let mut rgba16_png = Vec::new();
        {
            let mut enc = Encoder::new(&mut rgba16_png, 1, 1);
            enc.set_color(ColorType::Rgba);
            enc.set_depth(BitDepth::Sixteen);
            let mut writer = enc.write_header().expect("rgba16 header");
            writer
                .write_image_data(&[0xC8, 0x00, 0x64, 0x00, 0x32, 0x00, 0x80, 0x00])
                .expect("rgba16 data");
        }
        assert_eq!(
            decode_input_png_to_rgba(&rgba16_png, 1, 1).expect("rgba16 decode"),
            vec![0xC8, 0x64, 0x32, 0x80]
        );
        assert!(decode_straight_rgba_png(&rgba16_png).is_err());

        // 5) PNG with eXIf chunk before IDAT must be rejected so optical.worker falls back to EXIF-aware decode
        let base_png =
            encode_straight_rgba_png(&[10, 20, 30, 255, 40, 50, 60, 255], 2, 1).expect("encode");
        let idat_pos = base_png
            .windows(4)
            .position(|w| w == b"IDAT")
            .expect("IDAT chunk")
            - 4;
        let mut exif_png = Vec::with_capacity(base_png.len() + 20);
        exif_png.extend_from_slice(&base_png[..idat_pos]);
        // Synthetic 8-byte eXIf chunk header + 4-byte payload + 4-byte CRC
        exif_png.extend_from_slice(&4u32.to_be_bytes());
        exif_png.extend_from_slice(b"eXIf");
        exif_png.extend_from_slice(b"MM\x00*");
        exif_png.extend_from_slice(&0u32.to_be_bytes());
        exif_png.extend_from_slice(&base_png[idat_pos..]);
        let exif_err = decode_input_png_to_rgba(&exif_png, 2, 1);
        assert!(exif_err.is_err(), "PNG containing eXIf chunk must return Err");

        // 6) Ultra-wide valid horizontal strip (600_000 x 1 = 0.6 MP <= 64 MP) must roundtrip cleanly
        //    without triggering the 8 MiB metadata Limits::bytes cap.
        let wide_w = 600_000u32;
        let mut wide_rgba = vec![0u8; wide_w as usize * 4];
        wide_rgba[0..4].copy_from_slice(&[12, 34, 56, 255]);
        let last = (wide_w as usize - 1) * 4;
        wide_rgba[last..last + 4].copy_from_slice(&[200, 150, 100, 128]);
        let wide_png = encode_straight_rgba_png(&wide_rgba, wide_w, 1).expect("encode wide strip");
        let (decoded_wide, dw, dh) =
            decode_straight_rgba_png(&wide_png).expect("decode wide straight PNG");
        assert_eq!((dw, dh), (wide_w, 1));
        assert_eq!(&decoded_wide[0..4], &[12, 34, 56, 255]);
        assert_eq!(&decoded_wide[last..last + 4], &[200, 150, 100, 128]);
        let decoded_in =
            decode_input_png_to_rgba(&wide_png, wide_w, 1).expect("decode wide input PNG");
        assert_eq!(&decoded_in[last..last + 4], &[200, 150, 100, 128]);
    }
}
