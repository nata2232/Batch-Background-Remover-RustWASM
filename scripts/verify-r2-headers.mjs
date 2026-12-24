/**
 * R2 CDN, CORS/CORP & WAF Anti-Hotlink verification script.
 * Verifies:
 *   1. HEAD returns Accept-Ranges: bytes + Access-Control-Expose-Headers (content-range, content-length)
 *   2. GET with Range: bytes=0-63 returns 206 Partial Content + CF-Cache-Status: HIT
 *      + Cross-Origin-Resource-Policy: cross-origin
 *      + Access-Control-Allow-Origin === testOrigin (never '*')
 *      + Vary includes Origin
 *   3. Unauthorized, substring-spoofed, and empty Referer GET requests are blocked (403) by WAF
 *
 * Usage:
 *   node scripts/verify-r2-headers.mjs https://models.example.com/v1/<file>.onnx [origin]
 */

const targetUrl = process.argv[2] ?? process.env.R2_MODEL_TEST_URL;
const rawOrigin = (
  process.argv[3] ??
  process.env.R2_VERIFY_ORIGIN ??
  process.env.VITE_SITE_URL ??
  'https://batch-background-remover.clouds-workers.workers.dev'
).trim();

if (!targetUrl) {
  console.error(
    'Usage: node scripts/verify-r2-headers.mjs <MODEL_URL> [ORIGIN=https://batch-background-remover.clouds-workers.workers.dev]',
  );
  process.exit(1);
}

let testOrigin;
let originHost;
try {
  const parsedOrigin = new URL(rawOrigin);
  if (parsedOrigin.protocol !== 'https:' && parsedOrigin.protocol !== 'http:') {
    throw new Error('Origin must use http: or https:');
  }
  testOrigin = parsedOrigin.origin;
  originHost = parsedOrigin.host;
} catch (err) {
  console.error(`[verify:r2] Invalid origin "${rawOrigin}":`, err);
  process.exit(1);
}

function parseHeaderTokens(value) {
  return (value ?? '')
    .split(',')
    .map((token) => token.trim().toLowerCase())
    .filter(Boolean);
}

async function drainBody(res) {
  try {
    await res.body?.cancel();
  } catch {
    // Ignore already-closed streams.
  }
}

async function run() {
  const allowedHeaders = {
    Origin: testOrigin,
    Referer: `${testOrigin}/`,
  };

  // 1. HEAD check (Accept-Ranges + CORS expose headers)
  const headRes = await fetch(targetUrl, {
    method: 'HEAD',
    headers: allowedHeaders,
  });
  await drainBody(headRes);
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

  // 3. Hotlink WAF checks (expect 403 on unauthorized, substring-spoofed, and empty Referer)
  const wafUnauthorizedRes = await fetch(targetUrl, {
    method: 'GET',
    headers: {
      Range: 'bytes=0-63',
      Referer: 'https://unauthorized-hotlink.example/',
    },
  });
  await drainBody(wafUnauthorizedRes);

  const spoofedReferer = `https://unauthorized-hotlink.example/?ref=${originHost}`;
  const wafSpoofedRes = await fetch(targetUrl, {
    method: 'GET',
    headers: {
      Range: 'bytes=0-63',
      Referer: spoofedReferer,
    },
  });
  await drainBody(wafSpoofedRes);

  const wafEmptyRefererRes = await fetch(targetUrl, {
    method: 'GET',
    headers: {
      Range: 'bytes=0-63',
    },
  });
  await drainBody(wafEmptyRefererRes);

  const acceptRanges = headRes.headers.get('accept-ranges') ?? '';
  const corp = rangeRes.headers.get('cross-origin-resource-policy') ?? '';
  const acao = rangeRes.headers.get('access-control-allow-origin') ?? '';
  const vary = rangeRes.headers.get('vary') ?? '';
  const expose =
    rangeRes.headers.get('access-control-expose-headers') ??
    headRes.headers.get('access-control-expose-headers') ??
    '';
  const cacheStatus = rangeRes.headers.get('cf-cache-status') ?? '';
  const contentRange = rangeRes.headers.get('content-range') ?? '';

  const varyTokens = parseHeaderTokens(vary);
  const exposeTokens = parseHeaderTokens(expose);

  console.log('[verify:r2] Verified live CDN headers:');
  console.log(`  Tested Origin:                ${testOrigin}`);
  console.log(`  Range GET Status:             ${rangeRes.status} (${contentRange || 'no range'})`);
  console.log(`  CF-Cache-Status (GET):        ${cacheStatus || '(missing)'}`);
  console.log(`  Accept-Ranges (HEAD):         ${acceptRanges || '(missing)'}`);
  console.log(`  Cross-Origin-Resource-Policy: ${corp || '(missing)'}`);
  console.log(`  Access-Control-Allow-Origin:  ${acao || '(missing)'}`);
  console.log(`  Vary:                         ${vary || '(missing)'}`);
  console.log(`  Access-Control-Expose-Headers:${expose || '(missing)'}`);
  console.log(`  WAF Probe (unauthorized):     HTTP ${wafUnauthorizedRes.status}`);
  console.log(`  WAF Probe (spoofed substr):   HTTP ${wafSpoofedRes.status}`);
  console.log(`  WAF Probe (empty Referer):    HTTP ${wafEmptyRefererRes.status}`);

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
  if (acao === '*') {
    failures.push(
      `Wildcard Access-Control-Allow-Origin: * is forbidden; expected exact "${testOrigin}"`,
    );
  } else if (acao !== testOrigin) {
    failures.push(
      `Expected Access-Control-Allow-Origin "${testOrigin}", got "${acao || 'missing'}"`,
    );
  }
  if (!varyTokens.includes('origin')) {
    failures.push(`Expected Vary header to include "Origin", got "${vary || 'missing'}"`);
  }
  if (!exposeTokens.includes('content-range') || !exposeTokens.includes('content-length')) {
    failures.push(
      `Expected Access-Control-Expose-Headers to include "content-range" and "content-length", got "${expose || 'missing'}"`,
    );
  }
  if (cacheStatus.toUpperCase() !== 'HIT') {
    failures.push(`Expected CF-Cache-Status: HIT on GET, got "${cacheStatus || 'missing'}"`);
  }
  if (wafUnauthorizedRes.status !== 403) {
    failures.push(
      `Expected WAF hotlink block HTTP 403 (unauthorized), got ${wafUnauthorizedRes.status}`,
    );
  }
  if (wafSpoofedRes.status !== 403) {
    failures.push(
      `Expected WAF hotlink block HTTP 403 for substring-spoofed Referer (${spoofedReferer}), got ${wafSpoofedRes.status} (WAF must use starts_with, not contains)`,
    );
  }
  if (wafEmptyRefererRes.status !== 403) {
    failures.push(
      `Expected WAF hotlink block HTTP 403 (empty Referer), got ${wafEmptyRefererRes.status}`,
    );
  }

  if (failures.length > 0) {
    for (const msg of failures) {
      console.error(`[verify:r2] FAIL: ${msg}`);
    }
    process.exit(1);
  }

  console.log('[verify:r2] PASS: All R2 CDN, Cache, CORS/CORP & anchored WAF checks passed.');
}

run().catch((err) => {
  console.error('[verify:r2] Request failed:', err);
  process.exit(1);
});
