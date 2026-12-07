/**
 * Milestone 0 R2 CDN verification script.
 * Verifies:
 *   1. HEAD returns Accept-Ranges: bytes + CORP: cross-origin + CORS headers
 *   2. GET with Range: bytes=0-63 returns 206 Partial Content + CF-Cache-Status: HIT
 *   3. Unauthorized Referer is blocked (403) by the WAF anti-hotlink rule
 *
 * Usage:
 *   node scripts/verify-r2-headers.mjs https://bg-models.threadsbucket.com/v1/<file>.onnx [origin]
 */

const targetUrl = process.argv[2] ?? process.env.R2_MODEL_TEST_URL;
const testOrigin = process.argv[3] ?? 'http://localhost:5173';

if (!targetUrl) {
  console.error(
    'Usage: node scripts/verify-r2-headers.mjs <MODEL_URL> [ORIGIN=http://localhost:5173]',
  );
  process.exit(1);
}

async function run() {
  const allowedHeaders = {
    Origin: testOrigin,
    Referer: `${testOrigin}/`,
  };

  // 1. HEAD check (Accept-Ranges + CORS + CORP)
  const headRes = await fetch(targetUrl, {
    method: 'HEAD',
    headers: allowedHeaders,
  });
  if (!headRes.ok) {
    console.error(`[verify:r2] HEAD failed: HTTP ${headRes.status} ${headRes.statusText}`);
    process.exit(1);
  }

  // 2. Range GET (warm once if MISS, then verify HIT on second Range GET)
  let rangeRes = await fetch(targetUrl, {
    method: 'GET',
    headers: { ...allowedHeaders, Range: 'bytes=0-63' },
  });
  await rangeRes.arrayBuffer();

  if ((rangeRes.headers.get('cf-cache-status') ?? '').toUpperCase() !== 'HIT') {
    rangeRes = await fetch(targetUrl, {
      method: 'GET',
      headers: { ...allowedHeaders, Range: 'bytes=0-63' },
    });
    await rangeRes.arrayBuffer();
  }

  // 3. Hotlink WAF check (expect 403)
  const wafRes = await fetch(targetUrl, {
    method: 'HEAD',
    headers: { Referer: 'https://unauthorized-hotlink.example/' },
  });

  const acceptRanges = headRes.headers.get('accept-ranges') ?? '';
  const corp = rangeRes.headers.get('cross-origin-resource-policy') ?? '';
  const acao = rangeRes.headers.get('access-control-allow-origin') ?? '';
  const expose = headRes.headers.get('access-control-expose-headers') ?? '';
  const cacheStatus = rangeRes.headers.get('cf-cache-status') ?? '';
  const contentRange = rangeRes.headers.get('content-range') ?? '';

  console.log('[verify:r2] Verified live CDN headers:');
  console.log(`  Range GET Status:             ${rangeRes.status} (${contentRange || 'no range'})`);
  console.log(`  CF-Cache-Status (GET):        ${cacheStatus || '(missing)'}`);
  console.log(`  Accept-Ranges (HEAD):         ${acceptRanges || '(missing)'}`);
  console.log(`  Cross-Origin-Resource-Policy: ${corp || '(missing)'}`);
  console.log(`  Access-Control-Allow-Origin:  ${acao || '(missing)'}`);
  console.log(`  Access-Control-Expose-Headers:${expose || '(missing)'}`);
  console.log(`  WAF Hotlink Probe Status:     HTTP ${wafRes.status}`);

  const failures = [];
  if (rangeRes.status !== 206) {
    failures.push(`Expected HTTP 206 for Range GET, got ${rangeRes.status}`);
  }
  if (acceptRanges.toLowerCase() !== 'bytes') {
    failures.push('Expected Accept-Ranges: bytes on HEAD');
  }
  if (corp.toLowerCase() !== 'cross-origin') {
    failures.push('Expected Cross-Origin-Resource-Policy: cross-origin');
  }
  if (!acao) {
    failures.push('Missing Access-Control-Allow-Origin for allowed Origin');
  }
  if (cacheStatus.toUpperCase() !== 'HIT') {
    failures.push(`Expected CF-Cache-Status: HIT on GET, got "${cacheStatus || 'missing'}"`);
  }
  if (wafRes.status !== 403) {
    failures.push(`Expected WAF hotlink block HTTP 403, got ${wafRes.status}`);
  }

  if (failures.length > 0) {
    for (const msg of failures) {
      console.error(`[verify:r2] FAIL: ${msg}`);
    }
    process.exit(1);
  }

  console.log('[verify:r2] PASS: All Milestone 0 R2 CDN, Cache, CORS/CORP & WAF checks passed.');
}

run().catch((err) => {
  console.error('[verify:r2] Request failed:', err);
  process.exit(1);
});
