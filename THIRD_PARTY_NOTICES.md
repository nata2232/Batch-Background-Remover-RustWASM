# Third-Party Open-Source Software & Model Notices

This application's original source code (TypeScript/React UI, Web Workers, and Rust/WASM optical core `crates/matte-core-wasm`) is licensed under the **MIT License** (see `LICENSE`).

---

## 1. Optional Dynamically Loaded LGPL-3.0 Component (HEIC Fallback)

### `libheif-js` (`1.23.7`) — **GNU Lesser General Public License v3.0 (LGPL-3.0)**
- **Role**: Optional lazy-loaded WebAssembly HEIC/HEIF image decoder bundled as an isolated dynamic ES module chunk (`dist/assets/libheif-bundle-*.js`), loaded exclusively inside a Web Worker **only** when a user drops a `.heic`/`.heif` file on a browser without native HEIC decoding (e.g., Chrome on Windows/Linux/Android; Safari decodes HEIC natively without loading this chunk).
- **Isolation & Relinking Notice (LGPL-3.0 §4)**:
  - `libheif-js` is **not** statically linked into `crates/matte-core-wasm` or the primary application bundle (`dist/assets/index-*.js`). It is loaded dynamically via `import('libheif-js/libheif-wasm/libheif-bundle.mjs')` inside `src/workers/imageDecoder.ts`.
  - Users and distributors may inspect, modify, rebuild, or replace `libheif-js` independently by substituting the `libheif-js` package version in `package.json` and rebuilding (`npm run build`), or replacing the isolated `dist/assets/libheif-bundle-*.js` chunk.
- **Bundled Verbatim License Texts (LGPL-3.0 §4(b))**:
  - Local copy (served with distribution): [`public/LICENSES/LGPL-3.0.txt`](./public/LICENSES/LGPL-3.0.txt) (`/LICENSES/LGPL-3.0.txt`)
  - Local copy (served with distribution): [`public/LICENSES/GPL-3.0.txt`](./public/LICENSES/GPL-3.0.txt) (`/LICENSES/GPL-3.0.txt`)
- **Upstream Source Code**:
  - `libheif-js`: https://github.com/catdad-experiments/libheif-js
  - `libheif`: https://github.com/strukturag/libheif (LGPL-3.0)
  - `libde265`: https://github.com/strukturag/libde265 (LGPL-3.0)

---

## 2. AI Model Weights (Permissive Commercial Licenses)

- **`BiRefNet-lite`** (Mixed-FP16 ONNX export): **MIT License** — https://github.com/ZhengPeng7/BiRefNet
- **`U-2-Netp` (`u2netp`)** (CPU Tier 3 fallback ONNX): **Apache-2.0 License** — https://github.com/xuebinqin/U-2-Net

---

## 3. Permissive Runtime & Rust Crates (Direct & Transitive Production Dependencies)

### Frontend / Web Runtime (npm — bundled into `dist/`)
- **`onnxruntime-web`** (`1.25.1`): MIT License — https://github.com/microsoft/onnxruntime
- **`onnxruntime-common`** (`1.25.1`, transitive): MIT License — https://github.com/microsoft/onnxruntime
- **`protobufjs`** (`7.6.6`, transitive): BSD-3-Clause — https://github.com/protobufjs/protobuf.js
- **`@protobufjs/aspromise`** (`1.1.2`), **`@protobufjs/base64`** (`1.1.2`), **`@protobufjs/codegen`** (`2.0.5`), **`@protobufjs/eventemitter`** (`1.1.1`), **`@protobufjs/fetch`** (`1.1.1`), **`@protobufjs/float`** (`1.0.2`), **`@protobufjs/path`** (`1.1.2`), **`@protobufjs/pool`** (`1.1.0`), **`@protobufjs/utf8`** (`1.1.2`) (transitive): BSD-3-Clause — https://github.com/protobufjs/protobuf.js
- **`flatbuffers`** (`25.9.23`, transitive): Apache-2.0 License — https://github.com/google/flatbuffers
- **`long`** (`5.3.2`, transitive): Apache-2.0 License — https://github.com/dcodeIO/long.js
- **`guid-typescript`** (`1.0.9`, transitive): ISC License — https://github.com/snico100/guid-typescript
- **`platform`** (`1.3.6`, transitive): MIT License — https://github.com/bestiejs/platform.js
- **`client-zip`** (`2.6.0`): MIT License — https://github.com/Touffy/client-zip
- **`react` & `react-dom`** (`19.3.1`): MIT License — https://github.com/facebook/react
- **`scheduler`** (`0.28.0`, transitive): MIT License — https://github.com/facebook/react
- **`tailwindcss`** (`4.3.5`, build-time CSS compiler): MIT License — https://github.com/tailwindlabs/tailwindcss

