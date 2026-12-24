---
trigger: always_on
description: Coding conventions, file boundaries, worker status/error code contracts, i18n rules, and UI design tokens for Batch Background Remover.
---

# Project Conventions

## 1. Naming Conventions
- **React Components**: `PascalCase.tsx` (`BatchQueueGrid.tsx`, `CompareViewport.tsx`); one primary component per file.
- **Core TS Modules**: `camelCase.ts` (`hardwareProbe.ts`, `opfsSession.ts`, `i18n.ts`); functions/variables `camelCase`; constants `UPPER_SNAKE_CASE`; types/interfaces `PascalCase` (no `I` prefix).
- **Web Workers**: `<domain>.worker.ts` (`inference.worker.ts`, `optical.worker.ts`); internal Worker helpers live in `src/workers/` (`imageDecoder.ts`, `inferenceMath.ts`).
- **Rust (`crates/matte-core-wasm`)**: files and functions `snake_case` (`trimap_band.rs`, `refine_dirty_roi`); structs/enums `PascalCase`; JS exports via `#[wasm_bindgen]`.
- **Fixed OPFS Paths**:
  - Straight-alpha base cutout: `/batch/<jobId>/<itemId>.base.png`
  - Fast single-channel LZ4 mask: `/batch/<jobId>/<itemId>.mask.lz4`
  - Session recovery checkpoint: `/batch/<jobId>/checkpoint.json`
  - Disk-streamed temporary ZIP: `/batch/<jobId>/export.zip`
  - Session Web Lock: `bg_job_<jobId>`
- **Export Filenames**: Always replace extension to match export format (`.png` / `.jpg`); deduplicate colliding names in ZIP archives with `-2`, `-3` (`IMG_0001.png`, `IMG_0001-2.png`). When exactly `1` image completes, download `.png`/`.jpg` directly instead of wrapping in `.zip`.
- **Model & Runtime R2 Paths**:
  - Model CDN path: `/v<major>/<model-slug>-<sha8>.onnx` (configured via `VITE_MODEL_BASE_URL`).
  - Optional ORT `.wasm` R2 escape hatch (only if a future `.wasm` exceeds `25 MiB`): `/ort/v<x.y.z>/<filename>.wasm`.

## 2. File Structure & Architectural Boundaries
- `src/components/`: Pure presentation UI, lightweight view state, and calls into `src/core/`. Never import `onnxruntime-web`, WASM core, `imageDecoder.ts`, or OPFS handles directly inside components.
- `src/core/`: Batch lifecycle, hardware probing, off-React `Map<itemId, File>`, OPFS + `navigator.locks`, ZIP streaming, and static `i18n.ts` dictionary.
- `src/workers/`: All large image decoding (`imageDecoder.ts`), ONNX sessions, Rust/WASM calls, and `FileSystemSyncAccessHandle` I/O. Every Worker message must be a TypeScript discriminated union transferring `ArrayBuffer`s via `Transferable` and emitting **only typed constant codes (`code`)**, never display prose.
- `crates/matte-core-wasm/src/`: Each module owns a single optical/encoding responsibility; `lib.rs` remains a thin binding layer without algorithmic logic. `.cargo/config.toml` applies `+simd128` strictly to `[target.wasm32-unknown-unknown]`.
- `public/`: Holds `_headers` (COOP/COEP/CORP/CSP/HSTS), `.assetsignore`, `favicon.svg`, `og-cover.png`, `robots.txt`, `sitemap.xml`, `THIRD_PARTY_NOTICES.txt`, and `LICENSES/{LGPL,GPL}-3.0.txt`. Zero external font CDNs (uses native system font stack).

## 3. UI Localization (i18n) & SEO
- **Static English HTML**: Keep `<html lang="en">`, `<title>`, `<meta name="description">`, Open Graph / Twitter metadata, and JSON-LD `WebApplication` in English for Global SEO.
- **Client-Side Switcher (`src/core/i18n.ts`)**: Lightweight static dictionary (`en` default, `vi` secondary; no heavy i18n runtime). Read `localStorage` inside `try/catch` (Incognito-safe), then fall back to `navigator.language`.
- **Worker Code Mapping**: Every `WorkerStatusCode` (`HEIC_DECODING`, `PASS2_REFINING`, `OPTICAL_MATTING`, etc.) and `BatchErrorCode` is localized centrally in UI via `t(code)`.

