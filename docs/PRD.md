# PRD — Client-Side Batch Background Remover (MVP v2.0)

## 1. Mục tiêu Sản phẩm & Ràng buộc Không thương lượng
- **100% Client-Side Privacy**: Toàn bộ giải mã, suy luận AI, hậu kỳ quang học và đóng gói ZIP diễn ra cục bộ trên trình duyệt; không upload ảnh người dùng lên máy chủ.
- **Chất lượng Thương mại**: Suy luận `1024x1024` qua WebGPU kết hợp hậu kỳ quang học độ phân giải gốc (tối đa `6000px` Desktop / `4096px` Mobile) bằng Rust/WASM `+simd128`; nén Straight-Alpha PNG (`png`) và JPG (`jpeg-encoder`) trực tiếp trong Rust, không qua Canvas 2D.
- **Bộ nhớ Phẳng $O(1)$ RAM theo quy mô lô**: Xử lý liên tiếp 50–100 ảnh 4K và xuất file `.zip` dung lượng lớn không tăng RAM tuyến tính theo số ảnh (đỉnh RAM giới hạn theo 1 ảnh đang xử lý, kết hợp xử lý in-place và tự recycle `optical.worker` để thu hồi WASM linear memory).
- **Chi phí \$0/tháng & Minh bạch Bản quyền**: Triển khai trên Cloudflare Workers Static Assets (`< 25 MiB/file`) + Cloudflare R2 Custom Domain + CDN Cache; mã nguồn lõi và trọng số AI dùng giấy phép **MIT / Apache-2.0 / BSD**; riêng bộ giải mã dự phòng `.heic`/`.heif` tải lười (`libheif-js`, **LGPL-3.0**) được cách ly thành dynamic chunk độc lập kèm thông báo giấy phép và liên kết mã nguồn đầy đủ (`THIRD_PARTY_NOTICES.md`, `/THIRD_PARTY_NOTICES.txt`).
- **Global SEO & i18n Nhẹ**: HTML gốc cố định Tiếng Anh (`<html lang="en">`, `<title>`, `<meta description>`, JSON-LD `WebApplication`) cho bot tìm kiếm; giao diện mặc định Tiếng Anh kèm chuyển đổi Tiếng Việt client-side qua từ điển tĩnh (`src/core/i18n.ts`).

## 2. Các Tính năng MVP Cốt lõi

### F1. Thăm dò Phần cứng & Minh bạch Phân tầng (`hardwareProbe.ts`, `HardwareStatusBadge.tsx`)
- Tự động phân loại thiết bị lúc khởi động và hiển thị minh bạch trên UI:
  - **Tier 1 (GPU Fast)**: Desktop + WebGPU + `shader-f16` + `maxStorageBufferBindingSize >= 128 MB` -> `BiRefNet-lite` Mixed-FP16 (`1024px`), tối đa `6000px`, nhắc nhẹ nếu lô `> 100` ảnh.
  - **Tier 2 (GPU Standard / Mobile)**: WebGPU thiếu `shader-f16` hoặc iOS/Android -> `BiRefNet-lite`, kẹp cạnh dài tối đa `4096px`, khuyến nghị `10–15` ảnh/lượt trên Mobile.
  - **Tier 3 (CPU Fallback)**: Không có WebGPU -> chạy WASM SIMD CPU; mặc định chế độ **Fast** (`MODNet` / `u2netp`, Apache-2.0), cho phép bật tay chế độ **Sharp** (`BiRefNet-lite`), khuyến nghị `5–10` ảnh/lượt kèm ước tính thời gian.
  - **Low-Quota / Incognito**: OPFS bị chặn hoặc dung lượng trống `< 300 MB` -> chuyển sang **In-Memory Bounded Batch**, giữ model trong RAM phiên và tự tạm dừng mỗi `10` ảnh để người dùng bấm tải chặng.

### F2. Tải & Quản lý Model AI Chịu lỗi (`modelManager.ts`)
- Tải model từ R2 Custom Domain cấu hình qua `VITE_MODEL_BASE_URL` theo đường dẫn gắn mã băm phiên bản (`/v1/...onnx`).
- Hỗ trợ nối tiếp khi rớt mạng qua HTTP header `Range: bytes=<offset>-` (tối đa 3 lần thử lại), kiểm tra toàn vẹn `SHA-256`, lưu bền vững trong OPFS để các lần mở sau nạp cục bộ `0 byte` mạng.
- Tự host đúng biến thể `.wasm` sử dụng thực tế từ bản `onnxruntime-web` mới nhất còn `< 25 MiB` ngay trong `dist/` (tránh `cdn.jsdelivr.net`); có nhánh dự phòng trỏ riêng `.jsep.wasm` sang R2 (`/ort/v1.x.x/`) nếu nâng cấp sau vượt `25 MiB`.

