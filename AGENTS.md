# AGENTS.md — Batch Background Remover (WebGPU + Rust/WASM)

## 1. Mục tiêu Dự án
- Xây dựng công cụ tách nền ảnh theo lô **100% Client-Side Free** (ảnh người dùng tuyệt đối không rời khỏi thiết bị).
- Đạt chất lượng tách viền cấp thương mại: suy luận AI **WebGPU (`1024x1024`)** kết hợp hậu kỳ quang học ở độ phân giải gốc (tối đa `6000px` Desktop, `4096px` Mobile) bằng **Rust/WASM (`+simd128`)** với bộ định tuyến thông minh **`Auto (Smart)`** (tự động chọn **POD & Logos Zero-Halo v4.1** hoặc **Photo / AI**).
- Đảm bảo bộ nhớ phẳng **$O(1)$ RAM theo quy mô lô $K$ ảnh** (50–100 ảnh 4K không tăng RAM tuyến tính theo số ảnh; giới hạn đỉnh theo 1 ảnh lớn nhất kết hợp xử lý in-place + tự recycle `optical.worker` để trả bộ nhớ WASM về OS).
- Vận hành **\$0/tháng** trên Cloudflare Workers Static Assets + Cloudflare R2 + CDN Cache; toàn bộ mã nguồn lõi & trọng số AI sạch bản quyền thương mại (**MIT / Apache-2.0 / BSD / Zlib / IJG**); riêng decoder dự phòng `.heic`/`.heif` tải lười (`libheif-js`) được tách thành dynamic chunk **LGPL-3.0** độc lập kèm đầy đủ thông báo giấy phép, nguồn upstream và bản văn nguyên bản GPL-3.0 / LGPL-3.0 (`THIRD_PARTY_NOTICES.md`, `public/THIRD_PARTY_NOTICES.txt`, `public/LICENSES/LGPL-3.0.txt`, `public/LICENSES/GPL-3.0.txt`).
- Định hướng Global SEO (**English mặc định**, chuyển đổi **Tiếng Việt** phía client bằng từ điển tĩnh nhẹ).

## 2. Tech Stack Bắt buộc
- **App Framework**: Vite 7 + React 19 + TypeScript (`strict: true`) + Tailwind CSS v4 + `@cloudflare/vite-plugin`, giao diện **Dark-First Studio** dùng **system font stack** (zero external font CDN).
- **Lint & Test**: Biome (`npm run lint`), Vitest (`npm run test`), `cargo clippy --locked` & `cargo test --locked`, WASM32 Golden Regression & Bounded Memory Gate (`npm run test:golden`).
- **AI Inference**: `onnxruntime-web` (`1.25.1`) chạy trong Dedicated Web Worker; ưu tiên `webgpu`, fallback `wasm` (`+simd128`, đa luồng khi `crossOriginIsolated === true`).
  - **Hosting ORT WASM**: Tự host đúng 2 file runtime thực tế sử dụng (`ort-wasm-simd-threaded.asyncify.mjs` và `ort-wasm-simd-threaded.asyncify.wasm`, `< 25 MiB`) vào thư mục gắn phiên bản `/ort/v<ver>/` (tiêm `VITE_ORT_VERSION` từ `node_modules/onnxruntime-web/package.json` trong `vite.config.ts`), không tải từ `cdn.jsdelivr.net`. Đường dẫn `/ort/v*` dùng `immutable` cache; `/ort/*` không phiên bản dùng `max-age=0, must-revalidate`. Nếu bản nâng cấp tương lai vượt `25 MiB`: giữ `.mjs` same-origin và trỏ riêng binary `.wasm` lên R2 theo đường dẫn versioned (`VITE_ORT_WASM_BASE_URL`).
- **AI Models** (cấu hình URL & 64-hex `SHA-256` qua `VITE_MODEL_BASE_URL` trên R2 Custom Domain):
  - Chính: `BiRefNet-lite` Mixed-FP16 (MIT, `keep_io_types=True`, giữ FP32 cho `LayerNormalization` / `Softmax` / `Resize` / `Sigmoid`).
  - Dự phòng CPU Tier 3: `u2netp` (Apache-2.0).
