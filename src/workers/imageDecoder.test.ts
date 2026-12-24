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

  it('never misclassifies AVIF carrying mif1 as HEIC and blocks >64MP ISOBMFF ispe bombs before decode', async () => {
    const strBytes = (s: string) => Array.from(s, (c) => c.charCodeAt(0));
    const u32be = (n: number) => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
    const makeBox = (type: string, payload: number[]) => [
      ...u32be(8 + payload.length),
      ...strBytes(type),
      ...payload,
    ];

    const ftypAvif = makeBox('ftyp', [
      ...strBytes('avif'),
      0,
      0,
      0,
      0,
      ...strBytes('mif1'),
      ...strBytes('miaf'),
    ]);
    const avifHeader = new Uint8Array(ftypAvif);
    expect(isHeicMagicBytes(avifHeader)).toBe(false);
    expect(isHeicInput(avifHeader, 'photo.avif', 'image/avif')).toBe(false);

    // Construct AVIF with meta -> iprp -> ipco -> ispe (12000x12000 = 144 MP bomb) + irot (90 deg)
    const ispeBomb = makeBox('ispe', [0, 0, 0, 0, ...u32be(12000), ...u32be(12000)]);
    const ipcoBomb = makeBox('ipco', ispeBomb);
    const iprpBomb = makeBox('iprp', ipcoBomb);
    const metaBomb = makeBox('meta', [0, 0, 0, 0, ...iprpBomb]);
    const avifBomb = new Uint8Array([...ftypAvif, ...metaBomb]);
    await expect(
      inspectImageBeforeDecode(new File([avifBomb], 'bomb.avif', { type: 'image/avif' })),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof ImageDecodeError && err.code === 'DECODE_CORRUPT',
    );

    // Safe rotated AVIF (1000x600 with irot=1 -> 90 deg CCW -> oriented 600x1000)
    const ispeSafe = makeBox('ispe', [0, 0, 0, 0, ...u32be(1000), ...u32be(600)]);
    const irot90 = makeBox('irot', [1]);
    const metaSafe = makeBox('meta', [
      0,
      0,
      0,
      0,
      ...makeBox('iprp', makeBox('ipco', [...ispeSafe, ...irot90])),
    ]);
    const avifSafe = new Uint8Array([...ftypAvif, ...metaSafe]);
    const inspected = await inspectImageBeforeDecode(
      new File([avifSafe], 'rotated.avif', { type: 'image/avif' }),
    );
    expect(inspected.isHeic).toBe(false);
    expect(inspected.orientedDimensions).toEqual({ width: 600, height: 1000 });
  });

  it('handles JPEG SOF across 64-byte probe boundary and fails closed when JPEG lacks SOF', async () => {
    // Place 61 bytes of padding before FF C0 so 0xFF lands right on byte 63 (split across probe boundary)
    const prefix = new Uint8Array(63);
    prefix[0] = 0xff;
    prefix[1] = 0xd8; // SOI
    prefix[2] = 0xff;
    prefix[3] = 0xfe; // COM
    prefix[4] = 0x00;
    prefix[5] = 59; // length 59 -> segment ends at index 63
    const sof0 = new Uint8Array([
      0xff, 0xc0, 0x00, 0x11, 0x08, 0x02, 0x00, 0x03, 0x00, 0x03, 0x01, 0x11, 0x00, 0, 0, 0, 0, 0,
      0,
    ]);
    const boundaryJpeg = new Uint8Array(prefix.length + sof0.length);
    boundaryJpeg.set(prefix, 0);
    boundaryJpeg.set(sof0, prefix.length);

    const sof = await inspectJpegSofFromFile(
      new File([boundaryJpeg], 'boundary.jpg', { type: 'image/jpeg' }),
    );
    expect(sof).toMatchObject({ width: 768, height: 512, isCmyk: false });

    // Truncated / marker-flooded JPEG without SOF must fail closed with DECODE_CORRUPT
    const noSofJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xfe, 0x00, 0x04, 0x41, 0x42, 0xff, 0xd9]);
    await expect(
      inspectImageBeforeDecode(new File([noSofJpeg], 'broken.jpg', { type: 'image/jpeg' })),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof ImageDecodeError && err.code === 'DECODE_CORRUPT',
    );
  });

  it('reads PNG eXIf Orientation=6, WebP EXIF Orientation=6, and OS/2 BMP biSize=12 dimensions', async () => {
    // Minimal Little-Endian TIFF with Orientation tag (0x0112) = 6 (90 deg CW)
    const tiffOrient6 = new Uint8Array([
      0x49,
      0x49,
      0x2a,
      0x00, // II *
      0x08,
      0x00,
      0x00,
      0x00, // IFD0 offset = 8
      0x01,
      0x00, // 1 entry
      0x12,
      0x01, // tag 0x0112 (Orientation)
      0x03,
      0x00, // SHORT
      0x01,
      0x00,
      0x00,
      0x00, // count = 1
      0x06,
      0x00,
      0x00,
      0x00, // value = 6
      0x00,
      0x00,
      0x00,
      0x00, // next IFD = 0
    ]);

    // PNG 400x200 with eXIf Orientation=6 -> oriented 200x400
    const pngBytes = new Uint8Array(8 + (12 + 13) + (12 + tiffOrient6.length) + 12);
    const dv = new DataView(pngBytes.buffer);
    pngBytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    dv.setUint32(8, 13, false);
    pngBytes.set([0x49, 0x48, 0x44, 0x52], 12); // IHDR
    dv.setUint32(16, 400, false);
    dv.setUint32(20, 200, false);
    const exifOff = 8 + 25;
    dv.setUint32(exifOff, tiffOrient6.length, false);
    pngBytes.set([0x65, 0x58, 0x49, 0x66], exifOff + 4); // eXIf
    pngBytes.set(tiffOrient6, exifOff + 8);
    const iendOff = exifOff + 12 + tiffOrient6.length;
    pngBytes.set([0x49, 0x45, 0x4e, 0x44], iendOff + 4);

    const pngInfo = await inspectImageBeforeDecode(
      new File([pngBytes], 'orient6.png', { type: 'image/png' }),
    );
    expect(pngInfo.orientedDimensions).toEqual({ width: 200, height: 400 });

    // WebP VP8X 300x150 with EXIF chunk Orientation=6 -> oriented 150x300
    const webpBytes = new Uint8Array(12 + 18 + 8 + tiffOrient6.length);
    const wdv = new DataView(webpBytes.buffer);
    webpBytes.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
    wdv.setUint32(4, webpBytes.length - 8, true);
    webpBytes.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP
    webpBytes.set([0x56, 0x50, 0x38, 0x58], 12); // VP8X
    wdv.setUint32(16, 10, true);
    webpBytes[20] = 0x08; // EXIF flag
    const wM1 = 299;
    const hM1 = 149;
    webpBytes[24] = wM1 & 0xff;
    webpBytes[25] = (wM1 >> 8) & 0xff;
    webpBytes[26] = (wM1 >> 16) & 0xff;
    webpBytes[27] = hM1 & 0xff;
    webpBytes[28] = (hM1 >> 8) & 0xff;
    webpBytes[29] = (hM1 >> 16) & 0xff;
    webpBytes.set([0x45, 0x58, 0x49, 0x46], 30); // EXIF
    wdv.setUint32(34, tiffOrient6.length, true);
    webpBytes.set(tiffOrient6, 38);

    const webpInfo = await inspectImageBeforeDecode(
      new File([webpBytes], 'orient6.webp', { type: 'image/webp' }),
    );
    expect(webpInfo.orientedDimensions).toEqual({ width: 150, height: 300 });

    // OS/2 BMP BITMAPCOREHEADER (biSize = 12, u16 width=320, height=240)
    const os2Bmp = new Uint8Array(26);
    const bdv = new DataView(os2Bmp.buffer);
    os2Bmp[0] = 0x42;
    os2Bmp[1] = 0x4d; // BM
    bdv.setUint32(14, 12, true); // biSize = 12
    bdv.setUint16(18, 320, true);
    bdv.setUint16(20, 240, true);
    expect(parseHeaderDimensions(os2Bmp)).toEqual({ width: 320, height: 240 });
  });
});
