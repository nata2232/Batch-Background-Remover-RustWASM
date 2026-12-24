# AGENTS.md — Batch Background Remover (WebGPU + Rust/WASM)

## 1. Project Goals
- Build a **100% Client-Side Free** batch background remover (user images must never leave the device).
- Deliver commercial-grade cutout quality: **WebGPU (`1024x1024`)** AI inference combined with full-resolution optical post-processing (up to `6000px` Desktop, `4096px` Mobile) in **Rust/WASM (`+simd128`)** with smart per-image routing **`Auto (Smart)`** (automatically choosing **POD & Logos Zero-Halo v4.1 + `AiToneShield`** or **Photo / AI**).
- Guarantee **flat $O(1)$ RAM scaling across batch size $K$** (50–100 4K images must not grow RAM linearly with item count; peak memory is bounded by a single active image via in-place processing + automatic `optical.worker` recycling to return WASM linear memory to the OS).
- Operate at **$0/month** on Cloudflare Workers Static Assets + Cloudflare R2 + CDN Cache; all core source code and AI weights use permissive commercial licenses (**MIT / Apache-2.0 / BSD / Zlib / IJG**); the optional lazy-loaded `.heic`/`.heif` fallback decoder (`libheif-js`) is strictly isolated as an independent **LGPL-3.0** dynamic chunk accompanied by full license notices, upstream source links, and verbatim GPL-3.0 / LGPL-3.0 texts (`THIRD_PARTY_NOTICES.md`, `public/THIRD_PARTY_NOTICES.txt`, `public/LICENSES/LGPL-3.0.txt`, `public/LICENSES/GPL-3.0.txt`).
- Target Global SEO (**English default**, with lightweight client-side **Vietnamese** dictionary switching).

## 2. Mandatory Tech Stack
- **App Framework**: Vite 7 + React 19 + TypeScript (`strict: true`) + Tailwind CSS v4 + `@cloudflare/vite-plugin`, **Dark-First Studio** UI using the native **system font stack** (zero external font CDNs).
- **Lint & Test**: Biome (`npm run lint`), Vitest (`npm run test`), `cargo clippy --locked` & `cargo test --locked`, WASM32 Golden Regression & Bounded Memory Gate (`npm run test:golden`).
- **AI Inference**: `onnxruntime-web` (`1.25.1`) inside a Dedicated Web Worker; prefer `webgpu`, fallback to `wasm` (`+simd128`, multi-threaded when `crossOriginIsolated === true`).
  - **Self-Hosting ORT WASM**: Self-host only the 2 runtime files actually used (`ort-wasm-simd-threaded.asyncify.mjs` and `ort-wasm-simd-threaded.asyncify.wasm`, `< 25 MiB`) under versioned `/ort/v<ver>/` (inject `VITE_ORT_VERSION` from `node_modules/onnxruntime-web/package.json` in `vite.config.ts`), never from `cdn.jsdelivr.net`. `/ort/v*` uses `immutable` caching; unversioned `/ort/*` uses `max-age=0, must-revalidate`. If a future upgrade exceeds `25 MiB`: keep `.mjs` same-origin and host only `.wasm` on R2 at a versioned path (`VITE_ORT_WASM_BASE_URL`).
- **AI Models** (URLs & 64-hex `SHA-256` configured via `VITE_MODEL_BASE_URL` on R2 Custom Domain):
  - Primary: `BiRefNet-lite` Mixed-FP16 (MIT, `keep_io_types=True`, keeping FP32 for `LayerNormalization` / `SimplifiedLayerNormalization` / `Softmax` / `Sigmoid` / `ReduceMean` / `ReduceSum` / `Pow` / `Sqrt` / `Floor`).
  - CPU Tier 3 Fallback: `u2netp` (Apache-2.0).
