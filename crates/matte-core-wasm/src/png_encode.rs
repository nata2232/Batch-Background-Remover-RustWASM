use std::io::{self, Cursor, Write};

use crc32fast::Hasher as Crc32Hasher;
use fdeflate::{Compressor as FdeflateCompressor, StoredOnlyCompressor};
use png::{BitDepth, ColorType, Decoder, Limits, Transformations};

/// Standard 8-byte PNG file signature.
const PNG_SIGNATURE: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];

/// Precomputed static 12-byte PNG `IEND` chunk (length = 0, type = "IEND", CRC32 = 0xAE426082).
const PNG_IEND_CHUNK: [u8; 12] = [0, 0, 0, 0, b'I', b'E', b'N', b'D', 0xAE, 0x42, 0x60, 0x82];

/// Maximum payload length of a single PNG `IDAT` chunk per PNG specification (`2^31 - 1`).
const MAX_IDAT_CHUNK_LEN: usize = i32::MAX as usize;

/// Target L2-cache-friendly filtered scanline batch fed into `fdeflate::Compressor::write_data`
/// so `simd-adler32` processes full 5536-byte SIMD blocks and zero-RLE spans across scanlines.
const FILTER_BATCH_TARGET_BYTES: usize = 64 * 1024;

/// Hard pixel-count ceiling when decoding untrusted/OPFS PNG bytes inside WASM32
/// (`8000x8000 = 64 MP`, `256 MB` RGBA) to prevent OOM traps from corrupted headers.
pub const MAX_DECODED_PNG_PIXELS: usize = 64_000_000;

/// Tight internal decoder allocation cap (`8 MiB`) to prevent crafted metadata (`zTXt`/`iCCP`)
/// or degenerate scanline bombs from permanently bloating WASM linear memory.
const MAX_PNG_METADATA_BYTES: usize = 8 * 1024 * 1024;

