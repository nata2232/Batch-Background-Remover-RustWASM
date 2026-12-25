import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const pkgDir = path.resolve(process.cwd(), 'crates/matte-core-wasm/pkg');
const jsPath = path.join(pkgDir, 'matte_core_wasm.js');
const wasmPath = path.join(pkgDir, 'matte_core_wasm_bg.wasm');

if (!fs.existsSync(jsPath) || !fs.existsSync(wasmPath)) {
  console.error(
    '[verify-wasm-golden] Missing compiled WASM package. Run `npm run build:wasm` first.',
  );
  process.exit(1);
}

const wasmMod = await import(pathToFileURL(jsPath).href);
const wasmBytes = fs.readFileSync(wasmPath);
const initOut = wasmMod.initSync({ module: wasmBytes });

function makePodGraphic(w, h) {
  const rgba = new Uint8Array(w * h * 4);
  rgba.fill(255);
  const mask = new Float32Array(w * h);
  for (let y = Math.floor(h * 0.2); y < Math.floor(h * 0.8); y++) {
    for (let x = Math.floor(w * 0.2); x < Math.floor(w * 0.8); x++) {
      const i = (y * w + x) * 4;
      const hole =
        x >= Math.floor(w * 0.4) &&
        x < Math.floor(w * 0.6) &&
        y >= Math.floor(h * 0.4) &&
        y < Math.floor(h * 0.6);
      if (hole) continue;
      const border =
        x < Math.floor(w * 0.25) ||
        x >= Math.floor(w * 0.75) ||
        y < Math.floor(h * 0.25) ||
        y >= Math.floor(h * 0.75);
      rgba[i] = border ? 0 : 255;
      rgba[i + 1] = border ? 0 : 200;
      rgba[i + 2] = border ? 0 : 20;
      rgba[i + 3] = 255;
      mask[y * w + x] = 1.0;
    }
  }
  return { rgba, mask };
}

function makeStudioShadowPhoto(w, h) {
  const rgba = new Uint8Array(w * h * 4);
  rgba.fill(255);
  const mask = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const dx = (x - w * 0.5) / (w * 0.2);
      const dy = (y - h * 0.45) / (h * 0.22);
      if (dx * dx + dy * dy <= 1.0) {
        rgba[i] = Math.min(
          255,
          Math.max(0, Math.round(140 + 45 * Math.cos(x / 8) + ((x * 7 + y * 13) % 15))),
        );
        rgba[i + 1] = Math.min(
          255,
          Math.max(0, Math.round(105 + 35 * Math.sin(y / 7) + ((x * 11 + y * 5) % 15))),
        );
        rgba[i + 2] = Math.min(255, Math.max(0, Math.round(95 + 30 * Math.cos((x + y) / 9))));
        mask[y * w + x] = 1.0;
      } else {
        const sdx = (x - w * 0.5) / (w * 0.28);
        const sdy = (y - h * 0.75) / (h * 0.08);
        const sd = Math.hypot(sdx, sdy);
        if (sd < 1.0) {
          const v = Math.round(255 - (1 - sd) ** 1.5 * 60);
          rgba[i] = v;
          rgba[i + 1] = v;
          rgba[i + 2] = v;
        }
      }
    }
  }
  return { rgba, mask };
}

// 1. Verify Auto routing in real compiled WASM32
const pod = makePodGraphic(256, 256);
const podOut = wasmMod.process_optical_matte(
  pod.rgba,
  256,
  256,
  pod.mask,
  256,
  256,
  128,
  2,
  1.35,
  false,
);
if (podOut.resolved_matting_mode() !== 1) {
  throw new Error(`Expected Auto->SolidGraphic (1) for POD, got ${podOut.resolved_matting_mode()}`);
}
podOut.free();

const studio = makeStudioShadowPhoto(256, 256);
const studioOut = wasmMod.process_optical_matte(
  studio.rgba,
  256,
  256,
  studio.mask,
  256,
  256,
  128,
  2,
  1.35,
  false,
);
if (studioOut.resolved_matting_mode() !== 0 || studioOut.auto_reason_code() !== 3) {
  throw new Error(
    `Expected Auto->PhotoAi (0, reason=3) for studio shadow, got mode=${studioOut.resolved_matting_mode()} reason=${studioOut.auto_reason_code()}`,
  );
}
studioOut.free();