- **Optical & Encoding Core**: Rust → WASM (`crates/matte-core-wasm`, zero `unsafe`), configuring `rustflags = ["-C", "target-feature=+simd128"]` **strictly under `[target.wasm32-unknown-unknown]`** in `crates/matte-core-wasm/.cargo/config.toml` (never under global `[build]`, so `cargo test` on x86_64/ARM64 never fails).
  - Crates: `wasm-bindgen`, `bytemuck`, `png`, `fdeflate`, `crc32fast`, `jpeg-encoder` (`(MIT OR Apache-2.0) AND IJG`, pure Rust), `lz4_flex` (`safe-encode`/`safe-decode`).
  - Rust 1.100+ clippy compatibility: use `slice::as_chunks::<N>()` / `as_chunks_mut::<N>()` instead of `chunks_exact(N)` / `chunks_exact_mut(N)` for constant chunk sizes.
- **Format Decoders**: Native `createImageBitmap` (with pre-decode header dimension checks against decompression bombs) + pure-Rust PNG decoding (`png` crate for PNGs requiring no resize and carrying no `eXIf` chunk) + lazy-loaded WASM `libheif-js` (**LGPL-3.0**, isolated as dynamic ES chunk `dist/assets/libheif-bundle-*.js`, loaded inside the Worker only when encountering `.heic`/`.heif` on browsers without native HEIC decoding; always paired with `THIRD_PARTY_NOTICES.md`, `public/THIRD_PARTY_NOTICES.txt`, and `public/LICENSES/{LGPL,GPL}-3.0.txt`).
- **Storage, Concurrency & ZIP**: OPFS (`FileSystemSyncAccessHandle`), Web Locks API (`navigator.locks`), `client-zip` (`STORE` mode).
- **Hosting, CDN & Security Headers**: Cloudflare Workers Static Assets (`< 25 MiB/file`, `public/_headers`, `public/.assetsignore`) + R2 Custom Domain (`models.yourdomain.com`) with Cache Rule, strict CORS (no `*`/`localhost`), `CORP: cross-origin`, `Vary: Origin`, and prefix-anchored `starts_with` WAF anti-hotlink rule. Production builds automatically pin CSP `connect-src 'self' <origin(VITE_MODEL_BASE_URL)>`, enable HSTS, global `CORP: same-origin`, and `style-src 'self'; style-src-attr 'unsafe-inline'`, and rewrite canonical/OG/robots/sitemap origins when `VITE_SITE_URL` is configured.

