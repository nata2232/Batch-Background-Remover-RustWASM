# Security Policy

## Architecture & Threat Model

**Batch Background Remover** executes 100% client-side inside the user's browser:
- User images are decoded, segmented, optically matted, edited, and archived into ZIP strictly inside local Dedicated Web Workers and Origin Private File System (OPFS). No user image bytes or filenames are uploaded to any server.
- Production builds enforce strict browser isolation and transport headers (`public/_headers` + pinned build output):
  - `Cross-Origin-Opener-Policy: same-origin`
  - `Cross-Origin-Embedder-Policy: credentialless`
  - `Cross-Origin-Resource-Policy: same-origin`
  - `Strict-Transport-Security: max-age=31536000; includeSubDomains`
  - `Content-Security-Policy` with `connect-src` pinned strictly to `'self'` and the configured `VITE_MODEL_BASE_URL` origin, zero external font/analytics scripts, and `frame-ancestors 'none'`
- AI model downloads from Cloudflare R2 require mandatory 64-hex `SHA-256` verification in production (`src/core/modelManager.ts` and `scripts/verify-dist-limits.mjs`).
- The Rust/WASM optical core (`crates/matte-core-wasm`) contains zero `unsafe` blocks, enforces `64 MP` input/output bounds, and rejects malformed headers or 4-byte LZ4 decompression bombs before allocation.

## Supported Versions

Only the latest deployment on the `main` branch is actively supported with security updates.

| Version | Supported |
| --- | --- |
| `main` (latest) | :white_check_mark: |
| Older commits | :x: |

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub issues.**

Instead, please report them privately using GitHub Security Advisories:
1. Open the repository's **Security** tab → **Advisories** → **Report a vulnerability** (https://github.com/nata2232/Batch-Background-Remover-RustWASM/security/advisories/new).
2. Include a clear description of the vulnerability, affected file(s) or header(s), reproduction steps or minimal PoC, and potential security impact.

### Scope of High-Priority Reports
- Content Security Policy (CSP), COOP/COEP/CORP, or XSS bypasses
- Malicious image/PNG/HEIC/LZ4 input causing WASM memory corruption, unbounded memory exhaustion (OOM DoS), or infinite loops
- OPFS path traversal, ZIP Slip, or cross-tab data leakage
- Model integrity (`SHA-256`) or R2 CDN anti-hotlink bypasses
- High/Critical vulnerabilities in bundled production dependencies (`npm` / `crates/matte-core-wasm`)

### Response Expectations
- Initial acknowledgment: within **72 hours**.
- Triage & remediation plan: within **7 days** for verified issues.
- Coordinated disclosure once a fix is verified and deployed.