### F3. Giải mã Đa định dạng & Suy luận AI 2-Pass (`src/workers/imageDecoder.ts`, `inference.worker.ts`)
- Giữ tham chiếu `File` gốc trong `Map<itemId, File>` ngoài React state.
- **Chiến lược giải mã tối ưu đỉnh RAM**:
  - Ảnh thường (JPG/PNG/WebP/AVIF): `inference.worker.ts` decode từ `File` -> warp `1024x1024` -> gọi `ImageBitmap.close()` ngay lập tức trước khi chạy WebGPU; `optical.worker.ts` decode độc lập ở độ phân giải gốc (không giữ đồng thời 96 MB RGBA + WebGPU tensors).
  - Ảnh `.heic`/`.heif`: chỉ nạp động WASM `libheif-js` khi trình duyệt không giải mã gốc được; decode **1 lần duy nhất** và truyền zero-copy qua `MessageChannel` giữa 2 Worker.
- Chuẩn hóa đầu vào: dựng đúng chiều EXIF (`imageOrientation: 'from-image'`), chuyển sRGB (`premultiplyAlpha: 'none'`), lót nền xám `#808080` cho ảnh RGBA có sẵn alpha và giao $\alpha_{final} = \min(\alpha_{in}, \alpha_{pred})$ (có tùy chọn bỏ qua alpha cũ), thu phóng an toàn ảnh siêu phân giải (`> 6000px` Desktop / `> 4096px` Mobile), cô lập lỗi CMYK / file hỏng / `.svg`, trích khung 1 cho ảnh động.
- **Pass 1 (Global Direct Warp)**: Co giãn trực tiếp (*direct bilinear warp*, không letterbox) về `1024x1024`, chuẩn hóa ImageNet, áp dụng `sigmoid` nếu logits; cầu chì dò `NaN`/`Infinity` ở ảnh đầu tự fallback FP32/WASM.
- **Pass 2 (Safe Crop-to-Subject)**: Chỉ kích hoạt khi khung bao Pass 1 ($\alpha \ge 0.15$) chiếm `< 32%` diện tích, cạnh dài `> 1600px` và có 1 cụm chủ thể tập trung; nới lề `>= 22%` mỗi phía, hòa trộn cosine feather `16px`, hủy kết quả Pass 2 nếu $IoU < 0.55$ so với Pass 1.
- Worker chỉ trả mã trạng thái/lỗi định kiểu (`WorkerStatusCode` / `BatchErrorCode`), không trả văn bản hiển thị.

### F4. Hậu kỳ Quang học Độ phân giải gốc & Nén Ảnh Thuần Rust (`matte-core-wasm`, `optical.worker.ts`)
- Phóng mặt nạ về $(W, H)$ và tách dải biên chuyển tiếp (*Trimap Band*) bằng co/giãn $O(N)$ với $r = \text{clamp}(\text{round}(\max(W, H) \times 0.005), 4, 28)$.
- Chạy **Trimap-Constrained Fast Guided Filter** (Integral Image $O(N)$, SIMD): chỉ lọc trong dải biên, khóa cứng lõi $\alpha = 255$ và nền $\alpha = 0$.
- Chạy **Multi-Level Blur-Fusion Decontamination** trên pixel $0.01 < \alpha < 0.99$, kẹp mẫu số $\max(\alpha, 0.12)$ và kẹp lệch sắc độ chống nhiễu màu neon đầu sợi tóc.
- Khử đốm nhiễu cô lập (`< 12px`), tính sẵn `cleanAlphaBBox` ($\alpha \ge 12$), nén thẳng Straight-Alpha `RGBA8` thành PNG trong Rust (`png_encode.rs`) và lưu `/batch/<jobId>/<itemId>.base.png` + `.mask.lz4` vào OPFS; chỉ trả thumbnail `<= 300px` về UI.

