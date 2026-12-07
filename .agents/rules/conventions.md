---
trigger: always_on
description: Coding conventions, file boundaries, worker status/error code contracts, i18n rules, and UI design tokens for Batch Background Remover.
---

# Project Conventions

## 1. Quy ước Đặt tên
- **React Components**: `PascalCase.tsx` (`BatchQueueGrid.tsx`, `CompareViewport.tsx`); 1 component chính mỗi file.
- **Core TS Modules**: `camelCase.ts` (`hardwareProbe.ts`, `opfsSession.ts`, `i18n.ts`); hàm/biến `camelCase`; hằng số `UPPER_SNAKE_CASE`; types/interfaces `PascalCase` (không dùng tiền tố `I`).
- **Web Workers**: `<domain>.worker.ts` (`inference.worker.ts`, `optical.worker.ts`); helper nội bộ của Worker đặt trong `src/workers/` (`imageDecoder.ts`).
- **Rust (`crates/matte-core-wasm`)**: file và hàm `snake_case` (`trimap_band.rs`, `refine_dirty_roi`); struct/enum `PascalCase`; export sang JS qua `#[wasm_bindgen]`.
- **Đường dẫn OPFS cố định**:
  - Ảnh tách nền gốc Straight-Alpha: `/batch/<jobId>/<itemId>.base.png`
  - Mặt nạ đơn kênh nén nhanh: `/batch/<jobId>/<itemId>.mask.lz4`
  - Trạng thái phục hồi lô: `/batch/<jobId>/checkpoint.json`
  - File ZIP tạm xuất từ đĩa: `/batch/<jobId>/export.zip`
  - Web Lock của lô: `bg_job_<jobId>`
- **Tên file xuất**: Luôn đổi đuôi theo định dạng xuất (`.png` / `.jpg`); khi trùng tên trong lô ZIP, tự gắn hậu tố `-2`, `-3` (`IMG_0001.png`, `IMG_0001-2.png`). Nếu lô chỉ có đúng `1` ảnh hoàn tất, tải thẳng file `.png`/`.jpg` thay vì bọc `.zip`.
- **Model & Runtime R2 paths**:
  - Model CDN path: `/v<major>/<model-slug>-<sha8>.onnx` (qua biến môi trường `VITE_MODEL_BASE_URL`).
  - Nhánh dự phòng ORT `.wasm` (chỉ khi file `.jsep.wasm` vượt `25 MiB`): `/ort/v<x.y.z>/<filename>.wasm`.

## 2. Cấu trúc File & Ranh giới Kiến trúc
- `src/components/`: Chỉ chứa UI, state hiển thị nhẹ và gọi action từ `src/core/`. Cấm import `onnxruntime-web`, WASM core, `imageDecoder.ts` hoặc mở OPFS trực tiếp trong component.
- `src/core/`: Quản lý vòng đời lô, thăm dò phần cứng, lưu `Map<itemId, File>` ngoài React state, quản lý OPFS + `navigator.locks`, luồng ZIP và từ điển tĩnh `i18n.ts`.
- `src/workers/`: Toàn bộ giải mã ảnh lớn (`imageDecoder.ts`), ONNX session, gọi WASM và đọc/ghi `FileSystemSyncAccessHandle`. Mọi thông điệp Worker phải khai báo bằng discriminated union TypeScript, truyền `ArrayBuffer` trong danh sách `Transferable`, và **chỉ truyền mã hằng số (`code`)**, tuyệt đối không chứa văn bản hiển thị.
- `crates/matte-core-wasm/src/`: Mỗi file đảm nhiệm đúng 1 bước quang học/đóng gói; `lib.rs` chỉ làm tầng binding mỏng và ánh xạ bộ nhớ, không chứa logic thuật toán. `.cargo/config.toml` chỉ áp cờ `+simd128` cho `[target.wasm32-unknown-unknown]`.
- `public/`: Giữ `_headers` (COOP/COEP) và `public/fonts/` (tự host toàn bộ font).

## 3. Ngôn ngữ Giao diện (i18n) & SEO
- **HTML tĩnh cố định Tiếng Anh**: Giữ nguyên `<html lang="en">`, `<title>`, `<meta name="description">` và JSON-LD `WebApplication` bằng Tiếng Anh để tối ưu Global SEO cho bot tìm kiếm.
- **Chuyển ngữ phía Client (`src/core/i18n.ts`)**: Dùng từ điển tĩnh nhẹ (`en` mặc định, `vi` bổ trợ; không cài thư viện i18n nặng). Đọc `localStorage` (bọc trong `try/catch` để an toàn ở Incognito) rồi fallback theo `navigator.language` để chọn ngôn ngữ hiển thị.
- **Ánh xạ mã từ Worker**: Mọi `WorkerStatusCode` (ví dụ `HEIC_DECODING`, `PASS2_REFINING`, `OPTICAL_MATTING`) và `BatchErrorCode` được UI dịch tập trung qua `t(code, params)`.