// 2. Bounded WASM linear memory check across 10 consecutive 1536x1536 images (in-place pipeline)
const batchW = 1536;
const batchH = 1536;
const batchMask = new Float32Array(256 * 256);
for (let y = 50; y < 200; y++) {
  for (let x = 50; x < 200; x++) {
    batchMask[y * 256 + x] = 1.0;
  }
}
const batchRgba = new Uint8Array(batchW * batchH * 4);
batchRgba.fill(255);
for (let y = 300; y < 1200; y++) {
  for (let x = 300; x < 1200; x++) {
    const i = (y * batchW + x) * 4;
    batchRgba[i] = 20;
    batchRgba[i + 1] = 120;
    batchRgba[i + 2] = 220;
    batchRgba[i + 3] = 255;
  }
}

let heapAfterFirst = 0;
let heapAfterLast = 0;
const tStart = performance.now();
for (let i = 0; i < 10; i++) {
  const mode = i % 2 === 0 ? 2 : 0; // alternate SolidGraphic and PhotoAi
  const out = wasmMod.process_optical_matte(
    batchRgba,
    batchW,
    batchH,
    batchMask,
    256,
    256,
    300,
    mode,
    1.35,
    false,
  );
  const png = out.take_base_png();
  out.free();
  if (png.byteLength < 100) {
    throw new Error(`Unexpectedly small PNG output at iter ${i}: ${png.byteLength}`);
  }
  const heapNow = initOut.memory.buffer.byteLength;
  if (i === 1) heapAfterFirst = heapNow;
  heapAfterLast = heapNow;
}
const elapsedMs = performance.now() - tStart;
const heapGrowthMiB = (heapAfterLast - heapAfterFirst) / (1024 * 1024);
const finalHeapMiB = heapAfterLast / (1024 * 1024);

console.log(
  `[verify-wasm-golden] OK: Auto matrix PASS | 10x ${batchW}x${batchH} batch in ${elapsedMs.toFixed(0)}ms | WASM heap: ${(heapAfterFirst / (1024 * 1024)).toFixed(1)} MiB -> ${finalHeapMiB.toFixed(1)} MiB (delta ${heapGrowthMiB.toFixed(1)} MiB)`,
);

if (heapGrowthMiB > 32) {
  throw new Error(
    `WASM heap grew unexpectedly across identical batch items: +${heapGrowthMiB.toFixed(1)} MiB`,
  );
}
if (finalHeapMiB > 256) {
  throw new Error(
    `WASM heap exceeded 256 MiB ceiling for 1536x1536 batch: ${finalHeapMiB.toFixed(1)} MiB`,
  );
}

function assertNotWasmTrap(err, label) {
  if (err instanceof WebAssembly.RuntimeError) {
    throw new Error(`${label} caused a fatal WebAssembly.RuntimeError trap: ${err.message}`);
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (/unreachable|out of bounds/i.test(msg)) {
    throw new Error(`${label} trapped inside WASM: ${msg}`);
  }
}

// 3. Studio PhotoAi single-pass hair RGB fidelity (H3 — no 43% double-unmixing dark crush)
{
  const w = 128;
  const h = 128;
  const rgba = new Uint8Array(w * h * 4);
  const mask = new Float32Array(w * h);
  const fg = [120, 80, 50];
  const bg = [255, 255, 255];
  const aEdge = 0.3;
  const iEdge = [
    Math.round(fg[0] * aEdge + bg[0] * (1 - aEdge)),
    Math.round(fg[1] * aEdge + bg[1] * (1 - aEdge)),
    Math.round(fg[2] * aEdge + bg[2] * (1 - aEdge)),
  ];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 4;
      if (x >= 20 && x < 70 && y >= 20 && y < 108) {
        rgba[idx] = fg[0];
        rgba[idx + 1] = fg[1];
        rgba[idx + 2] = fg[2];
        rgba[idx + 3] = 255;
        mask[y * w + x] = 1.0;
      } else if (x >= 70 && x < 78 && y >= 24 && y < 104) {
        rgba[idx] = iEdge[0];
        rgba[idx + 1] = iEdge[1];
        rgba[idx + 2] = iEdge[2];
        rgba[idx + 3] = 255;
        mask[y * w + x] = aEdge;
      } else {
        rgba[idx] = bg[0];
        rgba[idx + 1] = bg[1];
        rgba[idx + 2] = bg[2];
        rgba[idx + 3] = 255;
      }
    }
  }
  const out = wasmMod.process_optical_matte(rgba, w, h, mask, w, h, 64, 0, 1.0, false);
  const basePng = out.take_base_png();
  out.free();
  const decoded = wasmMod.decode_png_rgba(basePng, w, h);
  const pi = (64 * w + 74) * 4;
  const [r, g, b, a] = [decoded[pi], decoded[pi + 1], decoded[pi + 2], decoded[pi + 3]];
  if (a < 40 || a > 120 || r < 95 || r > 145 || g < 55 || g > 105 || b < 30 || b > 75) {
    throw new Error(
      `Studio hair RGB double-unmixing regression: expected near [120,80,50,~77], got [${r},${g},${b},${a}]`,
    );
  }
  console.log(`[verify-wasm-golden] OK: Studio hair RGB fidelity PASS ([${r},${g},${b},${a}])`);
}

