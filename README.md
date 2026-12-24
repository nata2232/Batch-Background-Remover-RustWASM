<div align="center">

# Batch Background Remover (WebGPU + Rust/WASM)

**100% client-side, zero-upload 4K batch background remover powered by WebGPU AI (`BiRefNet-lite` Mixed-FP16) and a zero-`unsafe` Rust/WASM (`+simd128`) optical matting & encoding engine.**

[![CI/CD](https://github.com/nata2232/Batch-Background-Remover-RustWASM/actions/workflows/ci-cd.yml/badge.svg)](https://github.com/nata2232/Batch-Background-Remover-RustWASM/actions/workflows/ci-cd.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-3B82F6.svg)](./LICENSE)
[![Rust/WASM SIMD](https://img.shields.io/badge/Rust%2FWASM-%2Bsimd128-F59E0B.svg)](./crates/matte-core-wasm)
[![Zero Uploads](https://img.shields.io/badge/Privacy-100%25%20On--Device-10B981.svg)](#highlights)

[**Launch Live App →**](https://batch-background-remover.clouds-workers.workers.dev/) · [Architecture](#architecture) · [Quick Start](#quick-start) · [Self-Hosting (R2 + CI/CD)](#self-hosting--configuration) · [Security Policy](./SECURITY.md)

</div>

---

## Studio Preview

<p align="center">
  <img src="./docs/assets/studio-workspace.png" alt="Dark-First Studio Workspace showing dual-engine Auto Smart routing and batch export presets" width="100%" />
</p>

| Before / After Edge Inspection (`CompareViewport`) | Local `< 50ms` Dirty-ROI Brush Refine (`BrushRefineModal`) |
| :---: | :---: |
| <img src="./docs/assets/studio-compare.png" alt="CompareViewport Before/After slider on checkerboard backdrop" width="100%" /> | <img src="./docs/assets/studio-brush.png" alt="BrushRefineModal Keep, Erase, and Smart Edge local refinement" width="100%" /> |

---

## Highlights

- **100% Local Privacy & Hardened Web Security**
  - Images never leave your device. Decoding, WebGPU/WASM AI segmentation, full-resolution optical matting, brush refinement, and ZIP archiving execute strictly inside Dedicated Web Workers and local OPFS.
  - Production builds pin `Content-Security-Policy` `connect-src` strictly to `'self'` + `VITE_MODEL_BASE_URL`, enforce `HSTS`, global `Cross-Origin-Resource-Policy: same-origin`, `COOP`/`COEP` cross-origin isolation, zero third-party font/analytics beacons, and mandatory 64-hex `SHA-256` model integrity verification.
  - Self-hosted versioned ONNX Runtime Web assets (`/ort/v<ver>/`, `ort-wasm-simd-threaded.asyncify.{mjs,wasm}`) with immutable caching on `/ort/v*` and `must-revalidate` on `/ort/*`, designed to run at **$0/month** on Cloudflare Workers Static Assets + Cloudflare R2 CDN Cache.

- **Dual-Engine `Auto (Smart)` Matting**
  - **`POD & Logos` (Zero-Halo v4.1 + `AiToneShield`)**: Full-resolution in-place Scanline Flood Fill + Chroma Guard + `AiToneShield` (protects same-tone subjects such as dark subjects on `#000000` or white garments on `#FFFFFF`) + Voronoi medial-ridge seeding for thin stems/foliage + strict dark-BG ink-crevice guard + 2-Color Core-Guided Unmixing (`B -> F_core`) + JPEG Gibbs ringing suppression (`~69 ms` at `3840×4352` in release benchmarks).
  - **`Photo / AI`**: Trimap-constrained `O(N)` Fast Guided Filter (`f64` box mean, SIMD) + single-pass Clamped Multi-Level Blur-Fusion Foreground Decontamination (studio backdrop aware) + Speckle Filtering.

- **Flat `O(1)` RAM per Batch (50–100+ 4K Images)**
  - Zero-`unsafe` Rust/WASM core (`crates/matte-core-wasm`) with checked arithmetic, `64 MP` input/output caps, bounded LZ4 mask decompression, in-place RGBA buffers, pure-Rust straight-alpha PNG (`png`) and JPG (`jpeg-encoder`) encoders (never via Canvas 2D), OPFS `FileSystemSyncAccessHandle` persistence, `navigator.locks` multi-tab coordination, disk-streamed `client-zip` (`STORE`), and automatic `optical.worker` recycling.
  - Self-healing Worker bridges (auto-respawn on crash, timeout, or WASM trap), Incognito 10-image bounded chunks, and WebGPU `device.lost` recovery.

- **Interactive Studio Inspection & E-Commerce Export**
  - Dark-First Studio React 19 UI (English default + client-side Vietnamese switch) with WCAG AA contrast, focus-trapped modals, `StudioErrorBoundary`, zoomable Before/After `CompareViewport` (`Checker` / `Black` / `White` / `Neon Halo Check`), sub-50ms Dirty-ROI `BrushRefineModal` (`Keep` / `Erase` / `Smart Edge`), and instant batch E-Commerce presets (`Auto-Trim`, `Padding`, `1:1`, `4:5`, Transparent / White / Black / Custom BG, `PNG` / `JPG` quality — zero AI re-runs).

---

## Quick Start

### Prerequisites

- **Node.js** `24+` (with `npm`)
- **Rust** stable toolchain + WebAssembly target:
  ```bash
  rustup target add wasm32-unknown-unknown
  rustup component add clippy
  ```
- **`wasm-pack`** and **`wasm-opt`** (from Binaryen):
  ```bash
  cargo install wasm-pack
  ```

### Local Development

```bash
# 1. Clone and install dependencies
git clone https://github.com/nata2232/Batch-Background-Remover-RustWASM.git
cd Batch-Background-Remover-RustWASM
npm ci

# 2. Configure model URLs & SHA-256 digests (see docs/R2_SETUP.md to export/host models)
cp .env.example .env.local

# 3. Build Rust/WASM SIMD core (+simd128 scoped to wasm32-unknown-unknown)
npm run build:wasm

# 4. Prepare self-hosted versioned ORT runtime in public/ort/v<ver>/ and start dev server
npm run dev
```

### Verification & Test Suite

```bash
# Rust lint & host unit/golden tests
cargo clippy --locked --manifest-path crates/matte-core-wasm/Cargo.toml --all-targets -- -D warnings
cargo test --locked --manifest-path crates/matte-core-wasm/Cargo.toml

# 4K (3840x4352) Zero-Halo release benchmark (< 80ms target)
cargo test --locked --manifest-path crates/matte-core-wasm/Cargo.toml --release bench_4k_3840x4352_zero_halo_solid_bg_under_80ms -- --ignored --nocapture

# Frontend security audit, typecheck, Biome lint, and Vitest unit tests
npm audit --omit=dev --audit-level=high
npm run typecheck
npm run lint
npm run test

# Full production build + 25 MiB / LGPL-3.0 / SHA-256 / pinned-CSP check + WASM32 heap gate
npm run build
npm run test:golden
npm run deploy:dry-run
```

---

## Architecture

```text
crates/matte-core-wasm/src/
├── lib.rs              # Thin #[wasm_bindgen] exports & memory views
├── pipeline.rs         # In-place full-resolution matting orchestrator (Auto / Solid / Photo)
├── solid_bg/           # Modular Zero-Halo v4.1 engine:
│   ├── ai_shield.rs    #   Coarse-grid opening & same-tone whole-object AI core shield
│   ├── auto_classifier.rs # < 1ms 128x128 Auto router (POD/Solid vs Photo/AI)
│   ├── border_profile.rs  # 4-edge symmetry/vignette probe & algebraic unmix context
│   ├── flood_fill.rs   #   Scanline flood fill (const-generic guards) & dark ink-crevice holes
│   └── narrow_band.rs  #   Narrow-band BFS, BandCoreMap, Voronoi ridge & 2-color unmixing
├── trimap_band.rs      # O(N) trimap band & bounded LZ4 mask codec
├── guided_filter.rs    # Trimap-constrained O(N) Fast Guided Filter (f64 box mean, SIMD)
├── decontamination.rs  # Single-pass Clamped Multi-Level Blur-Fusion Decontamination
├── brush_refine.rs     # Sub-50ms Dirty-ROI brush session with bounded undo
├── crop_export.rs      # Checked-math BBox, Auto-Trim, aspect ratios, pure-Rust JPG
└── png_encode.rs       # Straight-alpha PNG encoder & lossless PNG input decoder

src/
├── workers/            # inference.worker.ts (ORT WebGPU/WASM), optical.worker.ts (WASM + OPFS),
│                       # imageDecoder.ts (header bomb guard + lazy HEIC), inferenceMath.ts
├── core/               # batchOrchestrator, opticalBridge, inferenceBridge, modelConfig,
│                       # modelManager, opfsSession, zipExporter, fileDrop, brushBufferStore,
│                       # mattingStorage, i18n
├── hooks/              # useModelLoader, useFocusTrap
└── components/         # Dark-First Studio React 19 UI + StudioErrorBoundary

public/
├── _headers            # COOP/COEP, global CORP, HSTS, strict CSP (pinned on build), /ort/v* immutable
├── .assetsignore       # Excludes **/.gitkeep, wrangler.json, .dev.vars from deployed assets
├── og-cover.png        # 1200x630 Open Graph / social preview card
├── LICENSES/           # Verbatim GNU LGPL-3.0.txt & GPL-3.0.txt (LGPL-3.0 §4(b))
├── THIRD_PARTY_NOTICES.txt
├── robots.txt          # Absolute Sitemap URL (auto-rewritten when VITE_SITE_URL is set)
└── sitemap.xml
```

---

## Self-Hosting & Configuration

Copy `.env.example` to `.env.local` and configure:
- `VITE_SITE_URL` *(optional)*: Custom site origin (rewrites `canonical`, `og:url`, `og:image`, `robots.txt`, and `sitemap.xml` automatically during `vite build`).
- `VITE_MODEL_BASE_URL`: Cloudflare R2 Custom Domain hosting versioned ONNX models.
- `VITE_BIREFNET_MODEL_PATH` & `VITE_BIREFNET_MODEL_SHA256` (mandatory 64-char hex digest in production).
- `VITE_FALLBACK_MODEL_PATH` & `VITE_FALLBACK_MODEL_SHA256` (`u2netp` CPU fallback).
- `VITE_ORT_WASM_BASE_URL` *(optional escape hatch)*: Only needed if a future `onnxruntime-web` `.wasm` binary exceeds Cloudflare's 25 MiB static asset cap.

Step-by-step deployment guides:
- **[Cloudflare R2 Model Hosting, CORS/CORP & WAF Setup](./docs/R2_SETUP.md)**
- **[GitHub Actions CI/CD & Cloudflare Workers Setup](./docs/CICD_SETUP.md)**
- **[Product Requirements & Technical Architecture (PRD)](./docs/PRD.md)**

---

## Security & Contributing

- **Security**: Found a security issue? Please report it privately via GitHub Security Advisories — see **[SECURITY.md](./SECURITY.md)**.
- **Contributing**: Pull requests are welcome! Please read **[CONTRIBUTING.md](./CONTRIBUTING.md)** for coding standards, architecture guardrails, and verification gates.

---

## License & Third-Party Notices

- **Application Core & Rust/WASM Engine**: **MIT License** (see [`LICENSE`](./LICENSE)).
- **AI Models**: `BiRefNet-lite` (**MIT**), `u2netp` (**Apache-2.0**).
- **Pure-Rust JPEG Encoder**: `jpeg-encoder` (**`(MIT OR Apache-2.0) AND IJG`**) — *"this software is based in part on the work of the Independent JPEG Group."*
- **Optional HEIC Fallback (`libheif-js`)**: **LGPL-3.0**, isolated as a lazy-loaded dynamic ES chunk (`dist/assets/libheif-bundle-*.js`, verified absent from `dist/assets/index-*.js` by `npm run verify:dist`, loaded only when a browser lacks native HEIC decoding). See [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md), `/THIRD_PARTY_NOTICES.txt`, `/LICENSES/LGPL-3.0.txt`, and `/LICENSES/GPL-3.0.txt` for full license texts, transitive dependency notices, upstream source links, and relinking instructions.