- **Optical & Encoding Core**: Rust -> WASM (`crates/matte-core-wasm`, zero `unsafe`), cấu hình `rustflags = ["-C", "target-feature=+simd128"]` **chỉ nằm dưới `[target.wasm32-unknown-unknown]`** trong `crates/matte-core-wasm/.cargo/config.toml` (cấm đặt dưới `[build]` toàn cục để `cargo test` trên x86_64/ARM64 không lỗi).
  - Crates: `wasm-bindgen`, `bytemuck`, `png`, `jpeg-encoder` (`(MIT OR Apache-2.0) AND IJG`, thuần Rust), `lz4_flex` (`safe-encode`/`safe-decode`).
- **Format Decoders**: Native `createImageBitmap` (kèm kiểm tra kích thước header trước khi decode chống decompression bomb) + decode PNG thuần Rust (`png` crate cho ảnh PNG không cần resize và không có `eXIf`) + lazy-loaded WASM `libheif-js` (**LGPL-3.0**, tách thành dynamic ES chunk độc lập `dist/assets/libheif-bundle-*.js`, chỉ nạp trong Worker khi gặp `.heic`/`.heif` trên trình duyệt không giải mã gốc được; luôn kèm `THIRD_PARTY_NOTICES.md`, `public/THIRD_PARTY_NOTICES.txt` và `public/LICENSES/{LGPL,GPL}-3.0.txt`).
- **Storage, Concurrency & ZIP**: OPFS (`FileSystemSyncAccessHandle`), Web Locks API (`navigator.locks`), `client-zip` (chế độ `STORE`).
- **Hosting, CDN & Security Headers**: Cloudflare Workers Static Assets (`< 25 MiB/file`, `public/_headers`, `public/.assetsignore`) + R2 Custom Domain (`models.yourdomain.com`) gắn Cache Rule, CORS nghiêm ngặt (không `*`/`localhost`), `CORP: cross-origin`, `Vary: Origin`, và WAF chống hotlink neo tiền tố `starts_with`. Bản build production tự ghim CSP `connect-src 'self' <origin(VITE_MODEL_BASE_URL)>`, bật HSTS, `CORP: same-origin` toàn cục và `style-src 'self'; style-src-attr 'unsafe-inline'`.

## 3. Cấu trúc Thư mục Chuẩn
```text
batch-bg-remover/
├── AGENTS.md
├── THIRD_PARTY_NOTICES.md
├── .agents/
│   ├── rules/conventions.md
│   └── skills/build-feature/SKILL.md
├── .github/
│   └── workflows/ci-cd.yml            # SHA-pinned actions, contents:read, --locked, npm audit, gated deploy
├── docs/
│   ├── PRD.md
│   ├── R2_SETUP.md
│   └── CICD_SETUP.md
├── crates/
│   └── matte-core-wasm/
│       ├── .cargo/
│       │   └── config.toml            # [target.wasm32-unknown-unknown] rustflags = ["-C", "target-feature=+simd128"]
│       ├── Cargo.toml                 # wasm-bindgen, bytemuck, png, jpeg-encoder, lz4_flex
│       ├── tests/
│       │   └── golden_regression.rs   # Golden archetypes, studio RGB, adversarial & 4K benchmark
│       └── src/
│           ├── lib.rs                 # Thin wasm-bindgen exports & memory views
│           ├── pipeline.rs            # In-place full-resolution matting orchestrator (Auto / Solid / Photo)
│           ├── solid_bg/              # Zero-Halo v4.1 Solid/Graphic engine (border_profile, auto_classifier, flood_fill, narrow_band)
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
│   │   ├── batchOrchestrator.ts       # Promise/MessageChannel sequential queue, ETA, checkpoint, Incognito chunking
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
│   ├── LICENSES/                      # Verbatim GNU LGPL-3.0.txt & GPL-3.0.txt (LGPL-3.0 §4(b))
│   ├── THIRD_PARTY_NOTICES.txt        # Served notices incl. LGPL-3.0, IJG & transitive prod deps
│   ├── robots.txt                     # Absolute Sitemap URL
│   └── sitemap.xml
├── index.html                         # Static EN SEO, canonical/OG URLs, JSON-LD WebApplication
├── biome.json
├── wrangler.jsonc
├── vite.config.ts
└── package.json
```

