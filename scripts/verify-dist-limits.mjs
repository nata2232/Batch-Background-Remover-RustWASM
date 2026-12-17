import fs from 'node:fs';
import path from 'node:path';

const MAX_CF_ASSET_BYTES = 25 * 1024 * 1024;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;
const ROOT_DIR = process.cwd();
const DIST_DIR = path.join(ROOT_DIR, 'dist');

const REQUIRED_LEGAL_FILES = [
  { rel: 'THIRD_PARTY_NOTICES.txt', marker: 'Independent JPEG Group' },
  { rel: 'LICENSES/LGPL-3.0.txt', marker: 'GNU LESSER GENERAL PUBLIC LICENSE' },
  { rel: 'LICENSES/GPL-3.0.txt', marker: 'GNU GENERAL PUBLIC LICENSE' },
];

function walkFiles(dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(fullPath));
    } else if (entry.isFile()) {
      results.push(fullPath);
    }
  }
  return results;
}

function readExpectedOrtVersion() {
  const ortPkgPath = path.join(ROOT_DIR, 'node_modules', 'onnxruntime-web', 'package.json');
  if (fs.existsSync(ortPkgPath)) {
    const parsed = JSON.parse(fs.readFileSync(ortPkgPath, 'utf8'));
    if (typeof parsed?.version === 'string' && /^[0-9A-Za-z._-]+$/.test(parsed.version.trim())) {
      return parsed.version.trim();
    }
  }

  const rootPkgPath = path.join(ROOT_DIR, 'package.json');
  if (fs.existsSync(rootPkgPath)) {
    const parsed = JSON.parse(fs.readFileSync(rootPkgPath, 'utf8'));
    const declared = String(parsed?.dependencies?.['onnxruntime-web'] ?? '')
      .replace(/^[^0-9]+/, '')
      .trim();
    if (/^[0-9A-Za-z._-]+$/.test(declared)) {
      return declared;
    }
  }

  return '1.25.1';
}

function main() {
  if (!fs.existsSync(DIST_DIR)) {
    console.error('[verify:dist] dist/ directory not found. Run vite build first.');
    process.exit(1);
  }

  const headersFile = path.join(DIST_DIR, '_headers');
  if (!fs.existsSync(headersFile)) {
    console.error('[verify:dist] Missing dist/_headers (COOP/COEP headers required).');
    process.exit(1);
  }

  const failures = [];

  // 1. Verify bundled third-party notices and verbatim LGPL-3.0 / GPL-3.0 license texts (§4(b)).
  for (const item of REQUIRED_LEGAL_FILES) {
    const targetPath = path.join(DIST_DIR, item.rel);
    if (!fs.existsSync(targetPath)) {
      failures.push(`Missing required legal/license file: dist/${item.rel}`);
      continue;
    }
    const content = fs.readFileSync(targetPath, 'utf8');
    if (!content.includes(item.marker)) {
      failures.push(`dist/${item.rel} is missing expected text marker "${item.marker}"`);
    }
  }

  // 2. Verify Cloudflare 25 MiB asset cap & versioned ORT WASM hygiene.
  const ortVersion = readExpectedOrtVersion();
  const expectedOrtWasmRel = `ort/v${ortVersion}/ort-wasm-simd-threaded.asyncify.wasm`;
  const files = walkFiles(DIST_DIR);
  const entryIndexJsFiles = [];

  for (const filePath of files) {
    const rel = path.relative(DIST_DIR, filePath).replaceAll('\\', '/');
    const size = fs.statSync(filePath).size;

    if (size >= MAX_CF_ASSET_BYTES) {
      const mib = (size / (1024 * 1024)).toFixed(2);
      failures.push(`${rel} is ${mib} MiB (>= 25 MiB Cloudflare Workers Static Assets limit).`);
    }

    if (rel.includes('ort-wasm-') && rel.endsWith('.wasm') && rel !== expectedOrtWasmRel) {
      failures.push(
        `Unexpected or unversioned ORT WASM binary in dist/: ${rel} (expected only ${expectedOrtWasmRel})`,
      );
    }

    if (/^assets\/index-[^/]+\.js$/.test(rel)) {
      entryIndexJsFiles.push({ rel, filePath });
    }
  }

  // 3. Enforce LGPL-3.0 dynamic chunk isolation: primary app entry must have zero libheif references.
  if (entryIndexJsFiles.length === 0) {
    failures.push('No primary entry chunk dist/assets/index-*.js found to verify LGPL isolation.');
  } else {
    for (const entry of entryIndexJsFiles) {
      const content = fs.readFileSync(entry.filePath, 'utf8');
      if (/libheif/i.test(content)) {
        failures.push(
          `LGPL-3.0 isolation violation: ${entry.rel} contains a reference to "libheif" (must stay lazy-loaded inside Worker dynamic chunk only).`,
        );
      }
    }
  }

  // 4. Enforce valid 64-hex SHA-256 digests and pinned CSP connect-src when VITE_MODEL_BASE_URL is configured.
  const modelBaseUrl = (process.env.VITE_MODEL_BASE_URL ?? '').trim();
  if (modelBaseUrl) {
    const birefnetSha = (process.env.VITE_BIREFNET_MODEL_SHA256 ?? '').trim();
    if (!SHA256_HEX_RE.test(birefnetSha)) {
      failures.push(
        'VITE_MODEL_BASE_URL is set, but VITE_BIREFNET_MODEL_SHA256 is missing or not a valid 64-char hex SHA-256 digest.',
      );
    }

    const fallbackPath = (process.env.VITE_FALLBACK_MODEL_PATH ?? '').trim();
    if (fallbackPath) {
      const fallbackSha = (process.env.VITE_FALLBACK_MODEL_SHA256 ?? '').trim();
      if (!SHA256_HEX_RE.test(fallbackSha)) {
        failures.push(
          'VITE_MODEL_BASE_URL and VITE_FALLBACK_MODEL_PATH are set, but VITE_FALLBACK_MODEL_SHA256 is missing or not a valid 64-char hex SHA-256 digest.',
        );
      }
    }

    const headersText = fs.readFileSync(headersFile, 'utf8');
    if (/connect-src\s+[^;\r\n]*\bhttps:(?=\s|;|$)/.test(headersText)) {
      failures.push(
        "VITE_MODEL_BASE_URL is configured, but dist/_headers still contains wildcard connect-src 'self' https: instead of a pinned origin.",
      );
    }
  }

  if (failures.length > 0) {
    for (const msg of failures) {
      console.error(`[verify:dist] FAIL: ${msg}`);
    }
    process.exit(1);
  }

  const largest = files.reduce(
    (max, filePath) => {
      const size = fs.statSync(filePath).size;
      return size > max.size ? { rel: path.relative(DIST_DIR, filePath), size } : max;
    },
    { rel: '', size: 0 },
  );

  console.log(
    `[verify:dist] OK: ${files.length} files verified (< 25 MiB, LGPL-3.0 notices & isolation OK, ORT v${ortVersion}). Largest: ${largest.rel} (${(largest.size / (1024 * 1024)).toFixed(2)} MiB).`,
  );
}

main();