## 3. Repository Layout
```text
batch-bg-remover/
├── AGENTS.md
├── CONTRIBUTING.md
├── LICENSE
├── README.md
├── SECURITY.md
├── THIRD_PARTY_NOTICES.md
├── .agents/
│   ├── rules/conventions.md
│   └── skills/build-feature/SKILL.md
├── .github/
│   ├── dependabot.yml
│   ├── PULL_REQUEST_TEMPLATE.md
│   ├── ISSUE_TEMPLATE/
│   └── workflows/ci-cd.yml            # SHA-pinned actions, contents:read, --locked, npm audit, gated deploy
├── docs/
│   ├── assets/                        # Copyright-free Studio UI screenshots for README
│   ├── PRD.md
│   ├── R2_SETUP.md
│   └── CICD_SETUP.md
├── crates/
│   └── matte-core-wasm/
│       ├── .cargo/
│       │   └── config.toml            # [target.wasm32-unknown-unknown] rustflags = ["-C", "target-feature=+simd128"]
│       ├── Cargo.toml                 # wasm-bindgen, bytemuck, png, jpeg-encoder, lz4_flex
│       ├── LICENSE
│       ├── tests/
│       │   └── golden_regression.rs   # Golden archetypes, studio RGB, adversarial & 4K benchmark
│       └── src/
│           ├── lib.rs                 # Thin wasm-bindgen exports & memory views
│           ├── pipeline.rs            # In-place full-resolution matting orchestrator (Auto / Solid / Photo)
│           ├── solid_bg/              # Zero-Halo v4.1 + AiToneShield engine (ai_shield, border_profile, auto_classifier, flood_fill, narrow_band)
│           ├── trimap_band.rs         # O(N) erosion/dilation transition band & bounded LZ4 mask codec
│           ├── guided_filter.rs       # Trimap-constrained O(N) Fast Guided Filter (SIMD)
│           ├── decontamination.rs     # Single-pass Clamped Multi-Level Blur-Fusion Foreground Decontamination
│           ├── crop_export.rs         # Checked-math BBox, Auto-Trim, Padding, 1:1 / 4:5, BG fill, pure-Rust JPG
│           ├── brush_refine.rs        # Sub-50ms Dirty-ROI Guided Refine (Keep / Erase / Smart Edge, bounded undo)
│           └── png_encode.rs          # Straight-alpha RGBA8 fast PNG encoder & lossless PNG input decoder
├── scripts/
│   ├── prepare-ort-assets.mjs         # Copies versioned asyncify ORT runtime to public/ort/v<ver>/
│   ├── verify-dist-limits.mjs         # Enforces < 25 MiB, LGPL notices & isolation, SHA-256 & pinned CSP
│   ├── verify-r2-headers.mjs          # Live R2 Range/Cache/CORS/CORP/Vary & anchored WAF verifier
│   └── verify-wasm-golden.mjs         # WASM32 adversarial, golden & bounded heap regression gate
├── src/
│   ├── core/
│   │   ├── i18n.ts                    # Static EN/VI dictionary & Worker status/error code mapper
│   │   ├── types.ts                   # Shared discriminated unions, presets, status/error codes
│   │   ├── modelConfig.ts             # Env-driven R2 model URLs & versioned /ort/v<ver>/ resolver
│   │   ├── hardwareProbe.ts           # WebGPU / shader-f16 / maxBufferSize / Storage Quota probe
│   │   ├── modelManager.ts            # Range-resumable download + mandatory prod SHA-256 + OPFS versioning
│   │   ├── inferenceBridge.ts         # Self-healing Inference Worker RPC bridge
│   │   ├── opticalBridge.ts           # Self-healing Optical Worker RPC bridge + heap/item auto-recycle
│   │   ├── brushBufferStore.ts        # Off-React-state RGBA buffer handoff for BrushRefineModal
│   │   ├── mattingStorage.ts          # Incognito-safe localStorage persistence for matting preferences
│   │   ├── fileDrop.ts                # Depth/count-capped recursive drop & image filter helper
│   │   ├── opfsSession.ts             # Web Locks workspace & multi-tab safe GC
│   │   ├── batchOrchestrator.ts       # Promise-driven sequential queue, ETA, checkpoint, Incognito chunking
│   │   └── zipExporter.ts             # client-zip STORE -> OPFS SyncAccessHandle -> File URL (single-file bypass)
│   ├── hooks/
│   │   ├── useModelLoader.ts          # Single-flight model download & Worker recycle sync
│   │   └── useFocusTrap.ts            # Accessible modal/popover focus trap & focus restoration
│   ├── workers/
│   │   ├── imageDecoder.ts            # Worker-only: header dimension cap, EXIF, RGBA pre-composite, CMYK/SVG guard, lazy HEIC
│   │   ├── inferenceMath.ts           # Pure math helpers for direct warp, logits sigmoid, Safe Pass 2
│   │   ├── inference.worker.ts        # ORT WebGPU/WASM + Direct Warp + Safe Pass 2 + NaN guard
│   │   └── optical.worker.ts          # Rust WASM host + OPFS SyncAccessHandle I/O + preview renderer
│   ├── components/
│   │   ├── StudioErrorBoundary.tsx    # Dark-First Studio React error boundary
│   │   ├── HardwareStatusBadge.tsx
│   │   ├── BatchDropzone.tsx
│   │   ├── BatchQueueGrid.tsx
│   │   ├── CompareViewport.tsx
│   │   ├── BrushRefineModal.tsx
│   │   ├── ExportPresetToolbar.tsx
│   │   ├── RecoveryBanner.tsx
│   │   └── Icons.tsx
│   ├── index.css                      # Tailwind CSS v4 + Dark-First Studio tokens + system font stack
│   ├── main.tsx
│   └── App.tsx
├── public/
│   ├── _headers                       # COOP/COEP, global CORP, HSTS, strict CSP, versioned /ort/v* immutable
│   ├── .assetsignore                  # Excludes **/.gitkeep, wrangler.json, .dev.vars
│   ├── favicon.svg
│   ├── og-cover.png                   # 1200x630 Open Graph / social preview card
│   ├── LICENSES/                      # Verbatim GNU LGPL-3.0.txt & GPL-3.0.txt (LGPL-3.0 §4(b))
│   ├── THIRD_PARTY_NOTICES.txt        # Served notices incl. LGPL-3.0, IJG & transitive prod deps
│   ├── robots.txt                     # Absolute Sitemap URL
│   └── sitemap.xml
├── index.html                         # Static EN SEO, canonical/OG/Twitter URLs, JSON-LD WebApplication
├── biome.json
├── wrangler.jsonc
├── vite.config.ts
└── package.json
```