## 4. Error Handling & Resource Governance
- **Standardized Error Codes (`BatchErrorCode`)**:
  - Per-item (isolated, never halts batch): `DECODE_CMYK`, `DECODE_CORRUPT`, `DECODE_HEIC_FAILED`, `UNSUPPORTED_SVG`, `INFERENCE_FAILED`, `OPTICAL_FAILED`.
  - Quality warnings (amber *Manual review needed* flag, never silent): `EMPTY_MASK_WARNING` (`max(alpha) < 0.05`), `FULL_MASK_WARNING` (`min(alpha) > 0.95`), `ANIMATED_FIRST_FRAME_EXTRACTED`, `DOWNSCALED_LARGE_IMAGE`.
  - Session/infrastructure: `QUOTA_EXCEEDED`, `WEBGPU_DEVICE_LOST`, `MODEL_NAN_DETECTED`, `MODEL_DOWNLOAD_FAILED`.
- **Mandatory `try ... finally` Cleanup**: Every `ImageBitmap.close()`, `ort.Tensor.dispose()`, `FileSystemSyncAccessHandle.close()`, and `URL.revokeObjectURL()` must live in `finally`.
- **Automatic Fallback Strategies**:
  - On `QuotaExceededError` or `< 300 MB` free storage (Incognito) → switch to `In-Memory Bounded Batch`, auto-pausing every `10` images for user chunk download before flushing output buffers while preserving `300px` thumbnails + *Downloaded* badge + `Map<itemId, File>` for brush editing.
  - On first-image `NaN`/`Infinity` → dispose faulty WebGPU session and fall back to FP32 or WASM SIMD.
  - On `WebGPU device.lost` → preserve OPFS-saved items and display immediate download or GPU reinit actions.
  - On model download drop → resume via HTTP `Range: bytes=<offset>-` up to 3 times before returning `MODEL_DOWNLOAD_FAILED`.
- **No empty `catch` blocks**: Map every caught exception to a typed `BatchErrorCode` with `[module][itemId]` logging.

## 5. Dark-First Studio UI Tokens
Designed to prevent glare when inspecting white garments/hair edges while meeting WCAG AA contrast:

| Token Group | CSS Variable | Value | Usage |
|---|---|---|---|
| **Surface** | `--bg-canvas` | `#0B0D12` | Primary page canvas |
| **Surface** | `--bg-surface` | `#131720` | Cards, dropzone, toolbar |
| **Surface** | `--bg-elevated` | `#1B2130` | Brush modal, popovers, hover |
| **Border** | `--border-subtle` | `#262E40` | Dividers, card frames |
| **Text** | `--text-primary` | `#F3F5F8` | Headings, primary labels |
| **Text** | `--text-secondary` | `#9AA4B8` | Dimensions, ETA, secondary captions |
| **Action** | `--accent-primary` | `#3B82F6` | Primary CTAs, progress bar |
| **Status** | `--status-ok` | `#10B981` | Tier 1 GPU Fast, completed items |
| **Status** | `--status-warn` | `#F59E0B` | Tier 2/3, Incognito, manual review flag |
| **Status** | `--status-error` | `#EF4444` | Corrupt/CMYK file, `WebGPU device.lost` |
| **Inspect BG** | `--inspect-checker-a` / `-b` | `#1E222B` / `#2A303D` | Default `12px` checkerboard in `CompareViewport` |
| **Inspect BG** | `--inspect-black` / `-white` / `-neon` | `#000000` / `#FFFFFF` / `#00FF66` | Halo & alpha-dust inspection backdrops |
| **Brush** | `--brush-keep` / `-erase` / `-edge` | `#10B9818C` / `#EF44448C` / `#3B82F68C` | Keep / Erase / Smart Edge stroke overlays |

- **Typography & Sizing**: Use the native system sans font stack for prose and monospace for ETA, pixel dimensions, and byte sizes. Thumbnails in `BatchQueueGrid` never exceed `300px`. Every interactive button must enforce `min-h-[36px]` and an explicit `aria-label`.