// 4. Adversarial WASM32 export overflow & pixel ceiling checks (H1 — 1x32768 PNG & 1x40000 JPG, no trap!)
{
  const makeStripPng = (h) => {
    const rgba = new Uint8Array(h * 4);
    const mask = new Float32Array(h);
    for (let y = 0; y < h; y++) {
      rgba[y * 4] = 200;
      rgba[y * 4 + 1] = 100;
      rgba[y * 4 + 2] = 50;
      rgba[y * 4 + 3] = 255;
      mask[y] = 1.0;
    }
    const out = wasmMod.process_optical_matte(rgba, 1, h, mask, 1, h, 32, 0, 1.0, false);
    const png = out.take_base_png();
    out.free();
    return png;
  };

  const png32k = makeStripPng(32768);
  let threw32k = false;
  try {
    wasmMod.export_from_base_png(
      png32k,
      0,
      0,
      1,
      32768,
      false,
      0,
      1,
      false,
      255,
      255,
      255,
      false,
      92,
    );
  } catch (err) {
    assertNotWasmTrap(err, '1x32768 1:1 PNG export');
    threw32k = true;
  }
  if (!threw32k) {
    throw new Error('Expected 1x32768 1:1 PNG export to reject with Err instead of succeeding');
  }

  const png40k = makeStripPng(40000);
  let threw40k = false;
  try {
    wasmMod.export_from_base_png(
      png40k,
      0,
      0,
      1,
      40000,
      false,
      0,
      1,
      true,
      255,
      255,
      255,
      true,
      90,
    );
  } catch (err) {
    assertNotWasmTrap(err, '1x40000 1:1 JPG export');
    threw40k = true;
  }
  if (!threw40k) {
    throw new Error('Expected 1x40000 1:1 JPG export to reject with Err instead of succeeding');
  }

  // Verify healthy WASM instance + valid 4:5 JPG export
  if (wasmMod.self_test_encoders() !== 3) {
    throw new Error('WASM encoder self-test failed after export overflow checks');
  }
  const smallPod = makePodGraphic(64, 64);
  const smallOut = wasmMod.process_optical_matte(
    smallPod.rgba,
    64,
    64,
    smallPod.mask,
    64,
    64,
    32,
    1,
    1.35,
    false,
  );
  const smallPng = smallOut.take_base_png();
  smallOut.free();
  const jpg45 = wasmMod.export_from_base_png(
    smallPng,
    12,
    12,
    40,
    40,
    true,
    10,
    2,
    true,
    255,
    255,
    255,
    true,
    90,
  );
  if (jpg45[0] !== 0xff || jpg45[1] !== 0xd8 || jpg45[2] !== 0xff) {
    throw new Error('Portrait 4:5 JPG export did not produce valid JPEG header');
  }
  console.log('[verify-wasm-golden] OK: 1x32768 PNG / 1x40000 JPG overflow guards & 4:5 JPG PASS');
}

