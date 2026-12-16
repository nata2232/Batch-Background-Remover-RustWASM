# AGENTS.md — Batch Background Remover (WebGPU + Rust/WASM)

## 1. Mục tiêu Dự án
- Xây dựng công cụ tách nền ảnh theo lô **100% Client-Side Free** (ảnh người dùng tuyệt đối không rời khỏi thiết bị).
- Đạt chất lượng tách viền cấp thương mại: suy luận AI **WebGPU (`1024x1024`)** kết hợp hậu kỳ quang học ở độ phân giải gốc (tối đa `6000px` Desktop, `4096px` Mobile) bằng **Rust/WASM (`+simd128`)**.
- Đảm bảo bộ nhớ phẳng **$O(1)$ RAM theo quy mô lô $K$ ảnh** (50–100 ảnh 4K không tăng RAM tuyến tính theo số ảnh; giới hạn đỉnh theo 1 ảnh lớn nhất kết hợp xử lý in-place + tự recycle `optical.worker` để trả bộ nhớ WASM về OS).
- Vận hành **\$0/tháng** trên Cloudflare Workers Static Assets + Cloudflare R2 + CDN Cache; toàn bộ mã nguồn lõi & trọng số AI sạch bản quyền thương mại (**MIT / Apache-2.0 / BSD**); riêng decoder dự phòng `.heic`/`.heif` tải lười (`libheif-js`) được tách thành dynamic chunk **LGPL-3.0** độc lập kèm đầy đủ thông báo giấy phép & nguồn upstream (`THIRD_PARTY_NOTICES.md`, `public/THIRD_PARTY_NOTICES.txt`).
- Định hướng Global SEO (**English mặc định**, chuyển đổi **Tiếng Việt** phía client bằng từ điển tĩnh nhẹ).

## 2. Tech Stack Bắt buộc
- **App Framework**: Vite 7 + React 19 + TypeScript (`strict: true`) + Tailwind CSS + `@cloudflare/vite-plugin`.
- **Lint & Test**: Biome (`npm run lint`), Vitest (`npm run test`), `cargo clippy` & `cargo test`.
- **AI Inference**: `onnxruntime-web` chạy trong Dedicated Web Worker; ưu tiên `webgpu`, fallback `wasm` (`+simd128`, đa luồng khi `crossOriginIsolated === true`).
  - **Hosting ORT WASM**: Chọn bản `onnxruntime-web` mới nhất còn `< 25 MiB`, chỉ copy đúng biến thể `.wasm` thực tế sử dụng vào `dist/` (bỏ binary thừa trong `node_modules`), không tải từ `cdn.jsdelivr.net`. Nếu bản nâng cấp tương lai làm `.jsep.wasm` vượt `25 MiB`: giữ `.mjs` trong `dist/` (same-origin) và trỏ riêng binary `.wasm` lên R2 theo đường dẫn versioned (`/ort/v1.x.x/`).
- **AI Models** (cấu hình URL qua `VITE_MODEL_BASE_URL`, đẩy lên R2 Custom Domain từ M0):
  - Chính: `BiRefNet-lite` Mixed-FP16 (MIT, `keep_io_types=True`, giữ FP32 cho `LayerNormalization` / `Softmax` / `Resize` / `Sigmoid`).
  - Dự phòng CPU Tier 3: `MODNet` hoặc `u2netp` (Apache-2.0).
- **Optical & Encoding Core**: Rust -> WASM (`crates/matte-core-wasm`), cấu hình `rustflags = ["-C", "target-feature=+simd128"]` **chỉ nằm dưới `[target.wasm32-unknown-unknown]`** trong `crates/matte-core-wasm/.cargo/config.toml` (cấm đặt dưới `[build]` toàn cục để `cargo test` trên x86_64/ARM64 không lỗi).
  - Crates: `wasm-bindgen`, `bytemuck`, `png`, `jpeg-encoder` (MIT/Apache-2.0, thuần Rust), `lz4_flex`.