### F5. Hàng đợi Lô $O(1)$ RAM, Đa Tab An toàn, Incognito & Phục hồi (`opfsSession.ts`, `batchOrchestrator.ts`, `BatchDropzone.tsx`, `BatchQueueGrid.tsx`, `RecoveryBanner.tsx`)
- Kéo-thả nhiều file/thư mục; chạy tuần tự bằng `Promise`/`MessageChannel` trong Worker để không bị throttle khi chuyển tab; cập nhật tiến độ lên `document.title` và tính ETA chính xác sau ảnh đầu tiên.
- Gắn cờ vàng `EMPTY_MASK_WARNING` ($\max(\alpha) < 0.05$) hoặc `FULL_MASK_WARNING` ($\min(\alpha) > 0.95$) trên thẻ ảnh để người dùng kiểm tra thủ công.
- **Chế độ Incognito (`In-Memory Bounded Batch`)**: Tự tạm dừng sau mỗi `10` ảnh và hiện nút CTA *"Download 10 images & Continue"* (đảm bảo user gesture, không bị trình duyệt chặn tải). Sau khi tải và xả buffer đầu ra khỏi RAM, giữ lại thumbnail `300px` kèm nhãn *Downloaded* và giữ nguyên `Map<itemId, File>` gốc (~0 byte RAM) để người dùng vẫn bấm mở cọ sửa lại bất kỳ ảnh nào ở chặng đã xả (tự tái nạp/chạy lại đơn lẻ từ `File` gốc).
- Bảo vệ đa tab bằng `navigator.locks` (`bg_job_<jobId>`): GC bỏ qua thư mục đang bị tab khác khóa; hiện `RecoveryBanner` cho lô gián đoạn `< 2 giờ`, tự xóa lô `> 2 giờ` hoặc đã tải xong.
- Bắt `WebGPU device.lost`: bảo toàn ảnh đã lưu OPFS và hiện CTA tải ngay các ảnh đã xong hoặc khởi tạo lại GPU chạy tiếp.

### F6. Đổi Preset E-Commerce Hàng loạt, Tải lẻ & Xuất ZIP từ Đĩa (`ExportPresetToolbar.tsx`, `crop_export.rs`, `zipExporter.ts`)
- Áp dụng hàng loạt trực tiếp từ `.base.png` + `cleanAlphaBBox` (không chạy lại AI):
  - **Auto-Trim**, **Padding** (`0%`, `5%`, `10%`, `15%`), **Tỷ lệ khung** (`Original`, `1:1`, `4:5`), **Màu nền** (Transparent, White `#FFFFFF`, tùy chọn màu), **Định dạng** (`PNG` qua crate `png` hoặc `JPG` qua crate `jpeg-encoder` thuần Rust).
- **Tải lẻ & Lô 1 ảnh**: Mọi thẻ ảnh và modal xem trước đều có nút tải lẻ theo Preset hiện tại. Nếu cả lô chỉ có đúng **1 ảnh hoàn tất**, nút tải chính trên toolbar xuất thẳng file `.png`/`.jpg` thay vì bọc vào `.zip`.
- **Xuất ZIP $O(1)$ RAM**: Tự xử lý trùng tên bằng hậu tố `-2`, `-3`; stream `client-zip` chế độ `STORE` vào OPFS `export.zip` qua `FileSystemSyncAccessHandle`, sau đó tải trực tiếp từ đĩa bằng `getFile()` + `URL.createObjectURL()` và thu hồi Object URL sau 60 giây.

### F7. Soi Viền & Cọ Tinh chỉnh Cục bộ `< 50ms` (`CompareViewport.tsx`, `BrushRefineModal.tsx`, `brush_refine.rs`)
- `CompareViewport`: Zoom/Pan, thanh trượt Before/After, chuyển nền soi viền (Caro, Đen `#000000`, Trắng `#FFFFFF`, Neon `#00FF66`).
- `BrushRefineModal`: Nạp ảnh gốc từ `Map<itemId, File>` và `.mask.lz4` từ OPFS (hoặc tái nạp từ `File` gốc ở Incognito nếu chặng đã xả); 3 chế độ cọ **Keep** (khôi phục pixel gốc), **Erase** ($\alpha = 0$), **Smart Edge** (chạy lại Guided Filter + Decontamination chỉ trên Dirty ROI + lề `24px`); lưu đè `.base.png` và `.mask.lz4` vào OPFS.

## 3. Lộ trình Triển khai & Tiêu chí Hoàn thành (Acceptance Criteria)