## 4. Lệnh Dev / Build / Test Chuẩn (Cross-Platform Windows `pwsh` / Linux / macOS)
- **Build WASM SIMD**: `npm run build:wasm` (`wasm-pack build crates/matte-core-wasm --target web --release`, đọc `+simd128` tự động từ `crates/matte-core-wasm/.cargo/config.toml`; trong CI dùng `-- --locked`)
- **Chuẩn bị ORT Runtime**: `npm run prepare:ort` (copy 2 file `asyncify` vào `public/ort/v<ver>/`)
- **Dev Server**: `npm run dev` (hoặc `npm run preview:cf` / `npx wrangler dev` khi kiểm tra Cloudflare Assets + `_headers`)
- **Typecheck**: `npm run typecheck` (`tsc --noEmit`)
- **Lint & Format Check**: `npm run lint` (`biome check .`)
- **Build Production**: `npm run build` (`build:wasm` -> `prepare:ort` -> `typecheck` -> `vite build` -> `verify:dist` kiểm tra `< 25 MiB`, LGPL isolation/notices, `SHA-256` & pinned CSP)
- **Test Rust (host CPU)**: `cargo clippy --locked --manifest-path crates/matte-core-wasm/Cargo.toml --all-targets -- -D warnings` và `cargo test --locked --manifest-path crates/matte-core-wasm/Cargo.toml`
- **Test Frontend/Unit**: `npm run test` (`vitest run`)
- **Test WASM32 Golden & Bounded Heap**: `npm run test:golden`
- **Wrangler Dry-Run**: `npm run deploy:dry-run`

## 5. Luật Làm việc Bắt buộc: Read → Plan → Apply
1. **Read**: Đọc `docs/PRD.md`, `.agents/rules/conventions.md` và toàn bộ file liên quan trước khi đề xuất thay đổi. Kích hoạt `.agents/skills/build-feature/SKILL.md` cho mọi task xây dựng tính năng.
2. **Plan**: Trình bày kế hoạch ngắn trước khi viết code — liệt kê file sẽ tạo/sửa, luồng truyền `ArrayBuffer` (Transferable) giữa Main Thread / Worker / OPFS, và các edge case cần khóa.
3. **Apply**: Triển khai theo từng bước nhỏ, chạy đủ check lỗi (`cargo clippy`/`cargo test`, `tsc`, `biome`, `vitest`, `build`) và kiểm thử theo 2 lớp (Browser Automation E2E + checklist WebGPU thật khi chạm tầng GPU). Sau mỗi bước tiến bộ / hạng mục Milestone đã xanh 100%, bắt buộc tạo commit Git nguyên tử theo chuẩn Conventional Commits (`feat(...)`, `fix(...)`, `ci(...)`, `docs(...)`, `chore(...)`).