- **Format Decoders**: Native `createImageBitmap` + decode PNG thuần Rust (`png` crate cho ảnh PNG không cần resize) + lazy-loaded WASM `libheif-js` (**LGPL-3.0**, tách thành dynamic ES chunk độc lập, chỉ nạp trong Worker khi gặp `.heic`/`.heif` trên trình duyệt không giải mã gốc được như Chrome Windows/Linux/Android; luôn đi kèm `THIRD_PARTY_NOTICES.md` & `public/THIRD_PARTY_NOTICES.txt`).
- **Storage, Concurrency & ZIP**: OPFS (`FileSystemSyncAccessHandle`), Web Locks API (`navigator.locks`), `client-zip` (chế độ `STORE`).
- **Hosting & CDN**: Cloudflare Workers Static Assets (`< 25 MiB/file`) + R2 Custom Domain (`models.yourdomain.com`) gắn Cache Rule, CORS/CORP và WAF chống hotlink.

## 3. Cấu trúc Thư mục Chuẩn
```text
batch-bg-remover/
├── AGENTS.md
├── .agents/
│   ├── rules/conventions.md
│   └── skills/build-feature/SKILL.md
├── docs/
│   └── PRD.md
├── crates/
│   └── matte-core-wasm/
│       ├── .cargo/
│       │   └── config.toml            # [target.wasm32-unknown-unknown] rustflags = ["-C", "target-feature=+simd128"]
│       ├── Cargo.toml                 # wasm-bindgen, bytemuck, png, jpeg-encoder, lz4_flex
│       └── src/
│           ├── lib.rs                 # Thin wasm-bindgen exports & memory views
│           ├── trimap_band.rs         # O(N) erosion/dilation transition band
│           ├── guided_filter.rs       # Trimap-constrained O(N) Fast Guided Filter (SIMD)
│           ├── decontamination.rs     # Clamped Multi-Level Blur-Fusion Foreground Estimation
│           ├── crop_export.rs         # Speckle-filtered BBox, Auto-Trim, Padding, 1:1 / 4:5, BG fill, JPG encode
│           ├── brush_refine.rs        # Sub-50ms Dirty-ROI Guided Refine (Keep / Erase / Smart Edge)
│           └── png_encode.rs          # Straight-alpha RGBA8 fast PNG encoder
├── src/
│   ├── core/
│   │   ├── i18n.ts                    # Static EN/VI dictionary & Worker status/error code mapper
│   │   ├── hardwareProbe.ts           # WebGPU / shader-f16 / maxBufferSize / Storage Quota probe
│   │   ├── modelManager.ts            # Range-resumable download + SHA-256 + OPFS versioning
│   │   ├── opfsSession.ts             # Web Locks workspace & multi-tab safe GC
│   │   ├── batchOrchestrator.ts       # Promise/MessageChannel sequential queue, ETA, checkpoint, Incognito chunking
│   │   └── zipExporter.ts             # client-zip STORE -> OPFS SyncAccessHandle -> File URL (single-file bypass)
│   ├── workers/
│   │   ├── imageDecoder.ts            # Worker-only: EXIF, RGBA gray pre-composite, CMYK guard, lazy HEIC
│   │   ├── inference.worker.ts        # ORT WebGPU/WASM + Direct Warp + Safe Pass 2 + NaN guard
│   │   └── optical.worker.ts          # Rust WASM host + OPFS SyncAccessHandle I/O
│   ├── components/
│   │   ├── HardwareStatusBadge.tsx
│   │   ├── BatchDropzone.tsx
│   │   ├── BatchQueueGrid.tsx
│   │   ├── CompareViewport.tsx
│   │   ├── BrushRefineModal.tsx
│   │   ├── ExportPresetToolbar.tsx
│   │   └── RecoveryBanner.tsx
│   └── App.tsx
├── public/
│   ├── _headers                       # COOP: same-origin, COEP: credentialless
│   └── fonts/                         # Self-hosted fonts (không gọi CDN font bên thứ 3)
├── biome.json
├── wrangler.jsonc
├── vite.config.ts
└── package.json
```

