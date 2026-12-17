# Cloudflare R2 Custom Domain Setup (Production Hardened)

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
3. Làm tương tự cho model CPU fallback (`u2netp`, Apache-2.0), sau đó tính mã băm đầy đủ **64 ký tự hex `SHA-256`** và cấu hình vào `.env.local` (phát triển) / GitHub Repository Variables (CI/CD). Bản build production (`npm run verify:dist` và `modelManager.ts`) bắt buộc có `SHA-256` hợp lệ khi `VITE_MODEL_BASE_URL` được bật.

## 2. Ba Quy tắc Bắt buộc trên Cloudflare Dashboard
1. **Cache Rule (`models.yourdomain.com`)**:
   - Expression: `Hostname equals models.yourdomain.com`
   - Action: `Eligible for cache`, **Edge TTL = 1 year** (Ignore origin cache-control), bật **Smart Tiered Cache**.
2. **R2 CORS Policy (Production — Không cho phép `*` hay `localhost`) + Response Header Transform Rule**:
   - R2 Bucket CORS (chỉ liệt kê chính xác origin production; không mở `AllowedOrigins: ["*"]` và không gắn `localhost` vào bucket production — dùng bucket staging riêng cho dev cục bộ):
     ```json
     [
       {
         "AllowedOrigins": [
           "https://yourdomain.com"
         ],
         "AllowedMethods": ["GET", "HEAD"],
         "AllowedHeaders": ["Range", "If-Range"],
         "ExposeHeaders": ["Content-Length", "Content-Range", "Accept-Ranges", "ETag"],
         "MaxAgeSeconds": 86400
       }
     ]
     ```
   - Transform Rule (Modify Response Header) cho `Hostname equals models.yourdomain.com`:
     - Set static `Cross-Origin-Resource-Policy: cross-origin` (bắt buộc để không bị chặn bởi `COEP: credentialless` / `require-corp`).
     - Đảm bảo CDN trả kèm `Vary: Origin` khi phản hồi CORS để tránh nhiễm độc bộ nhớ đệm giữa các origin.
3. **WAF Custom Rule chống Hotlink (Bắt buộc neo tiền tố `starts_with`, CẤM dùng `contains`)**:
   - Expression:
     ```text
     (http.host eq "models.yourdomain.com") and not (starts_with(http.referer, "https://yourdomain.com/"))
     ```
   - Action: **Block**.
   - *Lưu ý bảo mật*: Tuyệt đối không dùng `http.referer contains "yourdomain.com"` hoặc cho phép `localhost` trong rule production vì có thể bị vượt rào đơn giản bằng URL kiểu `https://evil.example/?yourdomain.com` hoặc `https://evil.example/localhost`.

## 3. Nghiệm thu Header, CORS/CORP & WAF cho R2
Chạy kiểm định tự động với đúng origin production (tự làm nóng cache nếu lượt đầu `MISS`, kiểm tra `ACAO === origin`, `Vary: Origin`, `Access-Control-Expose-Headers`, và xác nhận WAF chặn cả Referer lạ, Referer giả mạo chuỗi con `contains`, lẫn Referer rỗng):
```pwsh
npm run verify:r2 -- "https://models.yourdomain.com/v1/<model-slug>-<sha8>.onnx" "https://yourdomain.com"
```
Đạt khi trả về `HTTP 206`, `CF-Cache-Status: HIT`, `Accept-Ranges: bytes`, `Cross-Origin-Resource-Policy: cross-origin`, `Access-Control-Allow-Origin` khớp chính xác origin (không phải `*`), `Vary` có `Origin`, `Access-Control-Expose-Headers` có `content-range` & `content-length`, và toàn bộ phép thử hotlink WAF trả `HTTP 403`.
