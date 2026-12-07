---
name: build-feature
description: >-
  Execute the 4-step feature delivery workflow (Spec -> Code -> Error Check ->
  Browser Automation Verification) for Batch Background Remover. Use when
  implementing any Milestone task, UI component, Web Worker pipeline module,
  or Rust/WASM optical operator in this repository.
---

# Build Feature Workflow

Sao chép và bám sát checklist 4 bước dưới đây cho mọi tính năng hoặc hạng mục Milestone. Không bỏ qua bất kỳ bước nào.

```text
Task Progress:
- [ ] Bước 1: Đọc spec & chốt kế hoạch
- [ ] Bước 2: Triển khai code đúng kiến trúc
- [ ] Bước 3: Kiểm tra lỗi tĩnh, unit test & build
- [ ] Bước 4: Kiểm thử thực tế bằng Browser Automation (+ verify WebGPU thật nếu liên quan)
```

## Bước 1: Đọc Spec & Chốt Kế hoạch
1. Đọc `AGENTS.md`, `.agents/rules/conventions.md` và mục tương ứng trong `docs/PRD.md`.
2. Đọc toàn bộ file nguồn hiện có thuộc phạm vi thay đổi (Main Thread, Worker protocol, Rust crate).
3. Chốt kế hoạch ngắn gồm:
   - Danh sách file sẽ tạo/sửa.
   - Hợp đồng dữ liệu (`Transferable` `ArrayBuffer` / `MessageChannel`, mã trạng thái Worker, file OPFS đọc/ghi, hoặc signature `#[wasm_bindgen]`).
   - Edge cases và tiêu chí nghiệm thu (AC) cần chứng minh.

## Bước 2: Triển khai Code
1. Viết code đúng ranh giới kiến trúc:
   - Giải mã lớn & suy luận/hậu kỳ trong `src/workers/` (`imageDecoder.ts`, `inference.worker.ts`, `optical.worker.ts`).
   - Điều phối, OPFS/Locks, i18n và ZIP stream trong `src/core/`.
   - Xử lý pixel, nén Straight-Alpha PNG (`png`) và nén JPG (`jpeg-encoder`) trong `crates/matte-core-wasm/src/`.
   - Giao diện nhẹ trong `src/components/` (chỉ dùng thumbnail `<= 300px`, áp đúng UI tokens).
2. Tuân thủ tuyệt đối các Guardrails trong `AGENTS.md`:
   - Worker chỉ trả mã trạng thái/lỗi định kiểu (`code`), tuyệt đối không trả chuỗi văn bản hiển thị.
   - Ảnh thường decode tách biệt giữa 2 Worker (đóng `ImageBitmap` trước khi chạy GPU); riêng `.heic` decode 1 lần rồi transfer qua `MessageChannel`.
   - Bọc mọi `ImageBitmap.close()`, `ort.Tensor.dispose()`, `SyncAccessHandle.close()`, `URL.revokeObjectURL()` trong `try ... finally`.
   - Cô lập lỗi từng ảnh bằng `BatchErrorCode`, không làm dừng hàng đợi lô.

## Bước 3: Kiểm tra Lỗi (Static, Unit & Build Gate)
Chạy lần lượt các lệnh kiểm định thuộc phạm vi đã sửa; nếu lỗi phải sửa ngay và chạy lại cho tới khi xanh 100%:

1. **Nếu sửa Rust/WASM (`crates/matte-core-wasm/`)**:
   - Xác minh `crates/matte-core-wasm/.cargo/config.toml` chỉ đặt `+simd128` dưới `[target.wasm32-unknown-unknown]`.
   - `cargo clippy --manifest-path crates/matte-core-wasm/Cargo.toml -- -D warnings`
   - `cargo test --manifest-path crates/matte-core-wasm/Cargo.toml`
   - `wasm-pack build crates/matte-core-wasm --target web --release`
2. **Frontend / TypeScript (`src/`)**:
   - `npx tsc --noEmit`
   - `npm run lint` (`biome check .`)
   - `npm run test` (`vitest run`)
   - `npm run build`
3. **Kiểm tra ràng buộc triển khai**:
   - Xác minh mọi file trong `dist/` đều `< 25 MiB` và chỉ copy đúng biến thể `.wasm` của `onnxruntime-web` thực tế sử dụng (không thừa binary từ `node_modules`).
   - Xác minh không có vòng lặp pixel lớn trong JS/TS, không dùng `Canvas 2D` xuất PNG/JPG cuối, không gom ZIP vào `Blob` trong RAM, không hardcode domain model.

## Bước 4: Kiểm thử bằng Browser Automation (+ Cổng WebGPU Thật)
1. **Lớp A — Browser Automation E2E (Bắt buộc cho mọi tính năng)**:
   - Khởi động dev server (`npm run dev` hoặc `npx wrangler dev`) và mở `http://localhost:<PORT>` bằng **Browser Automation** (`browser` subagent).
   - Kiểm tra kỹ thuật nền: `0` uncaught Console error, `0` failed asset/WASM request, kiểm tra `window.crossOriginIsolated`, kiểm tra HTML tĩnh giữ `<html lang="en">` + chuyển đổi EN/VI mượt.
   - Kiểm tra `HardwareStatusBadge` hiển thị đúng Tier (chấp nhận Tier 3 CPU fallback nếu trình duyệt headless không có GPU adapter thật).
   - Thực hiện luồng E2E: upload 1 ảnh (xác minh tải thẳng `.png`/`.jpg`, không bọc `.zip`) và nhiều ảnh (gồm file lỗi/trùng tên), kiểm tra `CompareViewport` (Checker / Đen / Trắng / Neon), cọ Keep/Erase/Smart Edge, Export Preset, tải ZIP và trạng thái OPFS sạch sau khi hoàn tất.
2. **Lớp B — Cổng Verify WebGPU Thật (Bắt buộc khi chạm M1/M2/M3/M5 GPU pipeline)**:
   - Nếu Browser Automation chạy headless thiếu hardware GPU, phải ghi rõ mục kiểm thử trên trình duyệt Desktop có WebGPU thật (`Tier 1: GPU Fast`) để xác nhận: `shader-f16`, cầu chì `NaN`, phục hồi `device.lost`, benchmark hậu kỳ `12MP < 450ms` và lô 60 ảnh 4K ổn định `< 450 MB` JS Heap.
3. Đối chiếu bằng chứng trực quan/log với tiêu chí hoàn thành (AC) trong `docs/PRD.md`. Khi mọi bước đều xanh 100%, tạo commit Git nguyên tử theo Conventional Commits ghi lại bước tiến bộ vừa hoàn tất (tuyệt đối không commit `.env.local`, `models-local/`, `dist/` hay `public/ort/`).
