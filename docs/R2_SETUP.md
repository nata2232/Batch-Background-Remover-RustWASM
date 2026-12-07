# Cloudflare R2 Custom Domain Setup (Milestone 0)

Cấu hình bắt buộc cho bucket R2 lưu model ONNX (`models.yourdomain.com`, chi phí \$0/tháng):

## 1. Upload Model với Header Immutable
1. Xuất `BiRefNet-lite` Mixed-FP16 (MIT) bằng [export_birefnet_mixed_fp16.py](../scripts/export_birefnet_mixed_fp16.py) và chạy kiểm định 5 ảnh mẫu bằng [verify_onnx_model.py](../scripts/verify_onnx_model.py).
2. Upload model lên bucket R2 theo đường dẫn gắn mã băm (`/v1/<model-slug>-<sha8>.onnx`) kèm `Cache-Control`:
   ```pwsh
   npx wrangler r2 object put "<BUCKET>/v1/<model-slug>-<sha8>.onnx" `
     --remote `
     --file "models-local/release/<model-slug>-<sha8>.onnx" `
     --content-type "application/octet-stream" `
     --cache-control "public, max-age=31536000, immutable"
   ```
3. Làm tương tự cho model CPU fallback (`MODNet` hoặc `u2netp`, Apache-2.0) rồi cập nhật đường dẫn & `SHA-256` vào `.env.local` (dựa trên `.env.example`).

## 2. Ba Quy tắc Bắt buộc trên Cloudflare Dashboard
1. **Cache Rule (`models.yourdomain.com`)**:
   - Expression: `Hostname equals models.yourdomain.com`
   - Action: `Eligible for cache`, **Edge TTL = 1 year** (Ignore origin cache-control), bật **Smart Tiered Cache**.
2. **R2 CORS Policy + Response Header Transform Rule**:
   - R2 Bucket CORS:
     ```json
     [
       {
         "AllowedOrigins": [
           "https://yourdomain.com",
           "http://localhost:5173",
           "http://localhost:3000"
         ],
         "AllowedMethods": ["GET", "HEAD"],
         "AllowedHeaders": ["Range"],
         "ExposeHeaders": ["Content-Length", "Content-Range", "Accept-Ranges", "ETag"],
         "MaxAgeSeconds": 86400
       }
     ]
     ```
   - Transform Rule (Modify Response Header) cho `Hostname equals models.yourdomain.com`:
     - Set static `Cross-Origin-Resource-Policy: cross-origin` (bắt buộc để không bị chặn bởi `COEP: credentialless` / `require-corp`).
3. **WAF Custom Rule chống Hotlink**:
   - Expression: `(http.host eq "models.yourdomain.com") and not (http.referer contains "yourdomain.com" or http.referer contains "localhost")`
   - Action: **Block**.

## 3. Nghiệm thu M0 cho R2
Chạy kiểm định header tự động (chạy 2 lần để xác nhận Edge chuyển sang `HIT`):
```pwsh
npm run verify:r2 -- "https://models.yourdomain.com/v1/<model-slug>-<sha8>.onnx"
```
Đạt khi trả về `CF-Cache-Status: HIT`, `Accept-Ranges: bytes`, `Cross-Origin-Resource-Policy: cross-origin` và `Access-Control-Allow-Origin`.