// 5. Adversarial WASM32 4-byte LZ4 OOM bomb check (H2 — clean .base.png fallback, zero heap bloat)
{
  const w = 64;
  const h = 64;
  const orig = new Uint8Array(w * h * 4);
  const mask = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) {
    orig[i * 4] = 180;
    orig[i * 4 + 1] = 60;
    orig[i * 4 + 2] = 40;
    orig[i * 4 + 3] = 255;
    mask[i] = 1.0;
  }
  const out = wasmMod.process_optical_matte(orig, w, h, mask, w, h, 32, 0, 1.0, false);
  const basePng = out.take_base_png();
  out.free();

  const heapBefore = initOut.memory.buffer.byteLength;
  const bombs = [
    new Uint8Array([0x00, 0x00, 0x00, 0x20]), // 512 MiB
    new Uint8Array([0xff, 0xff, 0xff, 0x7f]), // 2.0 GiB
    new Uint8Array([0x00, 0x00, 0x00, 0xe0]), // 3.5 GiB
  ];
  for (const bomb of bombs) {
    let session;
    try {
      session = new wasmMod.BrushSession(orig, basePng, bomb);
      if (session.width() !== w || session.height() !== h) {
        throw new Error('BrushSession fallback dimensions mismatch after LZ4 bomb');
      }
      const work = session.copy_work_rgba();
      if (work[(32 * w + 32) * 4 + 3] !== 255) {
        throw new Error('BrushSession failed to restore alpha from .base.png after LZ4 bomb');
      }
    } catch (err) {
      assertNotWasmTrap(err, '4-byte LZ4 OOM bomb');
      throw err;
    } finally {
      session?.free();
    }
  }
  const heapDeltaMiB = (initOut.memory.buffer.byteLength - heapBefore) / (1024 * 1024);
  if (heapDeltaMiB > 4.0) {
    throw new Error(`4-byte LZ4 bomb bloated WASM heap by +${heapDeltaMiB.toFixed(1)} MiB`);
  }
  console.log(
    `[verify-wasm-golden] OK: 4-byte LZ4 OOM bombs safely rejected (heap delta +${heapDeltaMiB.toFixed(2)} MiB)`,
  );
}

// 6. Adversarial WASM32 NaN brush Keep safety & extreme-coordinate bounds (M6)
{
  const w = 64;
  const h = 64;
  const orig = new Uint8Array(w * h * 4);
  const mask = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) {
    orig[i * 4] = 210;
    orig[i * 4 + 1] = 90;
    orig[i * 4 + 2] = 45;
    orig[i * 4 + 3] = 255;
    mask[i] = 1.0;
  }
  const out = wasmMod.process_optical_matte(orig, w, h, mask, w, h, 32, 0, 1.0, false);
  const basePng = out.take_base_png();
  const maskLz4 = out.take_mask_lz4();
  out.free();

  const session = new wasmMod.BrushSession(orig, basePng, maskLz4);
  try {
    // Keep with hardness = NaN must NEVER erase opaque pixels
    const p1 = session.apply_stroke(new Float32Array([32, 32]), 10, 0, Number.NaN);
    p1?.free();
    let work = session.copy_work_rgba();
    if (work[(32 * w + 32) * 4 + 3] !== 255) {
      throw new Error(
        `Keep with hardness=NaN erased pixel to alpha=${work[(32 * w + 32) * 4 + 3]}`,
      );
    }

    // Keep with radius = NaN or NaN points must be safe no-ops
    const p2 = session.apply_stroke(new Float32Array([32, 32]), Number.NaN, 0, 0.8);
    if (p2 !== undefined) {
      p2.free();
      throw new Error('Expected radius=NaN stroke to return undefined');
    }
    const p3 = session.apply_stroke(
      new Float32Array([Number.NaN, 32, 32, Number.POSITIVE_INFINITY]),
      10,
      0,
      0.8,
    );
    if (p3 !== undefined) {
      p3.free();
      throw new Error('Expected non-finite points stroke to return undefined');
    }

    // Erase row y=8, then restore via extreme-coord Keep [-1e30, 8, 1e30, 8] (must not wrap/drop!)
    const pErase = session.apply_stroke(new Float32Array([32, 8]), 6, 1, 0.9);
    pErase?.free();
    work = session.copy_work_rgba();
    if (work[(8 * w + 32) * 4 + 3] !== 0) {
      throw new Error('Expected erase stroke to clear pixel (32,8)');
    }
    const pExtreme = session.apply_stroke(new Float32Array([-1e30, 8, 1e30, 8]), 6, 0, 0.9);
    if (!pExtreme) {
      throw new Error('Extreme-coord stroke [-1e30,8,1e30,8] was dropped (i32 overflow)');
    }
    pExtreme.free();
    work = session.copy_work_rgba();
    if (work[(8 * w + 32) * 4 + 3] !== 255) {
      throw new Error(
        `Extreme-coord Keep stroke failed to restore (32,8): alpha=${work[(8 * w + 32) * 4 + 3]}`,
      );
    }
  } finally {
    session.free();
  }
  console.log('[verify-wasm-golden] OK: NaN brush Keep safety & extreme-coord bounds PASS');
}

