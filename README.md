# Batch Background Remover (WebGPU + Rust/WASM)

100% client-side, zero-upload batch background remover powered by **WebGPU AI (`BiRefNet-lite` Mixed-FP16)** and a **Rust/WASM (`+simd128`)** full-resolution optical matting & encoding engine. Designed to operate at **\$0/month** on Cloudflare Workers Static Assets + Cloudflare R2 CDN Cache with zero third-party font or analytics beacons.

## Highlights

- **100% Local Privacy & Hardened Web Security**:
  - Images never leave the user's browser. All decoding, AI segmentation, full-resolution optical matting, brush refinement, and ZIP archiving execute strictly in Dedicated Web Workers.
  - Production builds pin `Content-Security-Policy` `connect-src` strictly to `'self'` + the configured `VITE_MODEL_BASE_URL` origin, enforce `HSTS`, global `Cross-Origin-Resource-Policy: same-origin`, `COOP`/`COEP` cross-origin isolation, `style-src 'self'; style-src-attr 'unsafe-inline'`, and mandatory 64-hex `SHA-256` model integrity verification.
  - Self-hosted versioned ONNX Runtime Web assets (`/ort/v<ver>/`, `ort-wasm-simd-threaded.asyncify.{mjs,wasm}`) with safe immutable caching on `/ort/v*` and `must-revalidate` on `/ort/*`, zero external font CDNs (native system font stack), and anchored `starts_with` R2 WAF anti-hotlink protection.
- **Smart Auto Matting Engine (`Auto (Smart)`)**:
  - **`POD & Logos` (Zero-Halo v4.1)**: In-place full-resolution Scanline Flood Fill + Chroma Guard + strict AI interior hole consensus + 2-Color Core-Guided Unmixing (`B -> F_core`) + JPEG Gibbs dark-speck suppression (`~65 ms` at `3840×4352`).
  - **`Photo / AI`**: Trimap-Constrained O(N) Fast Guided Filter + single-pass Multi-Level Blur-Fusion Foreground Decontamination (studio backdrop aware) + Speckle Filtering.
- **Bounded $O(1)$ RAM per Batch**:
  - Zero-`unsafe` Rust/WASM core with checked arithmetic, `64 MP` input/output bounds, bounded LZ4 mask decompression, in-place RGBA buffers, pure-Rust lossless PNG input/output (`png` crate) and pure-Rust JPG export (`jpeg-encoder`), OPFS `FileSystemSyncAccessHandle` persistence, `navigator.locks` multi-tab protection, disk-streamed `client-zip` (`STORE`), and automatic `optical.worker` recycling.
  - Self-healing Worker bridges (auto-respawn on crash, timeout, or WASM trap) and WebGPU `device.lost` recovery.
- **Interactive Studio Inspection & Editing**:
  - Dark-First Studio React 19 UI (EN default + client-side VI switch) with WCAG AA contrast, focus-trapped modals, `StudioErrorBoundary`, zoomable Before/After `CompareViewport` (Checker / Black / White / Neon Halo Check + Worker-decoded preview for `.heic`/oversized originals), sub-50ms Dirty-ROI `BrushRefineModal` (`Keep` / `Erase` / `Smart Edge`), and instant batch E-Commerce export presets (`Auto-Trim`, `Padding`, `1:1`, `4:5`, Transparent / White / Black / Custom BG, `PNG` / `JPG` quality).

## Architecture

