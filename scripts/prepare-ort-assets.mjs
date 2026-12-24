import fs from 'node:fs';
import path from 'node:path';

const MAX_CF_ASSET_BYTES = 25 * 1024 * 1024;
const ROOT_DIR = process.cwd();
const ORT_PKG_DIR = path.join(ROOT_DIR, 'node_modules', 'onnxruntime-web');
const ORT_PKG_JSON = path.join(ORT_PKG_DIR, 'package.json');
const ORT_DIST_DIR = path.join(ORT_PKG_DIR, 'dist');
const ORT_PUBLIC_ROOT = path.join(ROOT_DIR, 'public', 'ort');

// Only copy the exact runtime files needed by onnxruntime-web/webgpu (WebGPU + WASM SIMD fallback).
// Strips unused jsep/jspi/non-webgpu binaries from node_modules.
const REQUIRED_ORT_FILES = [
  'ort-wasm-simd-threaded.asyncify.mjs',
  'ort-wasm-simd-threaded.asyncify.wasm',
];

function readOrtVersion() {
  if (!fs.existsSync(ORT_PKG_JSON)) {
    console.error(`[prepare:ort] Missing ${ORT_PKG_JSON}. Run npm install first.`);
    process.exit(1);
  }

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(ORT_PKG_JSON, 'utf8'));
  } catch (err) {
    console.error(`[prepare:ort] Failed to parse ${ORT_PKG_JSON}:`, err);
    process.exit(1);
  }

  const version = typeof parsed?.version === 'string' ? parsed.version.trim() : '';
  if (!/^[0-9A-Za-z._-]+$/.test(version)) {
    console.error(`[prepare:ort] Invalid onnxruntime-web version in package.json: "${version}"`);
    process.exit(1);
  }
  return version;
}

function loadViteEnv(mode = 'production') {
  const merged = {};
  const candidates = ['.env', '.env.local', `.env.${mode}`, `.env.${mode}.local`];
  for (const filename of candidates) {
    const filePath = path.join(ROOT_DIR, filename);
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      continue;
    }
    const content = fs.readFileSync(filePath, 'utf8');
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eqIdx = line.indexOf('=');
      if (eqIdx <= 0) continue;
      const key = line.slice(0, eqIdx).trim();
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
      let val = line.slice(eqIdx + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
        (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
      ) {
        val = val.slice(1, -1);
      } else {
        const hashIdx = val.indexOf(' #');
        if (hashIdx !== -1) {
          val = val.slice(0, hashIdx).trim();
        }
      }
      merged[key] = val;
    }
  }
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) {
      merged[k] = v;
    }
  }
  return merged;
}

function main() {
  if (!fs.existsSync(ORT_DIST_DIR)) {
    console.error(`[prepare:ort] Missing ${ORT_DIST_DIR}. Run npm install first.`);
    process.exit(1);
  }

  const env = loadViteEnv('production');
  const ortVersion = readOrtVersion();
  const versionedDirName = `v${ortVersion}`;
  const targetDir = path.join(ORT_PUBLIC_ROOT, versionedDirName);

  // Remove stale unversioned files and old version directories under public/ort/.
  fs.rmSync(ORT_PUBLIC_ROOT, { recursive: true, force: true });
  fs.mkdirSync(targetDir, { recursive: true });

  const customOrtBase = (env.VITE_ORT_WASM_BASE_URL ?? '').trim();

  for (const filename of REQUIRED_ORT_FILES) {
    const src = path.join(ORT_DIST_DIR, filename);
    if (!fs.existsSync(src)) {
      console.error(`[prepare:ort] Required ORT runtime file not found: ${src}`);
      process.exit(1);
    }

    const stats = fs.statSync(src);
    const sizeMiB = (stats.size / (1024 * 1024)).toFixed(2);
    const isWasm = filename.endsWith('.wasm');

    if (stats.size >= MAX_CF_ASSET_BYTES) {
      if (isWasm && customOrtBase) {
        console.warn(
          `[prepare:ort] Skipping ${filename} (${sizeMiB} MiB >= 25 MiB) because VITE_ORT_WASM_BASE_URL is configured (${customOrtBase}). Keep .mjs same-origin and host this .wasm on R2.`,
        );
        continue;
      }

      console.error(
        `[prepare:ort] ${filename} is ${sizeMiB} MiB (>= 25 MiB Cloudflare Workers Static Assets limit). Either stay on onnxruntime-web ${ortVersion} or host the binary .wasm on R2 and set VITE_ORT_WASM_BASE_URL=https://models.yourdomain.com/ort/${versionedDirName}.`,
      );
      process.exit(1);
    }

    fs.copyFileSync(src, path.join(targetDir, filename));
    console.log(
      `[prepare:ort] Copied ${filename} (${sizeMiB} MiB) -> public/ort/${versionedDirName}/`,
    );
  }
}

main();