// 7. Adversarial WASM32 1x5,000,000 strip trimap (M5 — no 32-bit usize wrap at y=4,200,000!)
{
  const stripW = 1;
  const stripH = 5_000_000;
  const maskH = 1024;
  const rgba = new Uint8Array(stripW * stripH * 4);
  for (let y = 0; y < stripH; y++) {
    const i = y * 4;
    if (y < stripH / 2) {
      rgba[i] = 240;
      rgba[i + 1] = 240;
      rgba[i + 2] = 240;
      rgba[i + 3] = 255;
    } else {
      rgba[i] = 20;
      rgba[i + 1] = 180;
      rgba[i + 2] = 40;
      rgba[i + 3] = 255;
    }
  }
  const mask = new Float32Array(maskH);
  for (let my = 0; my < maskH / 2; my++) {
    mask[my] = 1.0;
  }
  const out = wasmMod.process_optical_matte(
    rgba,
    stripW,
    stripH,
    mask,
    1,
    maskH,
    64,
    0,
    1.0,
    false,
  );
  const basePng = out.take_base_png();
  out.free();
  const decoded = wasmMod.decode_png_rgba(basePng, stripW, stripH);
  const topA = decoded[1_000_000 * 4 + 3];
  const wrapA = decoded[4_200_000 * 4 + 3];
  if (topA !== 255 || wrapA !== 0) {
    throw new Error(
      `1x5,000,000 trimap 32-bit wrap failure: y=1M alpha=${topA} (expected 255), y=4.2M alpha=${wrapA} (expected 0)`,
    );
  }
  console.log('[verify-wasm-golden] OK: 1x5,000,000 strip trimap (zero 32-bit wrap) PASS');
}

