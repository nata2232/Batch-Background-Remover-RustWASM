import { describe, expect, it } from 'vitest';
import {
  clampImageDimensions,
  isAnimatedImageHeader,
  isHeicMagicBytes,
  isJpegCmyk,
  isSvgInput,
} from './imageDecoder';

describe('imageDecoder header guards', () => {
  it('detects SVG by mime, extension, or markup', () => {
    const svgBytes = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    expect(isSvgInput(svgBytes, 'application/octet-stream', 'icon.bin')).toBe(true);
    expect(isSvgInput(new Uint8Array([0, 1, 2]), 'image/svg+xml', 'logo.svg')).toBe(true);
    expect(isSvgInput(new Uint8Array([0xff, 0xd8, 0xff]), 'image/jpeg', 'photo.jpg')).toBe(false);
  });

  it('detects HEIC/HEIF ISO BMFF ftyp magic bytes', () => {
    const heic = new Uint8Array([
      0x00,
      0x00,
      0x00,
      0x18,
      0x66,
      0x74,
      0x79,
      0x70, // size=24, "ftyp"
      0x68,
      0x65,
      0x69,
      0x63, // "heic"
      0x00,
      0x00,
      0x00,
      0x00,
      0x6d,
      0x69,
      0x66,
      0x31,
      0x68,
      0x65,
      0x69,
      0x63,
    ]);
    expect(isHeicMagicBytes(heic)).toBe(true);
    expect(isHeicMagicBytes(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0, 0, 0, 0, 0]))).toBe(
      false,
    );
  });

  it('distinguishes CMYK 4-component JPEG from standard RGB 3-component JPEG', () => {
    // Minimal SOI + SOF0 segment with numComponents = 4 (CMYK)
    const cmykJpeg = new Uint8Array([
      0xff,
      0xd8, // SOI
      0xff,
      0xc0, // SOF0
      0x00,
      0x11, // length = 17
      0x08, // 8-bit precision
      0x01,
      0x00, // height
      0x01,
      0x00, // width
      0x04, // 4 components (CMYK)
      0x01,
      0x11,
      0x00,
    ]);
    const rgbJpeg = new Uint8Array(cmykJpeg);
    rgbJpeg[11] = 0x03; // 3 components (YCbCr/RGB)

    expect(isJpegCmyk(cmykJpeg)).toBe(true);
    expect(isJpegCmyk(rgbJpeg)).toBe(false);
  });

  it('detects APNG and animated WebP headers', () => {
    // PNG signature + 8-byte acTL chunk before IDAT
    const apng = new Uint8Array([
      0x89,
      0x50,
      0x4e,
      0x47,
      0x0d,
      0x0a,
      0x1a,
      0x0a,
      0x00,
      0x00,
      0x00,
      0x08,
      0x61,
      0x63,
      0x54,
      0x4c, // acTL
      0,
      0,
      0,
      2,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0x00,
      0x00,
      0x00,
      0x00,
      0x49,
      0x44,
      0x41,
      0x54, // IDAT
    ]);
    expect(isAnimatedImageHeader(apng)).toBe(true);

    // WebP VP8X with animation bit (0x02) set at byte 20
    const animWebp = new Uint8Array([
      0x52, 0x49, 0x46, 0x46, 0x20, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38,
      0x58, 0x0a, 0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00,
    ]);
    expect(isAnimatedImageHeader(animWebp)).toBe(true);
  });

  it('clamps ultra-high-res dimensions safely without distorting aspect ratio', () => {
    const res = clampImageDimensions(8688, 5792, 6000);
    expect(res.downscaled).toBe(true);
    expect(res.width).toBe(6000);
    expect(res.height).toBe(4000);

    const ok = clampImageDimensions(4000, 3000, 6000);
    expect(ok.downscaled).toBe(false);
    expect(ok.width).toBe(4000);
  });
});
