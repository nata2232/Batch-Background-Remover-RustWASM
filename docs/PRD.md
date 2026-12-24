# PRD — Client-Side Batch Background Remover (v0.1 — Zero-Halo, AiToneShield & Hardened)

## 1. Product Goals & Non-Negotiable Constraints

- **100% Client-Side Privacy**: All image decoding, AI segmentation, full-resolution optical matting, brush refinement, and ZIP archiving execute locally inside the browser. Zero user images leave the device; zero third-party font CDNs or analytics scripts are loaded. Production builds strictly pin `Content-Security-Policy` `connect-src 'self' <origin(VITE_MODEL_BASE_URL)>`, enforce HSTS, and apply global `Cross-Origin-Resource-Policy: same-origin`.
- **Commercial-Grade Cutout Quality (Dual-Engine `Auto` / `Solid` / `Photo`)**: Combines `1024x1024` WebGPU AI inference with full-resolution optical post-processing (up to `6000px` Desktop / `4096px` Mobile) in zero-`unsafe` Rust/WASM `+simd128`. Automatically routes each image via **`Auto (Smart)`** between **Zero-Halo v4.1 + `AiToneShield` (`POD & Logos`)** and **`Photo / AI`**. Encodes final straight-alpha PNG (`png`) and JPG (`jpeg-encoder`) directly in Rust — never via Canvas 2D.
- **Flat $O(1)$ RAM Scaling per Batch**: Processing 50–100+ 4K images sequentially and exporting large `.zip` archives does not grow memory linearly with batch size (peak RAM is bounded by a single active image via in-place Rust buffers, `64 MP` input/output ceilings, bounded LZ4 mask decompression, and automatic `optical.worker` recycling to reclaim WASM linear memory).
- **$0/Month Operations & Commercial License Cleanliness**: Hosted on Cloudflare Workers Static Assets (`< 25 MiB/file`) + Cloudflare R2 Custom Domain + CDN Cache. Core source code and AI weights use permissive commercial licenses (**MIT / Apache-2.0 / BSD / Zlib / IJG**). The optional lazy-loaded `.heic`/`.heif` fallback decoder (`libheif-js`, **LGPL-3.0**) is strictly isolated as an independent dynamic ES chunk (`dist/assets/libheif-bundle-*.js`), accompanied by full notices (`THIRD_PARTY_NOTICES.md`, `/THIRD_PARTY_NOTICES.txt`) and verbatim license texts (`/LICENSES/LGPL-3.0.txt`, `/LICENSES/GPL-3.0.txt`), verified automatically in `npm run verify:dist`.
- **Global SEO & Lightweight i18n**: Static English HTML (`<html lang="en">`, `<link rel="canonical">`, `og:url`, `og:image`, `<title>`, `<meta description>`, JSON-LD `WebApplication`) for search crawlers; Dark-First Studio UI using native system fonts, defaulting to English with an instant client-side Vietnamese dictionary switcher (`src/core/i18n.ts`).

## 2. Core Features (Completed M0–M5 + Security & Quality Hardening)

### F1. Hardware Capability Probe & Tier Transparency (`hardwareProbe.ts`, `HardwareStatusBadge.tsx`)
- Automatically classifies device hardware at startup (using per-tab unique probe filenames to avoid multi-tab OPFS lock collisions):
  - **Tier 1 (GPU Fast)**: Desktop + WebGPU + `shader-f16` + `maxStorageBufferBindingSize >= 128 MB` → `BiRefNet-lite` Mixed-FP16 (`1024px`), max edge `6000px`, gentle nudge for batches `> 100` images.
  - **Tier 2 (GPU Standard / Mobile)**: WebGPU without `shader-f16` or iOS/Android → `BiRefNet-lite`, max edge `4096px`, recommends `10–15` images/batch on Mobile.
  - **Tier 3 (CPU Fallback)**: No WebGPU adapter → WASM SIMD CPU (multi-threaded when `crossOriginIsolated === true`); defaults to **Fast** (`u2netp`, Apache-2.0) with optional manual **Sharp** (`BiRefNet-lite`), recommends `5–10` images/batch with runtime guidance.
  - **Low-Quota / Incognito**: OPFS unavailable or free storage `< 300 MB` → switches to **In-Memory Bounded Batch**, caching model weights in session RAM and auto-pausing every `10` images for chunk download.