// 8. Adversarial WASM32 wide strip PNG roundtrip, transparent PNG safety & tiled SmartEdge ROI heap cap
{
  // (a) Wide strip 600,000 x 1 PNG roundtrip (row_bytes > 2.4 MiB -> proves dynamic png::Limits)
  const sw = 600_000;
  const sh = 1;
  const stripRgba = new Uint8Array(sw * 4);
  const stripMask = new Float32Array(1024);
  stripMask.fill(1.0);
  for (let x = 0; x < sw; x++) {
    stripRgba[x * 4] = 80;
    stripRgba[x * 4 + 1] = 160;
    stripRgba[x * 4 + 2] = 240;
    stripRgba[x * 4 + 3] = 255;
  }
  const stripOut = wasmMod.process_optical_matte(
    stripRgba,
    sw,
    sh,
    stripMask,
    1024,
    1,
    64,
    0,
    1.0,
    false,
  );
  const stripPng = stripOut.take_base_png();
  stripOut.free();
  const stripDecoded = wasmMod.decode_png_rgba(stripPng, sw, sh);
  if (stripDecoded.byteLength !== sw * 4 || stripDecoded[3] !== 255) {
    throw new Error(`600000x1 wide-strip PNG roundtrip failed: len=${stripDecoded.byteLength}`);
  }

  // (b) Transparent input PNG safety: hidden RGB under alpha=0 MUST stay alpha=0!
  const tw = 64;
  const th = 64;
  const transRgba = new Uint8Array(tw * th * 4);
  const transMask = new Float32Array(tw * th);
  transMask.fill(1.0);
  for (let y = 0; y < th; y++) {
    for (let x = 0; x < tw; x++) {
      const i = (y * tw + x) * 4;
      if (x >= 16 && x < 48 && y >= 16 && y < 48) {
        transRgba[i] = 20;
        transRgba[i + 1] = 20;
        transRgba[i + 2] = 20;
        transRgba[i + 3] = 255;
      } else {
        // Hidden bright red RGB beneath alpha=0
        transRgba[i] = 255;
        transRgba[i + 1] = 0;
        transRgba[i + 2] = 0;
        transRgba[i + 3] = 0;
      }
    }
  }
  const transOut = wasmMod.process_optical_matte(
    transRgba,
    tw,
    th,
    transMask,
    tw,
    th,
    32,
    1,
    1.35,
    false,
  );
  const transPng = transOut.take_base_png();
  transOut.free();
  const transDecoded = wasmMod.decode_png_rgba(transPng, tw, th);
  if (transDecoded[(4 * tw + 4) * 4 + 3] !== 0 || transDecoded[(32 * tw + 32) * 4 + 3] !== 255) {
    throw new Error(
      `Transparent input PNG alpha safety failed: corner_a=${transDecoded[(4 * tw + 4) * 4 + 3]}, center_a=${transDecoded[(32 * tw + 32) * 4 + 3]}`,
    );
  }

  // (c) SmartEdge tiled large ROI + extreme diagonal coordinates (must stay bounded & non-trapping)
  const bw = 2048;
  const bh = 2048;
  const bOrig = new Uint8Array(bw * bh * 4);
  const bMask = new Float32Array(256 * 256);
  for (let y = 0; y < bh; y++) {
    for (let x = 0; x < bw; x++) {
      const i = (y * bw + x) * 4;
      const fg = x < bw / 2;
      bOrig[i] = fg ? 220 : 30;
      bOrig[i + 1] = fg ? 50 : 30;
      bOrig[i + 2] = fg ? 40 : 40;
      bOrig[i + 3] = 255;
    }
  }
  for (let my = 0; my < 256; my++) {
    for (let mx = 0; mx < 128; mx++) {
      bMask[my * 256 + mx] = 1.0;
    }
  }
  const bOut = wasmMod.process_optical_matte(bOrig, bw, bh, bMask, 256, 256, 128, 0, 1.0, false);
  const bPng = bOut.take_base_png();
  const bLz4 = bOut.take_mask_lz4();
  bOut.free();

  const bSession = new wasmMod.BrushSession(bOrig, bPng, bLz4);
  try {
    // Diagonal SmartEdge stroke spanning full 2048x2048 (> 2 MP -> exercises tiled SmartEdge path)
    const pTiled = bSession.apply_stroke(new Float32Array([0, 0, 2047, 2047]), 24, 2, 0.8);
    pTiled?.free();
    // Extreme diagonal stroke [-1e30,-1e30,1e30,1e30] must stay clipped and not paint corners far away
    const pDiag = bSession.apply_stroke(new Float32Array([-1e30, -1e30, 1e30, 1e30]), 8, 0, 0.9);
    pDiag?.free();
    const peakBrushMiB = initOut.memory.buffer.byteLength / (1024 * 1024);
    if (peakBrushMiB > 256) {
      throw new Error(
        `2K tiled SmartEdge Brush exceeded 256 MiB heap: ${peakBrushMiB.toFixed(1)} MiB`,
      );
    }
    console.log(
      `[verify-wasm-golden] OK: 600Kx1 PNG roundtrip, transparent PNG safety & tiled SmartEdge PASS (peak ${peakBrushMiB.toFixed(1)} MiB)`,
    );
  } finally {
    bSession.free();
  }
}