| Milestone | Phạm vi Bàn giao | Tiêu chí Nghiệm thu Bắt buộc (Definition of Done) |
|---|---|---|
| **M0: Hạ tầng, Model & Khung dự án** | Vite 7 + React 19 + TS + Biome + Vitest + `@cloudflare/vite-plugin`, workspace Rust `matte-core-wasm` (`.cargo/config.toml` đặt `+simd128` đúng dưới `[target.wasm32-unknown-unknown]`, thêm `jpeg-encoder`), đẩy `BiRefNet-lite` Mixed-FP16 + `MODNet`/`u2netp` lên R2 Custom Domain, cấu hình `_headers`, Cache Rule, CORS/CORP, WAF, tự host đúng biến thể ORT `.wasm`. | - `curl -I` URL model trả `CF-Cache-Status: HIT`, `Accept-Ranges: bytes`, `Cross-Origin-Resource-Policy: cross-origin`.<br>- Test 5 ảnh mẫu: output $\in [0, 1]$, `0` giá trị `NaN`.<br>- `cargo test` chạy xanh trên host CPU, `wasm-pack build` chạy xanh trên Windows `pwsh`, mọi file trong `dist/` `< 25 MiB`. |
| **M1: Probe, Model Manager & 2-Pass AI** | `i18n.ts`, `hardwareProbe.ts`, `modelManager.ts`, `src/workers/imageDecoder.ts`, `inference.worker.ts`, `HardwareStatusBadge.tsx`. | - Reload lần 2 nạp model từ OPFS `< 2s`, `0 byte` mạng.<br>- Ngắt mạng ở 50% tải model rồi bật lại: tự nối tiếp thành công qua `Range`.<br>- Ảnh chủ thể nhỏ ở góc và chân dung sát mép không lẹm viền/thủng tâm; Worker chỉ phát mã trạng thái `code`. |
| **M2: Lõi Quang học Rust/WASM** | `trimap_band.rs`, `guided_filter.rs`, `decontamination.rs`, `png_encode.rs`, `crop_export.rs` (JPG/PNG), `optical.worker.ts`. | - Trọn bộ hậu kỳ WASM + nén PNG cho ảnh `12MP` (`4000x3000`) chạy `< 450ms`.<br>- Ảnh tóc/áo trắng trên cả `#000000` và `#FFFFFF` không halo, lõi áo trắng giữ $\alpha = 255$, không nhiễu màu đầu tóc; xuất JPG thuần Rust sắc nét. |
| **M3: Hàng đợi $O(1)$ RAM, Locks & ZIP** | `opfsSession.ts`, `batchOrchestrator.ts`, `zipExporter.ts`, `BatchDropzone.tsx`, `BatchQueueGrid.tsx`, `RecoveryBanner.tsx`. | - Chạy liên tiếp **60 ảnh 4K** (trộn 1 file hỏng, 1 `.heic`, 2 file trùng tên) khi ẩn tab: JS Heap ổn định `< 450 MB`.<br>- Lô 1 ảnh tải thẳng `.png`/`.jpg`; lô nhiều ảnh xuất ZIP `> 500 MB` trên Chrome & Safari không spike RAM.<br>- Incognito tự dừng mỗi 10 ảnh chờ bấm tải và vẫn mở lại ảnh chặng trước từ `File` gốc; mở 2 tab song song không xung đột OPFS. |
| **M4: Cọ `< 50ms` & Preset E-Commerce** | `CompareViewport.tsx`, `BrushRefineModal.tsx`, `brush_refine.rs`, `ExportPresetToolbar.tsx`, tải lẻ từng ảnh. | - Quẹt cọ Keep / Erase / Smart Edge trên ảnh 4K cập nhật `< 50ms`; cọ Keep khôi phục đúng màu gốc.<br>- Đổi preset 30 ảnh sang *Auto-Trim + Padding 10% + 1:1 + Nền trắng* (PNG/JPG) sẵn sàng tải `< 5s` không chạy lại AI. |
| **M5: Kiểm thử Chéo, SEO & Ra mắt** | Test Chrome/Edge, Safari (macOS/iOS), Firefox, Incognito; HTML SEO cố định EN + JSON-LD `WebApplication` + switch VI; Cloudflare Web Analytics. | - Lighthouse Performance `> 95` (tải model bất đồng bộ không chặn hiển thị).<br>- Chạy 3 lô 30 ảnh liên tiếp không rò rỉ GPU/WASM và không còn file mồ côi OPFS. |