```text
crates/matte-core-wasm/src/
├── lib.rs              # Thin #[wasm_bindgen] exports
├── pipeline.rs         # In-place full-resolution matting orchestrator (Auto / Solid / Photo)
├── solid_bg/           # Modular Zero-Halo & Auto classifier (border_profile, auto_classifier, flood_fill, narrow_band)
├── trimap_band.rs      # O(N) trimap band & bounded LZ4 mask compression
├── guided_filter.rs    # Trimap-constrained O(N) Fast Guided Filter (f64 box mean, SIMD)
├── decontamination.rs  # Single-pass Clamped Multi-Level Blur-Fusion Decontamination
├── brush_refine.rs     # Sub-50ms Dirty-ROI brush session with bounded undo
├── crop_export.rs      # Checked-math BBox, Auto-Trim, aspect ratios, pure-Rust JPG
└── png_encode.rs       # Straight-alpha PNG encoder & lossless PNG input decoder

src/
├── workers/            # inference.worker.ts (ORT WebGPU/WASM), optical.worker.ts (WASM + OPFS), imageDecoder.ts, inferenceMath.ts
├── core/               # batchOrchestrator, opticalBridge, inferenceBridge, modelConfig, modelManager, opfsSession, zipExporter, fileDrop, brushBufferStore, mattingStorage, i18n
├── hooks/              # useModelLoader, useFocusTrap
└── components/         # Dark-First Studio React 19 UI + StudioErrorBoundary (EN default + client-side VI switch)

public/
├── _headers            # COOP/COEP, global CORP, HSTS, strict CSP (connect-src pinned on build), /ort/v* immutable
├── .assetsignore       # Excludes **/.gitkeep, wrangler.json, .dev.vars from public static assets
├── LICENSES/           # Verbatim GNU LGPL-3.0.txt & GPL-3.0.txt (LGPL-3.0 §4(b))
├── THIRD_PARTY_NOTICES.txt
├── robots.txt          # Absolute Sitemap URL
└── sitemap.xml
```

## Development & Verification Commands

```bash
# Build Rust/WASM SIMD package (+simd128 scoped to wasm32-unknown-unknown)
npm run build:wasm

# Prepare versioned self-hosted ORT runtime in public/ort/v<ver>/
npm run prepare:ort

# Local dev server (serves COOP/COEP + self-hosted /ort/v<ver>/ runtime)
npm run dev

# Static, security & unit checks
cargo clippy --locked --manifest-path crates/matte-core-wasm/Cargo.toml --all-targets -- -D warnings
cargo test --locked --manifest-path crates/matte-core-wasm/Cargo.toml
npm audit --omit=dev --audit-level=high
npx tsc --noEmit
npm run lint
npm run test

# Full production build + 25 MiB / LGPL / SHA-256 / pinned-CSP check + WASM32 golden/heap gate
npm run build
npm run test:golden
npm run deploy:dry-run
```

## Configuration

Copy `.env.example` to `.env.local` and configure your Cloudflare R2 Custom Domain & mandatory 64-char hex `SHA-256` model digests (`VITE_MODEL_BASE_URL`, `VITE_BIREFNET_MODEL_PATH`, `VITE_BIREFNET_MODEL_SHA256`, `VITE_FALLBACK_MODEL_PATH`, `VITE_FALLBACK_MODEL_SHA256`). CI/CD deployments run automatically on `main` (and internal PR previews) for the primary repo with `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` secrets (set `DISABLE_CF_DEPLOY=true` to temporarily opt out). See `docs/R2_SETUP.md` and `docs/CICD_SETUP.md`.

## License & Third-Party Notices

- **Application Core & Rust/WASM Engine**: **MIT License** (see [`LICENSE`](./LICENSE)).
- **AI Models**: `BiRefNet-lite` (**MIT**), `u2netp` (**Apache-2.0**).
- **Pure-Rust JPEG Encoder**: `jpeg-encoder` (**`(MIT OR Apache-2.0) AND IJG`**) — *"this software is based in part on the work of the Independent JPEG Group."*
- **Optional HEIC Fallback (`libheif-js`)**: **LGPL-3.0**, isolated as a lazy-loaded dynamic ES chunk (`dist/assets/libheif-bundle-*.js`, verified absent from `dist/assets/index-*.js` by `npm run verify:dist`, loaded only when a browser lacks native HEIC decoding). See [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md), `/THIRD_PARTY_NOTICES.txt`, `/LICENSES/LGPL-3.0.txt`, and `/LICENSES/GPL-3.0.txt` for full license texts, transitive dependency notices, upstream source links, and relinking information.