// 9. Worst-case 36 MP (6000x6000) intricate SolidGraphic WASM heap ceiling (H4 — BandCoreMap Dense)
{
  const w = 6000;
  const h = 6000;
  const rgba = new Uint8Array(w * h * 4);
  rgba.fill(255);
  // Dense pastel line grid every 16px across the entire 36 MP canvas (>50% narrow-band coverage!)
  for (let y = 32; y < h - 32; y++) {
    const row = y * w;
    const isHLine = y % 16 < 4;
    if (isHLine) {
      for (let x = 32; x < w - 32; x++) {
        const i = (row + x) * 4;
        rgba[i] = 210;
        rgba[i + 1] = 175;
        rgba[i + 2] = 140;
      }
    } else {
      for (let x = 32; x < w - 32; x += 16) {
        for (let dx = 0; dx < 4 && x + dx < w - 32; dx++) {
          const i = (row + x + dx) * 4;
          rgba[i] = 210;
          rgba[i + 1] = 175;
          rgba[i + 2] = 140;
        }
      }
    }
  }
  const coarseMask = new Float32Array(256 * 256);
  coarseMask.fill(1.0);

  const t0 = performance.now();
  const out = wasmMod.process_optical_matte(rgba, w, h, coarseMask, 256, 256, 300, 1, 1.35, true);
  const png = out.take_base_png();
  out.free();
  const ms = performance.now() - t0;
  const peakHeapMiB = initOut.memory.buffer.byteLength / (1024 * 1024);

  console.log(
    `[verify-wasm-golden] OK: 36 MP intricate SolidGraphic PASS in ${(ms / 1000).toFixed(2)}s | peak WASM heap: ${peakHeapMiB.toFixed(1)} MiB (PNG ${(png.byteLength / 1024).toFixed(0)} KiB)`,
  );
  if (peakHeapMiB > 512) {
    throw new Error(
      `36 MP intricate SolidGraphic exceeded 512 MiB heap ceiling: ${peakHeapMiB.toFixed(1)} MiB`,
    );
  }
}

// 10. Wave B M6 DTF Print-Ready Export (`export_from_base_png_with_print` in real WASM32)
{
  const w = 128;
  const h = 128;
  const rgba = new Uint8Array(w * h * 4);
  const mask = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const a = x < 32 ? 0.0 : x < 96 ? (x - 32) / 64.0 : 1.0;
      rgba[i] = Math.round(230 * a + 255 * (1 - a));
      rgba[i + 1] = Math.round(60 * a + 255 * (1 - a));
      rgba[i + 2] = Math.round(90 * a + 255 * (1 - a));
      rgba[i + 3] = 255;
      mask[y * w + x] = a;
    }
  }
  const out = wasmMod.process_optical_matte(rgba, w, h, mask, w, h, 64, 0, 1.0, false);
  const basePng = out.take_base_png();
  out.free();

  // DTF-Safe (mode=1) must sharply reduce semi-transparent haze pixels and clear input alpha < 38
  const baseDec = wasmMod.decode_png_rgba(basePng, w, h);
  const dtfSafePng = wasmMod.export_from_base_png_with_print(
    basePng,
    0,
    0,
    w,
    h,
    false,
    0,
    0,
    false,
    255,
    255,
    255,
    false,
    92,
    1,
    3,
  );
  const safeDec = wasmMod.decode_png_rgba(dtfSafePng, w, h);
  let baseSemi = 0;
  let safeSemi = 0;
  let unclearedLow = 0;
  for (let i = 0; i < w * h; i++) {
    const ba = baseDec[i * 4 + 3];
    const sa = safeDec[i * 4 + 3];
    if (ba > 0 && ba < 255) baseSemi++;
    if (sa > 0 && sa < 255) safeSemi++;
    if (ba < 38 && sa !== 0) unclearedLow++;
  }
  if (unclearedLow !== 0 || safeSemi >= Math.floor(baseSemi * 0.65)) {
    throw new Error(
      `DTF-Safe export failed: unclearedLow=${unclearedLow}, semi ${baseSemi} -> ${safeSemi}`,
    );
  }

  // DTF Blue-Noise Halftone (mode=2, dot=3) must have ZERO semi-transparent pixels (1..=254)
  const dtfHtPng = wasmMod.export_from_base_png_with_print(
    basePng,
    0,
    0,
    w,
    h,
    false,
    0,
    0,
    false,
    255,
    255,
    255,
    false,
    92,
    2,
    3,
  );
  const htDec = wasmMod.decode_png_rgba(dtfHtPng, w, h);
  let semiCount = 0;
  let opaqueCount = 0;
  for (let i = 0; i < w * h; i++) {
    const a = htDec[i * 4 + 3];
    if (a > 0 && a < 255) semiCount++;
    if (a === 255) opaqueCount++;
  }
  if (semiCount !== 0 || opaqueCount === 0) {
    throw new Error(
      `DTF Halftone export failed binary check: semiCount=${semiCount}, opaqueCount=${opaqueCount}`,
    );
  }
  console.log(
    `[verify-wasm-golden] OK: M6 DTF-Safe (0 haze) & DTF Halftone (0 semi-alpha, ${opaqueCount} opaque px) PASS`,
  );
}
