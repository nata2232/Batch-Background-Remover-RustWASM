import { describe, expect, it } from 'vitest';
import {
  assertSafeInputDimensions,
  clampImageDimensions,
  ImageDecodeError,
  inspectImageBeforeDecode,
  inspectJpegSofFromFile,
  isAnimatedImageHeader,
  isHeicInput,
  isHeicMagicBytes,
  isJpegCmyk,
  isSvgInput,
  MAX_INPUT_PIXELS,
  parseHeaderDimensions,
  pngHasExifChunk,
} from './imageDecoder';

describe('imageDecoder header guards', () => {
  it('detects SVG by normalized MIME, .svg/.svgz extension, DOCTYPE, or markup behind long comments', () => {
    const svgBytes = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    expect(isSvgInput(svgBytes, 'application/octet-stream', 'icon.bin')).toBe(true);
    expect(isSvgInput(new Uint8Array([0, 1, 2]), 'image/svg+xml', 'logo.svg')).toBe(true);
    expect(isSvgInput(new Uint8Array([0, 1, 2]), 'image/svg+xml; charset=utf-8', 'x.bin')).toBe(
      true,
    );
    expect(isSvgInput(new Uint8Array([0x1f, 0x8b, 0x08]), 'application/gzip', 'icon.svgz')).toBe(
      true,
    );

    const doctypeSvg = new TextEncoder().encode(
      '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd"><svg/>',
    );
    expect(isSvgInput(doctypeSvg, 'text/plain', 'disguised.png')).toBe(true);

    const longCommentSvg = new TextEncoder().encode(
      `<?xml version="1.0"?><!-- ${'x'.repeat(1200)} --><svg viewBox="0 0 10 10"></svg>`,
    );
    expect(isSvgInput(longCommentSvg, 'application/octet-stream', 'craft.jpg')).toBe(true);

    expect(isSvgInput(new Uint8Array([0xff, 0xd8, 0xff]), 'image/jpeg', 'photo.jpg')).toBe(false);
  });

  it('detects HEIC/HEIF ISO BMFF ftyp magic bytes and gates isHeicInput strictly', () => {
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
    expect(isHeicInput(heic, 'photo.bin')).toBe(true);
    expect(isHeicInput(new Uint8Array([0, 1, 2, 3]), 'photo.heif')).toBe(true);
    expect(
      isHeicInput(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0, 0, 0, 0, 0]), 'corrupt.png'),
    ).toBe(false);
  });

  it('distinguishes CMYK 4-component JPEG from standard RGB 3-component JPEG, even behind >64KB ICC profiles', async () => {
    const cmykJpeg = new Uint8Array([
      0xff,
      0xd8, // SOI
      0xff,
      0xc0, // SOF0
      0x00,
      0x11, // length = 17
      0x08, // 8-bit precision
      0x01,
      0x00, // height = 256
      0x02,
      0x00, // width = 512
      0x04, // 4 components (CMYK)
      0x01,
      0x11,
      0x00,
    ]);
    const rgbJpeg = new Uint8Array(cmykJpeg);
    rgbJpeg[11] = 0x03;

    expect(isJpegCmyk(cmykJpeg)).toBe(true);
    expect(isJpegCmyk(rgbJpeg)).toBe(false);

    // Build a JPEG with two 40 KB APP2 ICC segments (> 64 KB total) BEFORE SOF0
    const app2PayloadLen = 40_000;
    const app2Seg = new Uint8Array(2 + app2PayloadLen);
    app2Seg[0] = 0xff;
    app2Seg[1] = 0xe2; // APP2
    app2Seg[2] = (app2PayloadLen >> 8) & 0xff;
    app2Seg[3] = app2PayloadLen & 0xff;
    const bigCmyk = new Uint8Array(2 + app2Seg.length * 2 + (cmykJpeg.length - 2));
    bigCmyk[0] = 0xff;
    bigCmyk[1] = 0xd8;
    bigCmyk.set(app2Seg, 2);
    bigCmyk.set(app2Seg, 2 + app2Seg.length);
    bigCmyk.set(cmykJpeg.subarray(2), 2 + app2Seg.length * 2);

    const file = new File([bigCmyk], 'photoshop-cmyk.jpg', { type: 'image/jpeg' });
    const sof = await inspectJpegSofFromFile(file);
    expect(sof?.isCmyk).toBe(true);
    expect(sof?.width).toBe(512);
    expect(sof?.height).toBe(256);

    await expect(inspectImageBeforeDecode(file)).rejects.toSatisfy(
      (err: unknown) => err instanceof ImageDecodeError && err.code === 'DECODE_CMYK',
    );
  });

  it('parses PNG/WebP/GIF/JPEG header dimensions and blocks >64MP decompression bombs before decode', async () => {
    // PNG claiming 30000 x 30000 (900 MP bomb)
    const bombPng = new Uint8Array(32);
    bombPng.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    bombPng.set([0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52], 8); // IHDR
    new DataView(bombPng.buffer).setUint32(16, 30_000, false);
    new DataView(bombPng.buffer).setUint32(20, 30_000, false);
    expect(parseHeaderDimensions(bombPng)).toEqual({ width: 30_000, height: 30_000 });
    expect(() => assertSafeInputDimensions({ width: 30_000, height: 30_000 }, 'bomb.png')).toThrow(
      ImageDecodeError,
    );
    await expect(
      inspectImageBeforeDecode(new File([bombPng], 'bomb.png', { type: 'image/png' })),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof ImageDecodeError && err.code === 'DECODE_CORRUPT',
    );

    // Safe 8000 x 8000 = 64 MP exact ceiling
    expect(() => assertSafeInputDimensions({ width: 8000, height: 8000 }, 'max.png')).not.toThrow();
    expect(8000 * 8000).toBe(MAX_INPUT_PIXELS);

    // WebP VP8X 1920 x 1080
    const vp8x = new Uint8Array(30);
    vp8x.set([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x58]);
    const wMinus1 = 1919;
    const hMinus1 = 1079;
    vp8x[24] = wMinus1 & 0xff;
    vp8x[25] = (wMinus1 >> 8) & 0xff;
    vp8x[26] = (wMinus1 >> 16) & 0xff;
    vp8x[27] = hMinus1 & 0xff;
    vp8x[28] = (hMinus1 >> 8) & 0xff;
    vp8x[29] = (hMinus1 >> 16) & 0xff;
    expect(parseHeaderDimensions(vp8x)).toEqual({ width: 1920, height: 1080 });

    // GIF LSD 640 x 480
    const gif = new Uint8Array([
      0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x80, 0x02, 0xe0, 0x01, 0, 0, 0,
    ]);
    expect(parseHeaderDimensions(gif)).toEqual({ width: 640, height: 480 });
  });

  it('detects PNG eXIf chunks so EXIF-rotated PNGs bypass pure-Rust fast path', () => {
    const pngWithExif = new Uint8Array([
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
      0x04,
      0x65,
      0x58,
      0x49,
      0x66, // eXIf (len 4)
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
      0x45,
      0x4e,
      0x44,
      0,
      0,
      0,
      0, // IEND
    ]);
    const plainPng = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e,
      0x44, 0, 0, 0, 0,
    ]);
    expect(pngHasExifChunk(pngWithExif)).toBe(true);
    expect(pngHasExifChunk(plainPng)).toBe(false);
  });

  it('detects APNG, animated WebP, and multi-frame GIF without LZW false positives', () => {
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

    // Single-frame GIF whose LZW sub-block contains literal bytes `21 F9 04` twice -> MUST be false!
    const singleFrameGif = new Uint8Array([
      0x47,
      0x49,
      0x46,
      0x38,
      0x39,
      0x61, // GIF89a
      0x02,
      0x00,
      0x02,
      0x00,
      0x00,
      0x00,
      0x00, // LSD (no GCT)
      0x2c,
      0,
      0,
      0,
      0,
      2,
      0,
      2,
      0,
      0, // Image Descriptor #1 (no LCT)
      0x02, // LZW min code size
      0x06,
      0x21,
      0xf9,
      0x04,
      0x21,
      0xf9,
      0x04, // sub-block containing fake GCE bytes
      0x00, // end of LZW sub-blocks
      0x3b, // Trailer
    ]);
    expect(isAnimatedImageHeader(singleFrameGif)).toBe(false);

    // Genuine 2-frame GIF -> true!
    const twoFrameGif = new Uint8Array([
      0x47,
      0x49,
      0x46,
      0x38,
      0x39,
      0x61,
      0x02,
      0x00,
      0x02,
      0x00,
      0x00,
      0x00,
      0x00,
      0x2c,
      0,
      0,
      0,
      0,
      2,
      0,
      2,
      0,
      0,
      0x02,
      0x01,
      0x00,
      0x00, // Frame 1
      0x2c,
      0,
      0,
      0,
      0,
      2,
      0,
      2,
      0,
      0,
      0x02,
      0x01,
      0x00,
      0x00, // Frame 2
      0x3b,
    ]);
    expect(isAnimatedImageHeader(twoFrameGif)).toBe(true);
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
