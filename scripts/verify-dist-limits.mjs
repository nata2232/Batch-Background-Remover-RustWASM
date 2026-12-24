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

/**
 * Loads `.env*` files using the same precedence as Vite `loadEnv('production', root, '')`:
 * `.env` < `.env.local` < `.env.production` < `.env.production.local` < `process.env`.
 */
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

function isLoopbackHost(hostname) {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
}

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

  const env = loadViteEnv('production');
  const headersFile = path.join(DIST_DIR, '_headers');
  if (!fs.existsSync(headersFile)) {
    console.error('[verify:dist] Missing dist/_headers (COOP/COEP headers required).');
    process.exit(1);
  }

  const failures = [];

  // 0. Verify dist/.assetsignore exists and excludes sensitive build/wrangler metadata.
  const assetsIgnoreFile = path.join(DIST_DIR, '.assetsignore');
  if (!fs.existsSync(assetsIgnoreFile)) {
    failures.push('Missing dist/.assetsignore (must exclude wrangler.json and .dev.vars).');
  } else {
    const ignoreLines = fs
      .readFileSync(assetsIgnoreFile, 'utf8')
      .split(/\r?\n/)
      .map((l) => l.trim());
    if (!ignoreLines.includes('wrangler.json')) {
      failures.push('dist/.assetsignore must exclude wrangler.json.');
    }
    if (!ignoreLines.includes('.dev.vars')) {
      failures.push('dist/.assetsignore must exclude .dev.vars.');
    }
  }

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
  const expectedOrtMjsRel = `ort/v${ortVersion}/ort-wasm-simd-threaded.asyncify.mjs`;
  const expectedOrtWasmRel = `ort/v${ortVersion}/ort-wasm-simd-threaded.asyncify.wasm`;
  const customOrtBase = (env.VITE_ORT_WASM_BASE_URL ?? '').trim();
  const files = walkFiles(DIST_DIR);
  const entryIndexJsFiles = [];
  const workerJsFiles = [];
  const libheifChunkFiles = [];
  const seenRelPaths = new Set();

  for (const filePath of files) {
    const rel = path.relative(DIST_DIR, filePath).replaceAll('\\', '/');
    seenRelPaths.add(rel);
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
    } else if (/^assets\/[^/]*worker[^/]*\.js$/i.test(rel)) {
      workerJsFiles.push({ rel, filePath });
    } else if (/^assets\/libheif-bundle-[^/]+\.js$/.test(rel)) {
      libheifChunkFiles.push({ rel, filePath });
    }
  }

  if (!seenRelPaths.has(expectedOrtMjsRel)) {
    failures.push(`Missing required self-hosted ORT runtime JS: dist/${expectedOrtMjsRel}`);
  }
  if (!customOrtBase && !seenRelPaths.has(expectedOrtWasmRel)) {
    failures.push(
      `Missing required self-hosted ORT WASM binary: dist/${expectedOrtWasmRel} (and VITE_ORT_WASM_BASE_URL is not set)`,
    );
  }

  // 3. Enforce LGPL-3.0 dynamic chunk isolation:
  //    - primary app entry must have zero libheif references
  //    - libheif must stay isolated in its own dynamic chunk (never statically inlined into workers)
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

  if (libheifChunkFiles.length === 0) {
    failures.push(
      'LGPL-3.0 isolation violation: expected standalone dynamic chunk dist/assets/libheif-bundle-*.js.',
    );
  }
  for (const workerChunk of workerJsFiles) {
    const content = fs.readFileSync(workerChunk.filePath, 'utf8');
    if (/\b(?:heif_context_alloc|heif_context_read_from_memory|libde265)\b/.test(content)) {
      failures.push(
        `LGPL-3.0 isolation violation: ${workerChunk.rel} appears to statically inline libheif-js implementation instead of lazy-loading dist/assets/libheif-bundle-*.js.`,
      );
    }
  }

  // 4. Verify VITE_SITE_URL uses https:// when configured in production.
  const siteUrl = (env.VITE_SITE_URL ?? '').trim();
  if (siteUrl) {
    try {
      const parsed = new URL(siteUrl);
      if (parsed.protocol !== 'https:' && !isLoopbackHost(parsed.hostname)) {
        failures.push(`VITE_SITE_URL must use https:// in production builds (got "${siteUrl}").`);
      }
    } catch {
      failures.push(`VITE_SITE_URL is not a valid URL: "${siteUrl}".`);
    }
  }

  // 5. Enforce valid 64-hex SHA-256 digests and pinned CSP connect-src when VITE_MODEL_BASE_URL is configured.
  const modelBaseUrl = (env.VITE_MODEL_BASE_URL ?? '').trim();
  if (modelBaseUrl) {
    let expectedConnectOrigin = null;
    if (!modelBaseUrl.startsWith('/')) {
      try {
        const parsed = new URL(modelBaseUrl);
        if (parsed.protocol !== 'https:' && !isLoopbackHost(parsed.hostname)) {
          failures.push(
            `VITE_MODEL_BASE_URL must use https:// in production builds (got "${modelBaseUrl}").`,
          );
        } else {
          expectedConnectOrigin = parsed.origin;
        }
      } catch {
        failures.push(
          `VITE_MODEL_BASE_URL is not a valid URL or root-relative path: "${modelBaseUrl}".`,
        );
      }
    }

    const birefnetSha = (env.VITE_BIREFNET_MODEL_SHA256 ?? '').trim();
    if (!SHA256_HEX_RE.test(birefnetSha)) {
      failures.push(
        'VITE_MODEL_BASE_URL is set, but VITE_BIREFNET_MODEL_SHA256 is missing or not a valid 64-char hex SHA-256 digest.',
      );
    }

    const fallbackPath = (env.VITE_FALLBACK_MODEL_PATH ?? '').trim();
    if (fallbackPath) {
      const fallbackSha = (env.VITE_FALLBACK_MODEL_SHA256 ?? '').trim();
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
    if (expectedConnectOrigin && !headersText.includes(expectedConnectOrigin)) {
      failures.push(
        `dist/_headers connect-src does not contain pinned model origin "${expectedConnectOrigin}".`,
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
    `[verify:dist] OK: ${files.length} files verified (< 25 MiB, .assetsignore, LGPL-3.0 notices & worker isolation OK, ORT v${ortVersion}). Largest: ${largest.rel} (${(largest.size / (1024 * 1024)).toFixed(2)} MiB).`,
  );
}

main();