## 4. Xử lý Lỗi & Quản trị Tài nguyên
- **Chuẩn hóa mã lỗi (`BatchErrorCode`)**:
  - Cấp độ ảnh (cô lập, không dừng lô): `DECODE_CMYK`, `DECODE_CORRUPT`, `DECODE_HEIC_FAILED`, `UNSUPPORTED_SVG`, `INFERENCE_FAILED`, `OPTICAL_FAILED`.
  - Cảnh báo chất lượng (gắn cờ vàng *Manual review needed* / *Cần kiểm tra thủ công*, không im lặng): `EMPTY_MASK_WARNING` (`max(alpha) < 0.05`), `FULL_MASK_WARNING` (`min(alpha) > 0.95`), `ANIMATED_FIRST_FRAME_EXTRACTED`, `DOWNSCALED_LARGE_IMAGE`.
  - Cấp độ phiên/hạ tầng: `QUOTA_EXCEEDED`, `WEBGPU_DEVICE_LOST`, `MODEL_NAN_DETECTED`, `MODEL_DOWNLOAD_FAILED`.
- **Quy tắc `try ... finally` bắt buộc**: Mọi `ImageBitmap.close()`, `ort.Tensor.dispose()`, `FileSystemSyncAccessHandle.close()` và `URL.revokeObjectURL()` phải nằm trong `finally`.
- **Chiến lược Fallback tự động**:
  - Gặp `QuotaExceededError` hoặc dung lượng trống `< 300 MB` (Incognito) -> chuyển `In-Memory Bounded Batch`, tự tạm dừng mỗi `10` ảnh để người dùng bấm CTA tải chặng trước khi xả buffer đầu ra khỏi RAM; vẫn giữ thumbnail `300px` + nhãn *Downloaded* + `Map<itemId, File>` gốc để cho phép mở cọ sửa lại khi cần.
  - Phát hiện `NaN`/`Infinity` ở ảnh đầu tiên -> hủy session WebGPU lỗi, khởi tạo lại FP32 hoặc WASM SIMD.
  - Phát hiện `WebGPU device.lost` -> đóng băng ảnh đã ghi OPFS, hiện banner tải ngay các ảnh đã xong hoặc khởi tạo lại GPU chạy tiếp.
  - Rớt mạng khi tải model -> nối tiếp bằng HTTP `Range: bytes=<offset>-` tối đa 3 lần trước khi trả `MODEL_DOWNLOAD_FAILED`.
- **Cấm `catch` rỗng**: Mọi ngoại lệ phải chuyển thành `BatchErrorCode` kèm log có tiền tố `[module][itemId]`.

## 5. Token UI & Màu sắc Cơ bản
Áp dụng giao diện **Dark-First Studio** (tránh lóa khi soi viền tóc/áo trắng, đạt tương phản WCAG AA):

| Nhóm Token | CSS Variable | Giá trị | Mục đích sử dụng |
|---|---|---|---|
| **Surface** | `--bg-canvas` | `#0B0D12` | Nền trang chính |
| **Surface** | `--bg-surface` | `#131720` | Card ảnh, dropzone, toolbar |
| **Surface** | `--bg-elevated` | `#1B2130` | Modal chỉnh cọ, popover, hover |
| **Border** | `--border-subtle` | `#262E40` | Đường viền chia vùng, khung thẻ |
| **Text** | `--text-primary` | `#F3F5F8` | Tiêu đề, nhãn chính |
| **Text** | `--text-secondary` | `#9AA4B8` | Metadata kích thước, ETA, ghi chú |
| **Action** | `--accent-primary` | `#3B82F6` | Nút CTA chính, thanh tiến độ lô |
| **Status** | `--status-ok` | `#10B981` | Tier 1 GPU Fast, ảnh hoàn tất |
| **Status** | `--status-warn` | `#F59E0B` | Tier 2/3, Incognito, cờ kiểm tra thủ công |
| **Status** | `--status-error` | `#EF4444` | File hỏng/CMYK, `WebGPU device.lost` |
| **Inspect BG** | `--inspect-checker-a` / `-b` | `#1E222B` / `#2A303D` | Nền caro `12px` mặc định trong `CompareViewport` |
| **Inspect BG** | `--inspect-black` / `-white` / `-neon` | `#000000` / `#FFFFFF` / `#00FF66` | Nền soi viền halo và rác alpha |
| **Brush** | `--brush-keep` / `-erase` / `-edge` | `#10B9818C` / `#EF44448C` / `#3B82F68C` | Lớp phủ nét cọ Keep / Erase / Smart Edge |

- **Typography & Sizing**: Dùng font sans tự host cho văn bản và monospace cho ETA, kích thước pixel, dung lượng file. Thumbnail trong `BatchQueueGrid` không vượt quá `300px`. Mọi nút tương tác phải có `min-h-[36px]` và `aria-label` rõ ràng.