### F2. Fault-Tolerant AI Model Manager (`modelManager.ts`, `modelConfig.ts`, `useModelLoader.ts`)
- Fetches versioned ONNX weights (`/v1/...onnx`) from the R2 Custom Domain configured via `VITE_MODEL_BASE_URL` with strict protocol validation (`https:` or `localhost`).
- Supports HTTP `Range: bytes=<offset>-` resume with `ETag`/`If-Range`, automatic `416`/corrupt `.part` recovery, byte ceiling guards, and **mandatory 64-hex `SHA-256` integrity verification in production** (enforced in both `verify:dist` and `modelManager.ts`), persisted in OPFS for `0 B` subsequent reloads.
- Self-hosts only the 2 actually used `onnxruntime-web@1.25.1` runtime files (`ort-wasm-simd-threaded.asyncify.mjs` & `.wasm`, `< 25 MiB`) under versioned `/ort/v<ver>/` (with `immutable` cache on `/ort/v*`, `must-revalidate` on `/ort/*`, and an optional `VITE_ORT_WASM_BASE_URL` R2 escape hatch if future upgrades exceed 25 MiB).
- Enforces R2 Cache Rule (1 year), exact-origin CORS (no `*`/`localhost`), `Vary: Origin`, `CORP: cross-origin`, and prefix-anchored `starts_with` WAF anti-hotlink protection.

### F3. Multi-Format Decoder & 2-Pass AI Inference (`src/workers/imageDecoder.ts`, `inference.worker.ts`)
- Holds original `File` references in a static `Map<itemId, File>` outside React state.
- **Decompression Bomb Defense & Peak RAM Discipline**:
  - Parses binary image headers (PNG IHDR/`eXIf`, JPEG SOF across large EXIF/ICC chunks, WebP VP8/L/X/`EXIF`, GIF LSD, OS/2 & Windows BMP, and bounded ISOBMFF `ispe`/`irot` boxes for AVIF/HEIC) and rejects inputs exceeding `64 MP` **before** allocating pixel buffers; rejects `.svg`/`.svgz` (MIME + extension + magic bytes) and CMYK JPEGs.
  - Standard images (JPG/PNG/WebP/AVIF): `inference.worker.ts` decodes from `File`, warps to `1024x1024`, and immediately calls `ImageBitmap.close()` before executing GPU inference; `optical.worker.ts` decodes independently at native resolution (preferring pure-Rust PNG decoding when no resize is needed, not animated, and no `eXIf` chunk exists).
  - `.heic`/`.heif`: dynamically imports WASM `libheif-js` inside the Worker only when native browser decoding is unavailable, decodes **once** (selecting `is_primary()` and freeing `heif_context_free` in `finally`), and transfers zero-copy via `Transferable` `ArrayBuffer`.
- Input normalization: EXIF orientation (`imageOrientation: 'from-image'`), sRGB (`premultiplyAlpha: 'none'`), `#808080` pre-composite for RGBA inputs with $\alpha_{final} = \min(\alpha_{in}, \alpha_{pred})$ (optional toggle), safe downscaling (`> 6000px` Desktop / `> 4096px` Mobile), first-frame extraction for animated images.
- **Pass 1 (Global Direct Warp)**: Direct bilinear warp (zero letterbox) to `1024x1024`, ImageNet normalization, logit `sigmoid`, and `NaN`/`Infinity` fuse that falls back to WASM SIMD (recycling the inference worker into multi-threaded WASM SIMD when mid-batch WebGPU instability occurs).
- **Pass 2 (Safe Crop-to-Subject)**: Activates only when Pass 1 bbox ($\alpha \ge 0.15$) covers `< 32%` area on images with max edge `> 1600px` and a single compact subject cluster; expands margins `>= 22%`, blends with `16px` cosine feathering, and discards Pass 2 if $IoU < 0.55$ against Pass 1.