### Rust / WASM Core (`crates/matte-core-wasm` — `wasm32-unknown-unknown`)
- **`wasm-bindgen`** (`0.2.130`), **`wasm-bindgen-shared`** (`0.2.130`), **`wasm-bindgen-macro`** (`0.2.130`), **`wasm-bindgen-macro-support`** (`0.2.130`): MIT OR Apache-2.0 — https://github.com/wasm-bindgen/wasm-bindgen
- **`bytemuck`** (`1.25.2`): Zlib OR Apache-2.0 OR MIT — https://github.com/Lokathor/bytemuck
- **`png`** (`0.18.1`): MIT OR Apache-2.0 — https://github.com/image-rs/image-png
- **`fdeflate`** (`0.3.7`): MIT OR Apache-2.0 — https://github.com/image-rs/fdeflate
- **`crc32fast`** (`1.5.6`): MIT OR Apache-2.0 — https://github.com/srijs/rust-crc32fast
- **`jpeg-encoder`** (`0.6.1`): (MIT OR Apache-2.0) AND IJG — https://github.com/vstroebel/jpeg-encoder
  - *Required IJG Attribution*: "this software is based in part on the work of the Independent JPEG Group."
- **`lz4_flex`** (`0.11.7`): MIT License — https://github.com/pseitz/lz4_flex
- **`flate2`** (`1.1.11`, transitive): MIT OR Apache-2.0 — https://github.com/rust-lang/flate2-rs
- **`miniz_oxide`** (`0.8.9`, `0.9.1`, transitive): MIT OR Zlib OR Apache-2.0 — https://github.com/Frommi/miniz_oxide
- **`zlib-rs`** (`0.6.9`, transitive): Zlib License — https://github.com/trifectatechfoundation/zlib-rs
- **`adler2`** (`2.0.1`, transitive): 0BSD OR MIT OR Apache-2.0 — https://github.com/oyvindln/adler2
- **`simd-adler32`** (`0.3.10`, transitive): MIT License — https://github.com/mcountryman/simd-adler32
- **`bitflags`** (`2.13.2`, transitive): MIT OR Apache-2.0 — https://github.com/bitflags/bitflags
- **`cfg-if`** (`1.0.5`, transitive): MIT OR Apache-2.0 — https://github.com/rust-lang/cfg-if
- **Proc-macro build dependencies** (`bumpalo` `3.20.4`, `proc-macro2` `1.0.107`, `quote` `1.0.47`, `rustversion` `1.0.23`, `syn` `3.0.10`, `unicode-ident` `1.0.27`): MIT OR Apache-2.0 (`unicode-ident`: `(MIT OR Apache-2.0) AND Unicode-3.0`).

---

## 4. Optical & Color-Space Algorithmic Attributions (Permissive / Clean-Room)

- **Oklab Perceptual Color Space** (Björn Ottosson, 2020 — W3C CSS Color Module Level 4 `M1` matrix): **MIT License** / Public Domain — https://bottosson.github.io/posts/oklab/
- **Exact Euclidean Distance Transform** (Meijster, Roerdink, Hesselink, 2000): Academic algorithm implemented clean-room in pure Rust.
- **64×64 Blue-Noise Halftone Threshold Matrix**: Generated clean-room in pure Rust/Python via Robert Ulichney (1993) Void-and-Cluster toroidal Gaussian relaxation (expired 1993 patents, CC0-compatible methodology).
- **Luma-Guided Chroma Filter, Upwind Shock Filter & Beer-Lambert Optical Density Unmixing**: Clean-room pure-Rust implementations based on He, Sun & Tang (*TPAMI* 2013), Osher & Rudin (1990) / Rouy & Tourin (1992) / Alvarez & Mazorra (1994), and classical Beer-Lambert optical physics (zero third-party code copied; patent-encumbered SWT/JBU/CDEF excluded).