## 4. Lệnh Dev / Build / Test Chuẩn (Cross-Platform Windows `pwsh` / Linux / macOS)
*(Milestone 0 phải thiết lập chính xác các script này trong `package.json`, `biome.json` và `.cargo/config.toml`)*

- **Build WASM SIMD**: `wasm-pack build crates/matte-core-wasm --target web --release` *(đọc `+simd128` tự động từ `crates/matte-core-wasm/.cargo/config.toml`)*
- **Dev Server**: `npm run dev` (hoặc `npx wrangler dev` khi kiểm tra Cloudflare Assets + `_headers`)
- **Typecheck**: `npx tsc --noEmit`
- **Lint & Format Check**: `npm run lint` (`biome check .`)
- **Build Production**: `npm run build` (build WASM SIMD -> typecheck -> `vite build` -> verify mọi file `dist/` `< 25 MiB`)
- **Test Rust (host CPU)**: `cargo test --manifest-path crates/matte-core-wasm/Cargo.toml` và `cargo clippy --manifest-path crates/matte-core-wasm/Cargo.toml -- -D warnings`
- **Test Frontend/Unit**: `npm run test` (`vitest run`)

## 5. Luật Làm việc Bắt buộc: Read → Plan → Apply
1. **Read**: Đọc `docs/PRD.md`, `.agents/rules/conventions.md` và toàn bộ file liên quan trước khi đề xuất thay đổi. Kích hoạt `.agents/skills/build-feature/SKILL.md` cho mọi task xây dựng tính năng.
2. **Plan**: Trình bày kế hoạch ngắn trước khi viết code — liệt kê file sẽ tạo/sửa, luồng truyền `ArrayBuffer` (Transferable) giữa Main Thread / Worker / OPFS, và các edge case cần khóa.
3. **Apply**: Triển khai theo từng bước nhỏ, chạy đủ check lỗi (`cargo clippy`/`cargo test`, `tsc`, `biome`, `vitest`, `build`) và kiểm thử theo 2 lớp (Browser Automation E2E + checklist WebGPU thật khi chạm tầng GPU). Sau mỗi bước tiến bộ / hạng mục Milestone đã xanh 100%, bắt buộc tạo commit Git nguyên tử theo chuẩn Conventional Commits (`feat(...)`, `fix(...)`, `ci(...)`, `docs(...)`).