### F4. Full-Resolution Dual-Engine Rust/WASM Optical Core (`matte-core-wasm`, `optical.worker.ts`)
- **`Auto (Smart)` Router (`pipeline.rs`, `solid_bg/auto_classifier.rs`)**: Analyzes border uniformity and shading (`border_profile.rs`) to select the optimal engine per image, with manual override (`Auto`, `Solid / Graphic BG`, `Photo / AI`) persisted safely in `mattingStorage.ts`:
  - **`POD & Logos` — Zero-Halo v4.1 + `AiToneShield` (`solid_bg/`)**: Full-resolution in-place Scanline Flood Fill (`flood_fill.rs`) + Chroma Guard + **`AiToneShield`** (`ai_shield.rs`: coarse-grid morphological opening + same-family whole-object promotion protecting dark subjects on `#000000` and white garments on `#FFFFFF`) + Dark-BG Thin Ink Crevice Guard + Voronoi medial-ridge seeding & unclamped ray-overshoot handling (`narrow_band.rs`, adaptive sparse/dense `BandCoreMap`) + 2-Color Core-Guided Unmixing (`B -> F_core`) + JPEG Gibbs dark-speck suppression (`~69 ms` at `3840×4352`).
  - **`Photo / AI`**: Upsamples mask to `(W, H)`, builds an `O(N)` trimap transition band (`trimap_band.rs`), runs **Trimap-Constrained Fast Guided Filter** (`f64` integral images, SIMD, `guided_filter.rs`), and executes **Single-Pass Multi-Level Blur-Fusion Foreground Decontamination** (`decontamination.rs`, studio-backdrop aware).
- Removes tiny isolated speckles (`< 12px`), computes `cleanAlphaBBox` ($\alpha \ge 12$), encodes straight-alpha `RGBA8` PNG (`png_encode.rs`) and size-bounded `.mask.lz4`, saves `/batch/<jobId>/<itemId>.base.png` + `.mask.lz4` to OPFS, and returns only a `<= 300px` thumbnail to React UI.

### F5. $O(1)$ RAM Batch Queue, Multi-Tab Locks, Incognito & Recovery (`opfsSession.ts`, `batchOrchestrator.ts`, `fileDrop.ts`)
- Supports multi-file/recursive folder drag-and-drop (depth/file/visited-entry capped, global window drop overlay) and Clipboard paste; sequential `Promise` queue with `batchGeneration` race protection, `document.title` progress, and live ETA after image 1.
- Flags `EMPTY_MASK_WARNING` ($\max(\alpha) < 0.05$) and `FULL_MASK_WARNING` ($\min(\alpha) > 0.95$) visibly on cards for manual review.
- **Incognito Mode (`In-Memory Bounded Batch`)**: Auto-pauses every `10` images with a *"Download Chunk & Continue"* CTA; never pulls OPFS-stored images into a RAM ZIP; retains `300px` thumbnails + *Downloaded* badges + `Map<itemId, File>` for post-download brush editing.
- Multi-tab safety via `navigator.locks` (`bg_job_<jobId>`, `ifAvailable: true` during GC/cleanup), strict `checkpoint.json` schema validation, `RecoveryBanner` for sessions `< 2 hours` old, and automatic cleanup of expired/completed sessions.
- Handles `WebGPU device.lost` cleanly without losing OPFS-persisted items.

### F6. Instant E-Commerce Export Presets, Single-File Bypass & Disk-Streamed ZIP (`ExportPresetToolbar.tsx`, `crop_export.rs`, `zipExporter.ts`)
- Re-exports directly from saved `.base.png` + `cleanAlphaBBox` (zero AI re-runs, checked arithmetic, `64 MP` output cap): **Auto-Trim**, **Padding** (`0%`–`15%`), **Aspect Ratio** (`Original`, `1:1`, `4:5`), **Background** (`Transparent`, `White`, `Black`, `Custom`), and **Format** (`PNG` via `png` or `JPG` via pure-Rust `jpeg-encoder` + quality slider).
- Single completed image downloads directly as `.png`/`.jpg` without wrapping in `.zip`.
- Multi-image ZIP export sanitizes filenames (blocking Zip Slip, control/BiDi characters, OS-reserved names, UTF-8 byte overflows), auto-deduplicates with `-2`/`-3`, and streams `client-zip` (`STORE`) into OPFS `export.zip` via `FileSystemSyncAccessHandle` before triggering download via `getFile()`.