## 4. Standard Dev / Build / Test Commands (Cross-Platform Windows `pwsh` / Linux / macOS)
- **Build WASM SIMD**: `npm run build:wasm` (`wasm-pack build crates/matte-core-wasm --target web --release`, automatically picks up `+simd128` from `crates/matte-core-wasm/.cargo/config.toml`; CI uses `-- --locked`)
- **Prepare ORT Runtime**: `npm run prepare:ort` (copies the 2 `asyncify` files into `public/ort/v<ver>/`)
- **Dev Server**: `npm run dev` (or `npm run preview:cf` / `npx wrangler dev` when testing Cloudflare Assets + `_headers`)
- **Typecheck**: `npm run typecheck` (`tsc --noEmit`)
- **Lint & Format Check**: `npm run lint` (`biome check .`)
- **Production Build**: `npm run build` (`build:wasm` → `prepare:ort` → `typecheck` → `vite build` → `verify:dist` verifying `< 25 MiB`, LGPL isolation/notices, `SHA-256`, and pinned CSP)
- **Rust Tests (host CPU)**: `cargo clippy --locked --manifest-path crates/matte-core-wasm/Cargo.toml --all-targets -- -D warnings` and `cargo test --locked --manifest-path crates/matte-core-wasm/Cargo.toml`
- **Frontend Unit Tests**: `npm run test` (`vitest run`)
- **WASM32 Golden & Bounded Heap**: `npm run test:golden`
- **Wrangler Dry-Run**: `npm run deploy:dry-run`

## 5. Mandatory Workflow: Read → Plan → Apply
1. **Read**: Read `docs/PRD.md`, `.agents/rules/conventions.md`, and all relevant source files before proposing changes. Activate `.agents/skills/build-feature/SKILL.md` for feature delivery tasks.
2. **Plan**: Present a concise plan before coding — list files to create/edit, `Transferable` `ArrayBuffer` / OPFS data flow across Main Thread and Workers, and edge cases to guard.
3. **Apply**: Implement in small verifiable steps, run all required checks (`cargo clippy`/`cargo test`, `tsc`, `biome`, `vitest`, `build`, `test:golden`), and verify via two layers (Browser Automation E2E + real WebGPU checklist when touching GPU stages). After each completed milestone passing 100%, create an atomic Conventional Commit (`feat(...)`, `fix(...)`, `ci(...)`, `docs(...)`, `chore(...)`).