/// Scans PNG chunk headers without allocating to detect an `eXIf` chunk before `IEND`.
/// Since `png` does not apply EXIF orientation transforms, PNGs carrying `eXIf` are
/// rejected cleanly so `optical.worker.ts` falls back to `createImageBitmap({ imageOrientation: 'from-image' })`.
fn has_exif_chunk(png_bytes: &[u8]) -> bool {
    if png_bytes.len() < PNG_SIGNATURE.len() || png_bytes[..8] != PNG_SIGNATURE {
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
    if png_bytes.len() < 24 || png_bytes[..8] != PNG_SIGNATURE {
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

fn new_hardened_png_decoder(png_bytes: &[u8]) -> Result<Decoder<Cursor<&[u8]>>, String> {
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
    let mut decoder = Decoder::new_with_limits(Cursor::new(png_bytes), limits);
    decoder.set_ignore_text_chunk(true);
    decoder.set_ignore_iccp_chunk(true);
    Ok(decoder)
}

/// Appends a single PNG chunk (`length || type || payload || crc32`) directly into `out`.
fn write_png_chunk(out: &mut Vec<u8>, chunk_type: [u8; 4], payload: &[u8]) {
    out.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    out.extend_from_slice(&chunk_type);
    out.extend_from_slice(payload);
    let mut crc = Crc32Hasher::new();
    crc.update(&chunk_type);
    crc.update(payload);
    out.extend_from_slice(&crc.finalize().to_be_bytes());
}

/// Writes a single PNG `IDAT` chunk header placeholder (`len=0 || "IDAT"`) into `out` and
/// returns the byte offset of its 4-byte big-endian length field.
#[inline]
fn begin_idat_chunk(out: &mut Vec<u8>) -> usize {
    let chunk_len_pos = out.len();
    out.extend_from_slice(&[0, 0, 0, 0, b'I', b'D', b'A', b'T']);
    chunk_len_pos
}

/// Finalizes an in-place `IDAT` chunk started by [`begin_idat_chunk`], splitting into multiple
/// compliant `<= 2 GiB` chunks if payload ever exceeds [`MAX_IDAT_CHUNK_LEN`].
fn finish_idat_in_place(out: &mut Vec<u8>, chunk_len_pos: usize) -> usize {
    let payload_start = chunk_len_pos + 8;
    let payload_len = out.len() - payload_start;
    if payload_len <= MAX_IDAT_CHUNK_LEN {
        out[chunk_len_pos..chunk_len_pos + 4].copy_from_slice(&(payload_len as u32).to_be_bytes());
        let mut crc = Crc32Hasher::new();
        crc.update(&out[chunk_len_pos + 4..]);
        out.extend_from_slice(&crc.finalize().to_be_bytes());
        return payload_len;
    }

    // Extreme (> 2 GiB compressed) safety path: split payload into valid MAX_IDAT_CHUNK_LEN chunks.
    let payload = out.split_off(payload_start);
    out.truncate(chunk_len_pos);
    for chunk in payload.chunks(MAX_IDAT_CHUNK_LEN) {
        write_png_chunk(out, *b"IDAT", chunk);
    }
    payload_len
}

/// Fast 32-byte-unrolled all-zero check (auto-vectorized on WASM `simd128` via `v128.or`).
/// Early-exits on the first non-zero 32-byte block for foreground rows while skipping `Sub`
/// filtering completely on transparent background margin rows.
#[inline]
fn is_all_zero_row(row: &[u8]) -> bool {
    let (chunks, rem) = row.as_chunks::<32>();
    for chunk in chunks {
        let a = u64::from_ne_bytes([
            chunk[0], chunk[1], chunk[2], chunk[3], chunk[4], chunk[5], chunk[6], chunk[7],
        ]);
        let b = u64::from_ne_bytes([
            chunk[8], chunk[9], chunk[10], chunk[11], chunk[12], chunk[13], chunk[14], chunk[15],
        ]);
        let c = u64::from_ne_bytes([
            chunk[16], chunk[17], chunk[18], chunk[19], chunk[20], chunk[21], chunk[22], chunk[23],
        ]);
        let d = u64::from_ne_bytes([
            chunk[24], chunk[25], chunk[26], chunk[27], chunk[28], chunk[29], chunk[30], chunk[31],
        ]);
        if (a | b | c | d) != 0 {
            return false;
        }
    }
    rem.iter().all(|&b| b == 0)
}

/// Compile-time constant `bpp = 4` PNG `Sub` filter (`dst[i] = row[i].wrapping_sub(row[i - 4])`),
/// unrolled in 32-byte chunks so LLVM emits WASM `i8x16.sub` with zero bounds checks.
#[inline]
fn filter_sub_rgba4(row: &[u8], dst: &mut [u8]) {
    debug_assert_eq!(row.len(), dst.len());
    debug_assert!(row.len() >= 4);
    dst[..4].copy_from_slice(&row[..4]);
    let (out_chunks, out_rem) = dst[4..].as_chunks_mut::<32>();
    let (cur_chunks, cur_rem) = row[4..].as_chunks::<32>();
    let (prev_chunks, prev_rem) = row[..row.len() - 4].as_chunks::<32>();
    for ((out, cur), prev) in out_chunks.iter_mut().zip(cur_chunks).zip(prev_chunks) {
        for i in 0..32 {
            out[i] = cur[i].wrapping_sub(prev[i]);
        }
    }
    for ((out, &cur), &prev) in out_rem.iter_mut().zip(cur_rem).zip(prev_rem) {
        *out = cur.wrapping_sub(prev);
    }
}

/// Flushes `pending_zeros` zero bytes through `stage` into `compressor`, coalescing consecutive
/// transparent rows into contiguous zero-RLE runs without allocating extra buffers.
#[inline]
fn flush_pending_zeros<W: Write>(
    pending_zeros: &mut usize,
    stage: &mut [u8],
    stage_len: &mut usize,
    compressor: &mut FdeflateCompressor<W>,
) -> io::Result<()> {
    let mut rem = *pending_zeros;
    if rem == 0 {
        return Ok(());
    }
    *pending_zeros = 0;

    let stage_cap = stage.len();
    let room = stage_cap - *stage_len;
    if rem <= room {
        stage[*stage_len..*stage_len + rem].fill(0);
        *stage_len += rem;
        return Ok(());
    }

    if *stage_len > 0 {
        stage[*stage_len..stage_cap].fill(0);
        compressor.write_data(stage)?;
        rem -= room;
        *stage_len = 0;
    }

    // Reuse `stage` as a single zeroed L2-hot block for arbitrarily long transparent spans
    if rem >= stage_cap {
        stage.fill(0);
        while rem >= stage_cap {
            compressor.write_data(stage)?;
            rem -= stage_cap;
        }
        *stage_len = rem;
    } else if rem > 0 {
        stage[..rem].fill(0);
        *stage_len = rem;
    }

    Ok(())
}

/// Rare incompressible-data fallback: rewrites the `IDAT` section in-place inside `out` using
/// `fdeflate::StoredOnlyCompressor` (`NoFilter`), avoiding any second full-frame allocation.
#[cold]
fn rewrite_idat_stored_only(
    out: &mut Vec<u8>,
    idat_start_pos: usize,
    rgba: &[u8],
    row_bytes: usize,
    stored_size: usize,
) -> Result<(), String> {
    if stored_size > MAX_IDAT_CHUNK_LEN {
        return Err("Stored PNG IDAT chunk exceeds 2 GiB limit".to_string());
    }
    out.truncate(idat_start_pos);
    out.reserve(stored_size.saturating_add(24));
    out.extend_from_slice(&[0, 0, 0, 0, b'I', b'D', b'A', b'T']);
    let payload_start = out.len();

    {
        let mut cursor = Cursor::new(&mut *out);
        cursor.set_position(payload_start as u64);
        let mut stored = StoredOnlyCompressor::new(cursor)
            .map_err(|err| format!("PNG stored fallback init failed: {err}"))?;
        for row in rgba.chunks_exact(row_bytes) {
            stored
                .write_data(&[0u8])
                .map_err(|err| format!("PNG stored fallback filter write failed: {err}"))?;
            stored
                .write_data(row)
                .map_err(|err| format!("PNG stored fallback pixel write failed: {err}"))?;
        }
        stored
            .finish()
            .map_err(|err| format!("PNG stored fallback finish failed: {err}"))?;
    }

    let payload_len = out.len() - payload_start;
    out[idat_start_pos..idat_start_pos + 4].copy_from_slice(&(payload_len as u32).to_be_bytes());
    let mut crc = Crc32Hasher::new();
    crc.update(&out[idat_start_pos + 4..]);
    out.extend_from_slice(&crc.finalize().to_be_bytes());
    Ok(())
}

/// Encodes straight-alpha RGBA8 pixels directly to PNG without any premultiplication loss.
///
/// Uses a single-pass streaming `fdeflate` pipeline (`zero unsafe`, `O(1)` 64 KiB filter stage +
/// 16 KiB L1-hot `IDAT` buffer + incremental `CRC32`) with an all-zero transparent-row fast path,
/// eliminating the intermediate `zlib_encoded` double-buffer and per-row flush overhead.
pub fn encode_straight_rgba_png(
    rgba: &[u8],
    width: u32,
    height: u32,
) -> Result<Vec<u8>, String> {
    if width == 0 || height == 0 || width > i32::MAX as u32 || height > i32::MAX as u32 {
        return Err("Invalid RGBA buffer length or image dimensions".to_string());
    }
    let w = width as usize;
    let h = height as usize;
    let row_bytes = w
        .checked_mul(4)
        .ok_or_else(|| "Image dimensions overflow".to_string())?;
    let expected_len = row_bytes
        .checked_mul(h)
        .ok_or_else(|| "Image dimensions overflow".to_string())?;

    if rgba.len() != expected_len {
        return Err("Invalid RGBA buffer length or image dimensions".to_string());
    }

    let filtered_row_len = row_bytes
        .checked_add(1)
        .ok_or_else(|| "PNG filtered row overflow".to_string())?;
    let raw_filtered_total = filtered_row_len.checked_mul(h);

    let mut out = Vec::with_capacity((expected_len / 4).saturating_add(128));
    out.extend_from_slice(&PNG_SIGNATURE);

    let mut ihdr = [0u8; 13];
    ihdr[0..4].copy_from_slice(&width.to_be_bytes());
    ihdr[4..8].copy_from_slice(&height.to_be_bytes());
    ihdr[8] = 8; // BitDepth::Eight
    ihdr[9] = 6; // ColorType::Rgba
    ihdr[10] = 0; // Deflate compression
    ihdr[11] = 0; // Adaptive filter method 0
    ihdr[12] = 0; // Non-interlaced
    write_png_chunk(&mut out, *b"IHDR", &ihdr);

    let idat_start_pos = begin_idat_chunk(&mut out);
    let stage_cap = filtered_row_len.max(FILTER_BATCH_TARGET_BYTES);
    // Fixed-length scratch buffer (avoids repeated `Vec::resize(..., 0)` zero-fills before Sub)
    let mut stage = vec![0u8; stage_cap];
    let mut stage_len = 0usize;

    // Transfer ownership of `out` directly into `FdeflateCompressor<Vec<u8>>`:
    // zero intermediate `zlib_encoded` double-buffer, zero `Cursor` overhead, zero `&mut Vec`
    // pointer indirection on every 8-byte bitstream write!
    let mut compressor = FdeflateCompressor::new(out)
        .map_err(|err| format!("PNG fdeflate init failed: {err}"))?;
    let mut pending_zeros = 0usize;

    for row in rgba.chunks_exact(row_bytes) {
        if is_all_zero_row(row) {
            // Transparent margin row: `NoFilter` (0x00) + `row_bytes` zeros -> continuous zero-RLE
            pending_zeros = pending_zeros.saturating_add(filtered_row_len);
            continue;
        }

        if pending_zeros > 0 {
            flush_pending_zeros(&mut pending_zeros, &mut stage, &mut stage_len, &mut compressor)
                .map_err(|err| format!("PNG pixel write failed: {err}"))?;
        }

        if stage_len + filtered_row_len > stage_cap && stage_len > 0 {
            compressor
                .write_data(&stage[..stage_len])
                .map_err(|err| format!("PNG pixel write failed: {err}"))?;
            stage_len = 0;
        }

        let base = stage_len;
        stage[base] = 1; // FilterType::Sub
        filter_sub_rgba4(row, &mut stage[base + 1..base + filtered_row_len]);
        stage_len = base + filtered_row_len;
    }

    if pending_zeros > 0 {
        flush_pending_zeros(&mut pending_zeros, &mut stage, &mut stage_len, &mut compressor)
            .map_err(|err| format!("PNG pixel write failed: {err}"))?;
    }
    if stage_len > 0 {
        compressor
            .write_data(&stage[..stage_len])
            .map_err(|err| format!("PNG pixel write failed: {err}"))?;
    }
    drop(stage);

    let mut out = compressor
        .finish()
        .map_err(|err| format!("PNG fdeflate finish failed: {err}"))?;
    let zlib_len = finish_idat_in_place(&mut out, idat_start_pos);

    if let Some(raw_total) = raw_filtered_total {
        let stored_size = StoredOnlyCompressor::<()>::compressed_size(raw_total);
        if zlib_len > stored_size && stored_size <= MAX_IDAT_CHUNK_LEN {
            rewrite_idat_stored_only(&mut out, idat_start_pos, rgba, row_bytes, stored_size)?;
        }
    }

    out.extend_from_slice(&PNG_IEND_CHUNK);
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
    let out_size = reader
        .output_buffer_size()
        .ok_or_else(|| "PNG output buffer size exceeds safety limit".to_string())?;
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
    let out_size = reader
        .output_buffer_size()
        .ok_or_else(|| "PNG input buffer size exceeds safety limit".to_string())?;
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
    use png::Encoder;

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

    #[test]
    fn streaming_fdeflate_handles_all_zero_mixed_odd_and_incompressible_stored_fallback() {
        // 1) 1x1 single pixel (width=1 edge case for Sub filter `row[4..]` empty)
        let px1 = [17u8, 42, 199, 13];
        let png1 = encode_straight_rgba_png(&px1, 1, 1).expect("1x1 encode");
        let (dec1, w1, h1) = decode_straight_rgba_png(&png1).expect("1x1 decode");
        assert_eq!((w1, h1), (1, 1));
        assert_eq!(dec1, px1);

        // 2) Fully transparent all-zero image larger than FILTER_BATCH_TARGET_BYTES (exercises
        //    multi-batch pending zero-row coalescing fast path)
        let (zw, zh) = (512u32, 160u32);
        let zeros = vec![0u8; (zw * zh * 4) as usize];
        let zpng = encode_straight_rgba_png(&zeros, zw, zh).expect("all-zero encode");
        assert!(
            zpng.len() < 4096,
            "all-zero 512x160 PNG should compress to tiny RLE stream, got {} bytes",
            zpng.len()
        );
        let (zdec, dzw, dzh) = decode_straight_rgba_png(&zpng).expect("all-zero decode");
        assert_eq!((dzw, dzh), (zw, zh));
        assert_eq!(zdec, zeros);

        // 3) Mixed transparent margins + odd-width non-zero bands + trailing zeros spanning multiple
        //    64 KiB stage flushes
        let (mw, mh) = (333u32, 180u32);
        let mut mixed = vec![0u8; (mw * mh * 4) as usize];
        for y in 40..130 {
            if (80..95).contains(&y) {
                continue; // Interior all-zero gap between foreground bands
            }
            for x in 17..311 {
                let i = ((y * mw + x) * 4) as usize;
                mixed[i] = ((x * 7 + y * 3) & 255) as u8;
                mixed[i + 1] = ((x * 5 + y * 11) & 255) as u8;
                mixed[i + 2] = ((x * 13 + y * 2) & 255) as u8;
                mixed[i + 3] = if x == 17 { 0 } else { ((x + y) & 255) as u8 };
            }
        }
        let mpng = encode_straight_rgba_png(&mixed, mw, mh).expect("mixed encode");
        let (mdec, dmw, dmh) = decode_straight_rgba_png(&mpng).expect("mixed decode");
        assert_eq!((dmw, dmh), (mw, mh));
        assert_eq!(mdec, mixed);

        // 4) Pure high-entropy PRNG noise (incompressible -> forces `rewrite_idat_stored_only`
        //    fallback path and verifies Cursor position + length backpatch + CRC32 + IEND)
        let (nw, nh) = (197u32, 149u32);
        let mut noise = vec![0u8; (nw * nh * 4) as usize];
        let mut state = 0x9E37_79B9_7F4A_7C15u64;
        for b in &mut noise {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            *b = (state >> 56) as u8;
        }
        let npng = encode_straight_rgba_png(&noise, nw, nh).expect("noise encode");
        let max_stored = StoredOnlyCompressor::<()>::compressed_size(((nw * 4 + 1) * nh) as usize)
            + PNG_SIGNATURE.len()
            + 25 // IHDR
            + 12 // IDAT framing
            + PNG_IEND_CHUNK.len();
        assert!(
            npng.len() <= max_stored,
            "incompressible PNG must fall back to stored-only cap: {} > {}",
            npng.len(),
            max_stored
        );
        let (ndec, dnw, dnh) = decode_straight_rgba_png(&npng).expect("noise decode");
        assert_eq!((dnw, dnh), (nw, nh));
        assert_eq!(ndec, noise);
    }
}
