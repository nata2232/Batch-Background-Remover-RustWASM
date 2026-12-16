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
