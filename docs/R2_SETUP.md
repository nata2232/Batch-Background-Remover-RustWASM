# Cloudflare R2 Custom Domain Setup (Production Hardened)

Required configuration for hosting versioned ONNX models on Cloudflare R2 (`models.yourdomain.com`) at $0/month via Cloudflare CDN Cache:

## 1. Export & Upload Models with Immutable Caching

1. Export `BiRefNet-lite` Mixed-FP16 (MIT) using [`scripts/export_birefnet_mixed_fp16.py`](../scripts/export_birefnet_mixed_fp16.py) and run the 5-sample numerical sanity check with [`scripts/verify_onnx_model.py`](../scripts/verify_onnx_model.py).
2. Upload the model to your R2 bucket under a content-hashed path (`/v1/<model-slug>-<sha8>.onnx`) with immutable `Cache-Control`:
   ```bash
   npx wrangler r2 object put "<BUCKET>/v1/<model-slug>-<sha8>.onnx" \
     --remote \
     --file "models-local/release/<model-slug>-<sha8>.onnx" \
     --content-type "application/octet-stream" \
     --cache-control "public, max-age=31536000, immutable"
   ```
3. Repeat for the CPU Tier 3 fallback model (`u2netp`, Apache-2.0), compute the full **64-character hex `SHA-256`** digest for each file, and configure `.env.local` (local dev) and GitHub Repository Variables (CI/CD). Production builds (`npm run verify:dist` and `src/core/modelManager.ts`) enforce valid 64-hex `SHA-256` digests whenever `VITE_MODEL_BASE_URL` is configured.

## 2. Three Required Cloudflare Dashboard Rules

1. **Cache Rule (`models.yourdomain.com`)**:
   - Expression: `Hostname equals models.yourdomain.com`
   - Action: `Eligible for cache`, **Edge TTL = 1 year** (Ignore origin cache-control), enable **Smart Tiered Cache**.

2. **R2 CORS Policy (Strict Production Origin — No `*` or `localhost`) + Response Header Transform Rule**:
   - R2 Bucket CORS (list only your exact production origin; never use `AllowedOrigins: ["*"]` and never include `localhost` in a production bucket — use a separate staging bucket for local dev):
     ```json
     [
       {
         "AllowedOrigins": [
           "https://yourdomain.com"
         ],
         "AllowedMethods": ["GET", "HEAD"],
         "AllowedHeaders": ["Range", "If-Range"],
         "ExposeHeaders": ["Content-Length", "Content-Range", "Accept-Ranges", "ETag"],
         "MaxAgeSeconds": 86400
       }
     ]
     ```
   - Transform Rule (*Modify Response Header*) for `Hostname equals models.yourdomain.com`:
     - Set static `Cross-Origin-Resource-Policy: cross-origin` (required so `COEP: credentialless` / `require-corp` does not block model downloads).
     - Ensure `Vary: Origin` is returned on CORS responses to prevent cross-origin cache poisoning.

3. **WAF Custom Anti-Hotlink Rule (Prefix-Anchored `starts_with` Required — NEVER `contains`)**:
   - Expression:
     ```text
     (http.host eq "models.yourdomain.com") and not (starts_with(http.referer, "https://yourdomain.com/"))
     ```
   - Action: **Block**.
   - *Security note*: Never use `http.referer contains "yourdomain.com"` or allow `localhost` in production WAF rules, as substring matching can be trivially bypassed via URLs such as `https://evil.example/?yourdomain.com` or `https://evil.example/localhost`.

## 3. Automated Header, CORS/CORP & WAF Verification

Run the live verifier against your exact production origin (automatically warms the cache if the first request returns `MISS`, checks `ACAO === origin`, `Vary: Origin`, `Access-Control-Expose-Headers`, and verifies the WAF blocks unauthorized, substring-spoofed, and empty `Referer` probes):

```bash
npm run verify:r2 -- "https://models.yourdomain.com/v1/<model-slug>-<sha8>.onnx" "https://yourdomain.com"
```

Verification passes when the CDN returns `HTTP 206`, `CF-Cache-Status: HIT`, `Accept-Ranges: bytes`, `Cross-Origin-Resource-Policy: cross-origin`, an exact `Access-Control-Allow-Origin` match (never `*`), `Vary` containing `Origin`, `Access-Control-Expose-Headers` containing `content-range` and `content-length`, and `HTTP 403` on all three hotlink probes.