## 6. Danh sách Việc CẤM Tự ý Làm (System Guardrails)
1. **CẤM xử lý nặng trên Main Thread**: Cấm decode ảnh lớn (`imageDecoder.ts` chỉ chạy trong Worker), chạy ONNX, hoặc xử lý pixel trên Main Thread; bắt buộc chuyển dữ liệu nhị phân bằng `Transferable` (`ArrayBuffer`) hoặc `MessageChannel`.
2. **CẤM giữ đồng thời ảnh full-res + WebGPU tensors cho ảnh thường**: Ảnh thường (JPG/PNG/WebP/AVIF) phải decode tách biệt giữa 2 Worker (`inference.worker.ts` gọi `ImageBitmap.close()` ngay sau khi warp `1024x1024`, trước khi chạy GPU); riêng `.heic` decode 1 lần rồi truyền zero-copy qua `MessageChannel`.
3. **CẤM giữ ảnh full-resolution trong React State**: React State chỉ lưu metadata nhẹ và thumbnail URL `<= 300px`. Giữ đối tượng `File` gốc trong `Map` tĩnh ngoài vòng đời React; ghi kết quả `.base.png` và `.mask.lz4` xuống OPFS.
4. **CẤM xuất ảnh cuối cùng (cả PNG lẫn JPG) qua `Canvas 2D` / `OffscreenCanvas`**: Premultiplied Alpha phá hỏng RGB đã khử viền và gây sai lệch Safari Worker; bắt buộc nén Straight-Alpha PNG (`png`) và JPG (`jpeg-encoder`) hoàn toàn trong Rust (`crates/matte-core-wasm`).
5. **CẤM gom toàn bộ file ZIP vào `Blob` trong RAM**: Cấm `new Response(stream).blob()`; bắt buộc stream `client-zip` chế độ `STORE` xuống OPFS `FileSystemSyncAccessHandle` rồi tải từ đĩa bằng `getFile()` + `URL.createObjectURL()`.
6. **CẤM chèn thanh đệm Letterbox vào đầu vào `BiRefNet-lite`**: Bắt buộc co giãn trực tiếp (*direct bilinear warp*) về `1024x1024` khi suy luận rồi phóng ngược mask về `(W, H)`.
7. **CẤM viết vòng lặp duyệt mảng pixel triệu phần tử bằng JS/TS**: Toàn bộ morphology, Zero-Halo Solid BG, Guided Filter, Blur-Fusion Decontamination, lọc bụi, auto-trim, ROI brush, PNG và JPG encode phải viết bằng Rust trong `crates/matte-core-wasm`.
8. **CẤM để Web Worker trả chuỗi văn bản hiển thị**: Worker chỉ trả mã trạng thái/lỗi định kiểu (`WorkerStatusCode` / `BatchErrorCode`); lớp UI ánh xạ ngôn ngữ qua `src/core/i18n.ts`.
9. **CẤM rò rỉ tài nguyên khi xảy ra lỗi**: Mọi `ImageBitmap.close()`, `ort.Tensor.dispose()`, `SyncAccessHandle.close()`, `URL.revokeObjectURL()` bắt buộc đặt trong khối `try ... finally`.
10. **CẤM để 1 ảnh lỗi làm dừng cả lô**: Mọi lỗi decode hoặc suy luận cấp độ từng ảnh phải được bắt gọn, gắn mã lỗi trên thẻ ảnh đó và tự động xử lý ảnh tiếp theo.
11. **CẤM dùng `setTimeout` hoặc `requestAnimationFrame` để điều phối hàng đợi lô**: Phải chạy chuỗi tuần tự `Promise` / `MessageChannel` trong Worker kết hợp giữ `navigator.locks` để không bị đóng băng khi ẩn tab.
12. **CẤM nhúng model/thư viện sai bản quyền thương mại**: Tuyệt đối không dùng trọng số `CC BY-NC` (như BRIA RMBG-2.0) hay thư viện GPL/AGPL; lõi ứng dụng & model chỉ dùng MIT / Apache-2.0 / BSD / Zlib / IJG; ngoại lệ duy nhất là `libheif-js` (**LGPL-3.0**) bắt buộc phải giữ dạng dynamic chunk tải lười độc lập (không liên kết tĩnh vào lõi Rust/WASM hay `dist/assets/index-*.js`) và luôn duy trì thông báo giấy phép, nguồn upstream + bản văn nguyên bản trong `THIRD_PARTY_NOTICES.md`, `public/THIRD_PARTY_NOTICES.txt` và `public/LICENSES/{LGPL,GPL}-3.0.txt`.
13. **CẤM gọi CDN ngoài cho font, analytics hoặc ORT WASM, cấm upload ảnh ra server ngoài**: Giao diện dùng system font stack (zero third-party fonts); ORT `asyncify` `.wasm` tự host theo phiên bản tại `/ort/v<ver>/` trong `dist/` (hoặc R2 versioned nếu vượt `25 MiB`); CSP `connect-src` chỉ kết nối `'self'` và R2 Custom Domain (`VITE_MODEL_BASE_URL`), không gắn script tracking/analytics bên thứ 3.
14. **CẤM đặt `+simd128` trong `[build]` toàn cục của `.cargo/config.toml`**, cấm hardcode domain/URL model trực tiếp trong code nguồn, và cấm tự ý đổi Tech Stack, cài package ngoài kế hoạch hoặc chạy `wrangler deploy` khi chưa có xác nhận rõ ràng của người dùng.