## 6. Danh sách Việc CẤM Tự ý Làm (System Guardrails)
1. **CẤM xử lý nặng trên Main Thread**: Cấm decode ảnh lớn (`imageDecoder.ts` chỉ chạy trong Worker), chạy ONNX, hoặc xử lý pixel trên Main Thread; bắt buộc chuyển dữ liệu nhị phân bằng `Transferable` (`ArrayBuffer`) hoặc `MessageChannel`.
2. **CẤM giữ đồng thời ảnh full-res + WebGPU tensors cho ảnh thường**: Ảnh thường (JPG/PNG/WebP/AVIF) phải decode tách biệt giữa 2 Worker (`inference.worker.ts` gọi `ImageBitmap.close()` ngay sau khi warp `1024x1024`, trước khi chạy GPU); riêng `.heic` decode 1 lần rồi truyền zero-copy qua `MessageChannel`.
3. **CẤM giữ ảnh full-resolution trong React State**: React State chỉ lưu metadata nhẹ và thumbnail URL `<= 300px`. Giữ đối tượng `File` gốc trong `Map` tĩnh ngoài vòng đời React; ghi kết quả `.base.png` và `.mask.lz4` xuống OPFS.
4. **CẤM xuất ảnh cuối cùng (cả PNG lẫn JPG) qua `Canvas 2D` / `OffscreenCanvas`**: Premultiplied Alpha phá hỏng RGB đã khử viền và gây sai lệch Safari Worker; bắt buộc nén Straight-Alpha PNG (`png`) và JPG (`jpeg-encoder`) hoàn toàn trong Rust (`crates/matte-core-wasm`).
5. **CẤM gom toàn bộ file ZIP vào `Blob` trong RAM**: Cấm `new Response(stream).blob()`; bắt buộc stream `client-zip` chế độ `STORE` xuống OPFS `FileSystemSyncAccessHandle` rồi tải từ đĩa bằng `getFile()` + `URL.createObjectURL()`.
6. **CẤM chèn thanh đệm Letterbox vào đầu vào `BiRefNet-lite`**: Bắt buộc co giãn trực tiếp (*direct bilinear warp*) về `1024x1024` khi suy luận rồi phóng ngược mask về `(W, H)`.
7. **CẤM viết vòng lặp duyệt mảng pixel triệu phần tử bằng JS/TS**: Toàn bộ morphology, Guided Filter, Blur-Fusion Decontamination, lọc bụi, auto-trim, ROI brush, PNG và JPG encode phải viết bằng Rust trong `crates/matte-core-wasm`.
8. **CẤM để Web Worker trả chuỗi văn bản hiển thị**: Worker chỉ trả mã trạng thái/lỗi định kiểu (`WorkerStatusCode` / `BatchErrorCode`); lớp UI ánh xạ ngôn ngữ qua `src/core/i18n.ts`.
9. **CẤM rò rỉ tài nguyên khi xảy ra lỗi**: Mọi `ImageBitmap.close()`, `ort.Tensor.dispose()`, `SyncAccessHandle.close()`, `URL.revokeObjectURL()` bắt buộc đặt trong khối `try ... finally`.
10. **CẤM để 1 ảnh lỗi làm dừng cả lô**: Mọi lỗi decode hoặc suy luận cấp độ từng ảnh phải được bắt gọn, gắn mã lỗi trên thẻ ảnh đó và tự động xử lý ảnh tiếp theo.
11. **CẤM dùng `setTimeout` hoặc `requestAnimationFrame` để điều phối hàng đợi lô**: Phải chạy chuỗi tuần tự `Promise` / `MessageChannel` trong Worker kết hợp giữ `navigator.locks` để không bị đóng băng khi ẩn tab.
12. **CẤM nhúng model/thư viện sai bản quyền thương mại**: Tuyệt đối không dùng trọng số `CC BY-NC` (như BRIA RMBG-2.0) hay thư viện GPL/AGPL; lõi ứng dụng & model chỉ dùng MIT / Apache-2.0 / BSD; ngoại lệ duy nhất là `libheif-js` (**LGPL-3.0**) bắt buộc phải giữ dạng dynamic chunk tải lười độc lập (không liên kết tĩnh vào lõi Rust/WASM) và luôn duy trì thông báo giấy phép + nguồn upstream trong `THIRD_PARTY_NOTICES.md` / `public/THIRD_PARTY_NOTICES.txt`.
13. **CẤM gọi CDN ngoài cho font hoặc ORT WASM, cấm upload ảnh ra server ngoài**: Toàn bộ font tự host trong `public/fonts/`; ORT `.wasm` tự host trong `dist/` (hoặc R2 versioned nếu vượt `25 MiB`); chỉ kết nối R2 Custom Domain và Cloudflare Web Analytics.
14. **CẤM đặt `+simd128` trong `[build]` toàn cục của `.cargo/config.toml`**, cấm hardcode domain/URL model trực tiếp trong code nguồn, và cấm tự ý đổi Tech Stack, cài package ngoài kế hoạch hoặc chạy `wrangler deploy` khi chưa có xác nhận rõ ràng của người dùng.
