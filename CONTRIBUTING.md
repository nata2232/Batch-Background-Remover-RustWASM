# Contributing to Batch Background Remover

Thank you for your interest in contributing! This project prioritizes **100% client-side privacy**, **flat `O(1)` batch memory**, **zero-`unsafe` Rust/WASM**, and **commercial license cleanliness**.

## Development Environment

1. Install **Node.js 24+**, **Rust stable** (`rustup target add wasm32-unknown-unknown && rustup component add clippy`), **`wasm-pack`**, and **`wasm-opt`**.
2. Clone the repository and install npm dependencies:
   ```bash
   npm ci
   npm run build:wasm
   npm run dev
   ```

## Architectural Rules

Please respect these strict boundaries when opening a pull request:
- **No heavy work on the Main Thread**: Large image decoding (`src/workers/imageDecoder.ts`), ONNX inference (`src/workers/inference.worker.ts`), and optical matting (`src/workers/optical.worker.ts`) must stay inside Dedicated Web Workers using `Transferable` `ArrayBuffer`s or `MessageChannel`.
- **No million-pixel JS/TS loops**: All pixel-level matting, unmixing, morphology, brush ROI refinement, and final straight-alpha PNG/JPG encoding must be written in Rust (`crates/matte-core-wasm/src/`) with **zero `unsafe`** blocks.
- **No Canvas 2D final export**: Final PNG/JPG bytes must be encoded directly in Rust (`png` / `jpeg-encoder`) to preserve straight-alpha decontaminated RGB.
- **No RAM-buffered ZIPs**: Multi-image ZIP exports must stream `client-zip` (`STORE`) to OPFS `FileSystemSyncAccessHandle` (except Incognito bounded 10-image chunks).
- **Scoped SIMD flags**: Keep `rustflags = ["-C", "target-feature=+simd128"]` strictly under `[target.wasm32-unknown-unknown]` in `crates/matte-core-wasm/.cargo/config.toml` so host CPU tests pass on x86_64/ARM64.
- **Typed Worker codes only**: Workers must emit typed status/error codes (`WorkerStatusCode` / `BatchErrorCode`), never user-facing display strings; add localized strings for both `en` and `vi` in `src/core/i18n.ts`.
- **Rust 1.100+ clippy compatibility**: Use `slice::as_chunks::<N>()` / `as_chunks_mut::<N>()` instead of `chunks_exact(N)` / `chunks_exact_mut(N)` for constant chunk sizes.
- **Commercial license safety**: Do not add copyleft dependencies into the core app or Rust crate. Only MIT / Apache-2.0 / BSD / Zlib / IJG dependencies are permitted in core (`libheif-js` LGPL-3.0 must remain strictly isolated as a lazy Worker dynamic chunk).

## Commit Convention

Use [Conventional Commits](https://www.conventionalcommits.org/):
- `feat(wasm): ...` / `feat(ui): ...`
- `fix(core): ...` / `fix(wasm): ...`
- `docs: ...`, `ci: ...`, `chore: ...`, `test: ...`

## Required Verification Before Opening a PR

All of the following checks must pass with zero warnings:

```bash
cargo clippy --locked --manifest-path crates/matte-core-wasm/Cargo.toml --all-targets -- -D warnings
cargo test --locked --manifest-path crates/matte-core-wasm/Cargo.toml
npm run lint
npm run test
npm run build
npm run test:golden
npm run deploy:dry-run
```

If you modify `crates/matte-core-wasm/src/solid_bg/`, also run the 4K release benchmark and verify it stays `< 80 ms`:

```bash
cargo test --locked --manifest-path crates/matte-core-wasm/Cargo.toml --release bench_4k_3840x4352_zero_halo_solid_bg_under_80ms -- --ignored --nocapture
```