### F7. Edge Inspection, `< 50ms` Dirty-ROI Brush & Accessibility (`CompareViewport.tsx`, `BrushRefineModal.tsx`, `brush_refine.rs`)
- `CompareViewport`: Smooth zoom/pan, Before/After divider, inspection backdrops (`Checker`, `Black`, `White`, `Neon Halo Check`), inline cutout mode re-cut (`Auto` / `Solid BG` / `Photo AI`), and Worker-decoded original preview for `.heic`/animated/oversized inputs.
- `BrushRefineModal`: Loads original pixels via off-React `brushBufferStore` (React 19 StrictMode safe) and `.mask.lz4` from OPFS; **Keep**, **Erase**, and **Smart Edge** tools (runs Guided Filter + Decontamination strictly inside Dirty ROI + `24px` margin with bounded undo stack), saving back to OPFS.
- Dark-First Studio UI with WCAG AA contrast, `useFocusTrap` + `inert` background locking, `StudioErrorBoundary`, and unsaved-work guards (`beforeunload`, destructive confirmations).

## 3. Delivery Milestones & Verification Status

| Milestone | Status | Delivered Scope & Acceptance Gates |
|---|---|---|
| **M0: Infrastructure, Models & Scaffold** | **Completed** | Vite 7 + React 19 + TS + Tailwind v4 + Biome + Vitest + `@cloudflare/vite-plugin`, Rust `matte-core-wasm` (`+simd128` under `[target.wasm32-unknown-unknown]`), `BiRefNet-lite` Mixed-FP16 + `u2netp` on R2 Custom Domain, `_headers`, `.assetsignore`, Cache Rule, CORS/CORP, `starts_with` WAF, versioned `/ort/v<ver>/`. |
| **M1: Hardware Probe, Model Manager & 2-Pass AI** | **Completed** | `i18n.ts`, `hardwareProbe.ts`, `modelConfig.ts`, `modelManager.ts`, `useModelLoader.ts`, `imageDecoder.ts`, `inference.worker.ts`, `HardwareStatusBadge.tsx` — OPFS `0 B` reload, `Range`/`ETag` resume, mandatory prod `SHA-256`, Direct Warp + Safe Pass 2 + NaN guard. |
| **M2: Dual-Engine Rust/WASM Optical Core** | **Completed** | `pipeline.rs`, `solid_bg/*` (Zero-Halo v4.1 + `AiToneShield` + botanical/ink-crevice preservation `< 80 ms` at 4K), `trimap_band.rs`, `guided_filter.rs`, `decontamination.rs`, `png_encode.rs`, `crop_export.rs`, `optical.worker.ts` + WASM32 Golden & Bounded Heap Gate. |
| **M3: $O(1)$ RAM Batch Queue, Locks & ZIP** | **Completed** | `opfsSession.ts`, `batchOrchestrator.ts`, `zipExporter.ts`, `fileDrop.ts`, `BatchDropzone.tsx`, `BatchQueueGrid.tsx`, `RecoveryBanner.tsx` — flat-RAM large batches, multi-tab locks, Incognito 10-image chunks, self-healing Workers & `device.lost`. |
| **M4: `< 50ms` Brush & E-Commerce Presets** | **Completed** | `CompareViewport.tsx`, `BrushRefineModal.tsx`, `brush_refine.rs`, `ExportPresetToolbar.tsx` — Dirty-ROI `< 50ms`, Worker preview for `.heic`/4K+, Auto-Trim, Padding, `1:1`/`4:5`, custom BG fill, pure-Rust PNG/JPG export. |
| **M5: SEO, Compliance, Security & Public Readiness** | **Completed** | Static EN SEO (`canonical`, `og:url`, `og:image`, JSON-LD `WebApplication`, `robots.txt`, `sitemap.xml`, `VITE_SITE_URL`), client-side VI switch, zero-CDN system fonts, pinned CSP `connect-src`, HSTS + global `CORP`, bundled `/LICENSES/{LGPL,GPL}-3.0.txt` + IJG/transitive notices, SHA-pinned CI/CD, `SECURITY.md`, Dependabot, and community templates. |
