# Third-Party Open-Source Software & Model Notices

This application's original source code (TypeScript/React UI, Web Workers, and Rust/WASM optical core `crates/matte-core-wasm`) is licensed under the **MIT License** (see `LICENSE`).

---

## 1. Optional Dynamically Loaded LGPL-3.0 Component (HEIC Fallback)

### `libheif-js` (`1.23.7`) — **GNU Lesser General Public License v3.0 (LGPL-3.0)**
- **Role**: Optional lazy-loaded WebAssembly HEIC/HEIF image decoder bundled as an isolated dynamic ES module chunk (`dist/assets/libheif-bundle-*.js`), loaded exclusively inside a Web Worker **only** when a user drops a `.heic`/`.heif` file on a browser without native HEIC decoding (e.g., Chrome on Windows/Linux/Android; Safari decodes HEIC natively without loading this chunk).
- **Isolation & Relinking Notice (LGPL-3.0 §4)**:
  - `libheif-js` is **not** statically linked into `crates/matte-core-wasm` or the primary application bundle. It is loaded dynamically via `import('libheif-js/libheif-wasm/libheif-bundle.mjs')` inside `src/workers/imageDecoder.ts`.
  - Users and distributors may inspect, modify, rebuild, or replace `libheif-js` independently by substituting the `libheif-js` package version in `package.json` and rebuilding (`npm run build`), or replacing the isolated `dist/assets/libheif-bundle-*.js` chunk.
- **Upstream Source Code**:
  - `libheif-js`: https://github.com/catdad-experiments/libheif-js
  - `libheif`: https://github.com/strukturag/libheif (LGPL-3.0)
  - `libde265`: https://github.com/strukturag/libde265 (LGPL-3.0)
- **Full License Text**: https://www.gnu.org/licenses/lgpl-3.0.txt

---

## 2. AI Model Weights (Permissive Commercial Licenses)

- **`BiRefNet-lite`** (Mixed-FP16 ONNX export): **MIT License** — https://github.com/ZhengPeng7/BiRefNet
- **`U-2-Netp` (`u2netp`)** (CPU Tier 3 fallback ONNX): **Apache-2.0 License** — https://github.com/xuebinqin/U-2-Net

---

## 3. Permissive Runtime & Rust Crates (MIT / Apache-2.0 / BSD)

### Frontend / Web Runtime
- **`onnxruntime-web`** (`1.25.1`): MIT License — https://github.com/microsoft/onnxruntime
- **`client-zip`** (`^2.6.0`): MIT License — https://github.com/Touffy/client-zip
- **`react` & `react-dom`** (`^19.3.1`): MIT License — https://github.com/facebook/react
- **`tailwindcss`** (`^4.3.5`): MIT License — https://github.com/tailwindlabs/tailwindcss

### Rust / WASM Core (`crates/matte-core-wasm`)
- **`wasm-bindgen`**: MIT / Apache-2.0 — https://github.com/rustwasm/wasm-bindgen
- **`bytemuck`**: Zlib / Apache-2.0 / MIT — https://github.com/Lokathor/bytemuck
- **`png`**: MIT / Apache-2.0 — https://github.com/image-rs/image-png
- **`jpeg-encoder`**: MIT / Apache-2.0 — https://github.com/vstrokelius/jpeg-encoder
- **`lz4_flex`**: MIT — https://github.com/PSeitz/lz4_flex