## 6. Hard System Guardrails (DO NOT VIOLATE)
1. **NO heavy work on the Main Thread**: Never decode large images (`imageDecoder.ts` runs in Workers only), run ONNX, or run pixel loops on the Main Thread; always transfer binary buffers via `Transferable` `ArrayBuffer`s.
2. **NO simultaneous full-res image + WebGPU tensors for standard images**: Standard formats (JPG/PNG/WebP/AVIF) must decode independently in the two Workers (`inference.worker.ts` calls `ImageBitmap.close()` immediately after `1024x1024` warp, before GPU execution); `.heic` decodes once and transfers zero-copy via `Transferable` `ArrayBuffer`.
3. **NO full-resolution images in React State**: React State holds only lightweight metadata and `<= 300px` thumbnail URLs. Keep original `File` objects in a static `Map` outside React; write `.base.png` and `.mask.lz4` outputs to OPFS.
4. **NO final PNG or JPG export through `Canvas 2D` / `OffscreenCanvas`**: Premultiplied Alpha destroys decontaminated RGB and causes Safari Worker discrepancies; straight-alpha PNG (`png`) and JPG (`jpeg-encoder`) encoding must execute strictly inside Rust (`crates/matte-core-wasm`).
5. **NO RAM-buffered ZIP blobs**: Never call `new Response(stream).blob()`; always stream `client-zip` (`STORE`) into an OPFS `FileSystemSyncAccessHandle` and download from disk via `getFile()` + `URL.createObjectURL()`.
6. **NO letterboxing on `BiRefNet-lite` inputs**: Always apply direct bilinear warp to `1024x1024` during inference and resize the resulting mask back to `(W, H)`.
7. **NO million-pixel JS/TS loops**: All morphology, Zero-Halo Solid BG, `AiToneShield`, Guided Filter, Blur-Fusion Decontamination, speckle cleanup, auto-trim, ROI brush, and PNG/JPG encoding must live in Rust (`crates/matte-core-wasm`).
8. **NO display text from Web Workers**: Workers emit strictly typed status/error codes (`WorkerStatusCode` / `BatchErrorCode`); the UI layer localizes centrally via `src/core/i18n.ts`.
9. **NO resource leaks on exceptions**: Every `ImageBitmap.close()`, `ort.Tensor.dispose()`, `SyncAccessHandle.close()`, and `URL.revokeObjectURL()` must reside in a `try ... finally` block.
10. **NO single corrupt image aborting a batch**: Per-image decode or inference errors must be isolated, surfaced on that item card, and allow the queue to continue automatically.
11. **NO `setTimeout` / `requestAnimationFrame` for batch queue orchestration**: Drive sequential execution via `Promise` chains in Workers while holding `navigator.locks` so background tabs do not throttle or stall.
12. **NO incompatible commercial licenses**: Never bundle `CC BY-NC` weights (e.g., BRIA RMBG-2.0) or GPL/AGPL libraries into core; core code & weights must remain MIT / Apache-2.0 / BSD / Zlib / IJG; the sole exception is `libheif-js` (**LGPL-3.0**), which must remain an isolated lazy-loaded dynamic chunk (never statically linked into Rust/WASM or `dist/assets/index-*.js`) with intact notices, upstream links, and verbatim license texts in `THIRD_PARTY_NOTICES.md`, `public/THIRD_PARTY_NOTICES.txt`, and `public/LICENSES/{LGPL,GPL}-3.0.txt`.
13. **NO external font CDNs, analytics beacons, external ORT WASM CDNs, or image uploads**: Use the native system font stack; self-host versioned ORT `asyncify` `.wasm` under `/ort/v<ver>/` (or versioned R2 if `> 25 MiB`); pin CSP `connect-src` strictly to `'self'` and `VITE_MODEL_BASE_URL`.
14. **NO global `+simd128` under `[build]` in `.cargo/config.toml`**, no hardcoded model domains in source code, and no unapproved tech-stack swaps, unapproved packages, or unconfirmed `wrangler deploy` / `git push` runs.
