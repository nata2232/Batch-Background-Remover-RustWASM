---
name: build-feature
description: >-
  Execute the 4-step feature delivery workflow (Spec -> Code -> Error Check ->
  Browser Automation Verification) for Batch Background Remover. Use when
  implementing any Milestone task, UI component, Web Worker pipeline module,
  or Rust/WASM optical operator in this repository.
---

# Build Feature Workflow

Follow this 4-step checklist for every feature or milestone task. Do not skip any step.

```text
Task Progress:
- [ ] Step 1: Read specs & lock plan
- [ ] Step 2: Implement code respecting architectural boundaries
- [ ] Step 3: Run static analysis, unit tests, golden gate & production build
- [ ] Step 4: Verify live via Browser Automation (+ real WebGPU checklist when applicable)
```

## Step 1: Read Specs & Lock Plan
1. Read `AGENTS.md`, `.agents/rules/conventions.md`, and the relevant section in `docs/PRD.md`.
2. Read all existing source files within the change scope (Main Thread, Worker protocol, Rust crate).
3. Draft a concise plan covering:
   - Files to create/modify.
   - Data contracts (`Transferable` `ArrayBuffer` / `MessageChannel`, Worker status codes, OPFS paths, or `#[wasm_bindgen]` signatures).
   - Edge cases and acceptance criteria (AC) to prove.

## Step 2: Implement Code
1. Respect strict layer boundaries:
   - Large decoding, inference, and optical execution in `src/workers/` (`imageDecoder.ts`, `inference.worker.ts`, `optical.worker.ts`).
   - Orchestration, OPFS/Locks, i18n, and ZIP streaming in `src/core/`.
   - Pixel processing, straight-alpha PNG (`png`), and pure-Rust JPG (`jpeg-encoder`) in `crates/matte-core-wasm/src/`.
   - Lightweight presentation UI in `src/components/` (`<= 300px` thumbnails only, Dark-First Studio tokens).
2. Enforce all `AGENTS.md` guardrails:
   - Workers emit typed codes (`code`) only, never UI display text.
   - Standard formats decode independently across the two Workers (close `ImageBitmap` before GPU execution); `.heic` decodes once and transfers via `MessageChannel`.
   - Wrap every `ImageBitmap.close()`, `ort.Tensor.dispose()`, `SyncAccessHandle.close()`, and `URL.revokeObjectURL()` in `try ... finally`.
   - Isolate per-image failures with `BatchErrorCode` so batches never stall.

## Step 3: Error Checks (Static, Unit, Golden & Build Gate)
Run all checks relevant to your changes; fix every reported issue before re-running until 100% green:

1. **Rust/WASM (`crates/matte-core-wasm/`)**:
   - Confirm `crates/matte-core-wasm/.cargo/config.toml` scopes `+simd128` strictly to `[target.wasm32-unknown-unknown]`.
   - `cargo clippy --locked --manifest-path crates/matte-core-wasm/Cargo.toml --all-targets -- -D warnings`
   - `cargo test --locked --manifest-path crates/matte-core-wasm/Cargo.toml`
   - `npm run build:wasm`
2. **Frontend / TypeScript (`src/`)**:
   - `npm run typecheck` (`tsc --noEmit`)
   - `npm run lint` (`biome check .`)
   - `npm run test` (`vitest run`)
   - `npm run build`
   - `npm run test:golden`
   - `npm run deploy:dry-run`
3. **Deployment Guardrails**:
   - Verify all `dist/` files are `< 25 MiB`, only the 2 versioned ORT `asyncify` files are copied, LGPL-3.0 isolation & notices pass, no large pixel loops exist in JS/TS, no Canvas 2D final export is used, no RAM-buffered ZIP blob is created, and no model domains are hardcoded.

## Step 4: Browser Automation Verification (+ Real WebGPU Gate)
1. **Layer A — Browser Automation E2E (Mandatory for UI/pipeline features)**:
   - Start `npm run dev` (or `npx wrangler dev`) and inspect `http://localhost:<PORT>` via Browser Automation.
   - Verify: `0` uncaught Console errors, `0` failed asset/WASM requests, `window.crossOriginIsolated`, static `<html lang="en">` + smooth EN/VI switching.
   - Verify `HardwareStatusBadge` displays the expected Tier (Tier 3 CPU fallback is expected in headless browsers without hardware GPU).
   - Exercise E2E flows: 1-image direct download (no `.zip`), multi-image batch (including corrupt/duplicate filenames), `CompareViewport` backdrops, Brush Keep/Erase/Smart Edge, Export Presets, ZIP export, and OPFS cleanup.
2. **Layer B — Real WebGPU Verification Gate (Mandatory when touching GPU inference/batch pipeline)**:
   - When headless automation lacks a hardware GPU, explicitly record desktop WebGPU (`Tier 1: GPU Fast`) verification items: `shader-f16`, `NaN` fuse, `device.lost` recovery, `12MP < 450ms` optical benchmark, and stable JS heap `< 450 MB` across 60 4K images.
3. Match visual/log evidence against `docs/PRD.md` acceptance criteria. Once 100% green, create an atomic Conventional Commit (never committing `.env.local`, `models-local/`, `dist/`, or `public/ort/`).
