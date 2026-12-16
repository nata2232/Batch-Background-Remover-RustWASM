# Batch Background Remover (WebGPU + Rust/WASM)

100% client-side, zero-upload batch background remover powered by **WebGPU AI (`BiRefNet-lite` Mixed-FP16)** and a **Rust/WASM (`+simd128`)** full-resolution optical matting & encoding engine. Designed to operate at **\$0/month** on Cloudflare Workers Static Assets + Cloudflare R2 CDN Cache.

## Highlights

- **100% Local Privacy**: Images never leave the user's browser. All decoding, AI segmentation, full-resolution optical matting, brush refinement, and ZIP archiving execute strictly in Dedicated Web Workers.
- **Smart Auto Matting Engine (`Auto (Smart)`)**:
  - **`POD & Logos` (Zero-Halo v4.1)**: In-place full-resolution Scanline Flood Fill + Chroma Guard + strict AI interior hole consensus + 2-Color Core-Guided Unmixing (`B -> F_core`) + JPEG Gibbs dark-speck suppression (`~65 ms` at `3840×4352`).
  - **`Photo / AI`**: Trimap-Constrained O(N) Fast Guided Filter + Multi-Level Blur-Fusion Foreground Decontamination + Speckle Filtering + Studio Edge Defringe.
- **Bounded $O(1)$ RAM per Batch**:
  - In-place Rust RGBA buffers, pure-Rust lossless PNG input/output (`png` crate) and pure-Rust JPG export (`jpeg-encoder`), OPFS `FileSystemSyncAccessHandle` persistence, `navigator.locks` multi-tab protection, disk-streamed `client-zip` (`STORE`), and automatic `optical.worker` recycling to reclaim monotonic WASM linear memory.
  - Self-healing Worker bridges (auto-respawn on crash, timeout, or WASM trap) and WebGPU `device.lost` recovery.
- **Interactive Inspection & Editing**: Zoomable Before/After `CompareViewport` (Checker / Black / White / Neon Halo Check), sub-50ms Dirty-ROI `BrushRefineModal` (`Keep` / `Erase` / `Smart Edge`), and instant batch E-Commerce export presets (`Auto-Trim`, `Padding`, `1:1`, `4:5`, `PNG` / `JPG`).

## Architecture

```text
crates/matte-core-wasm/src/
├── lib.rs              # Thin #[wasm_bindgen] exports
├── pipeline.rs         # In-place full-resolution matting orchestrator
├── solid_bg/           # Modular Zero-Halo & Auto classifier (border_profile, auto_classifier, flood_fill, narrow_band)
├── trimap_band.rs      # O(N) trimap band & LZ4 mask compression
├── guided_filter.rs    # Trimap-constrained O(N) Fast Guided Filter
├── decontamination.rs  # Clamped Multi-Level Blur-Fusion Decontamination
├── brush_refine.rs     # Sub-50ms Dirty-ROI brush session with undo
├── crop_export.rs      # Speckle-filtered BBox, Auto-Trim, aspect ratios, pure-Rust JPG
└── png_encode.rs       # Straight-alpha PNG encoder & lossless PNG input decoder

src/
├── workers/            # inference.worker.ts (ORT WebGPU/WASM), optical.worker.ts (WASM + OPFS), imageDecoder.ts
├── core/               # batchOrchestrator, opticalBridge, inferenceBridge, modelManager, opfsSession, zipExporter, i18n
├── hooks/              # useModelLoader
└── components/         # Dark-First Studio React 19 UI (EN default + client-side VI switch)
```

## Development & Verification Commands

```bash
# Build Rust/WASM SIMD package (+simd128 scoped to wasm32-unknown-unknown)
npm run build:wasm

# Local dev server (serves COOP/COEP + self-hosted /ort/ runtime)
npm run dev

# Static & unit checks
cargo clippy --manifest-path crates/matte-core-wasm/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path crates/matte-core-wasm/Cargo.toml
npx tsc --noEmit
npm run lint
npm run test

# Full production build + 25 MiB Cloudflare asset check + WASM32 golden/heap gate
npm run build
npm run test:golden
npm run deploy:dry-run
```

## Configuration

Copy `.env.example` to `.env.local` and configure your Cloudflare R2 Custom Domain & SHA-256 model digests (`VITE_MODEL_BASE_URL`, `VITE_BIREFNET_MODEL_PATH`, `VITE_BIREFNET_MODEL_SHA256`, `VITE_FALLBACK_MODEL_PATH`, `VITE_FALLBACK_MODEL_SHA256`). See `docs/R2_SETUP.md` and `docs/CICD_SETUP.md`.

## License & Third-Party Notices

- **Application Core & Rust/WASM Engine**: **MIT License** (see [`LICENSE`](./LICENSE)).
- **AI Models**: `BiRefNet-lite` (**MIT**), `u2netp` (**Apache-2.0**).
- **Optional HEIC Fallback (`libheif-js`)**: **LGPL-3.0**, isolated as a lazy-loaded dynamic ES chunk (`dist/assets/libheif-bundle-*.js`, loaded only when a browser lacks native HEIC decoding). See [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md) and `/THIRD_PARTY_NOTICES.txt` for full license notices, upstream source links, and relinking information.
