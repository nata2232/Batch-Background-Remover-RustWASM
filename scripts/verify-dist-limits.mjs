import fs from 'node:fs';
import path from 'node:path';

const MAX_CF_ASSET_BYTES = 25 * 1024 * 1024;
const DIST_DIR = path.join(process.cwd(), 'dist');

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

  const files = walkFiles(DIST_DIR);
  const oversized = [];
  const unusedOrtWasms = [];

  for (const filePath of files) {
    const rel = path.relative(DIST_DIR, filePath).replaceAll('\\', '/');
    const size = fs.statSync(filePath).size;

    if (size >= MAX_CF_ASSET_BYTES) {
      oversized.push({ rel, size });
    }

    if (
      rel.includes('ort-wasm-') &&
      rel.endsWith('.wasm') &&
      rel !== 'ort/ort-wasm-simd-threaded.asyncify.wasm'
    ) {
      unusedOrtWasms.push(rel);
    }
  }

  if (oversized.length > 0) {
    for (const item of oversized) {
      const mib = (item.size / (1024 * 1024)).toFixed(2);
      console.error(`[verify:dist] FAIL: ${item.rel} is ${mib} MiB (>= 25 MiB limit).`);
    }
    process.exit(1);
  }

  if (unusedOrtWasms.length > 0) {
    console.error(
      `[verify:dist] FAIL: Unused ORT WASM binaries leaked into dist/: ${unusedOrtWasms.join(', ')}`,
    );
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
    `[verify:dist] OK: ${files.length} files verified (< 25 MiB). Largest: ${largest.rel} (${(largest.size / (1024 * 1024)).toFixed(2)} MiB).`,
  );
}

main();
