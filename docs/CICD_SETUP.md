# Cloudflare CI/CD Setup Guide

Workflow tự động nằm tại [.github/workflows/ci-cd.yml](../.github/workflows/ci-cd.yml) gồm 3 job:
1. **`verify`** (mọi `push` và `pull_request`): chạy `cargo clippy -- -D warnings`, `cargo test`, `npm run lint` (Biome), `npm run test` (Vitest), `npm run build` (`wasm-pack` `+simd128` + lọc ORT `.wasm` + `tsc` + `vite build` + kiểm tra trần `< 25 MiB`), và `wrangler deploy --dry-run`.
2. **`deploy-preview`** (trên `pull_request` nội bộ): chạy `wrangler versions upload --preview-alias pr-<number>` tạo URL xem trước (lưu ý: Preview URL mặc định công khai).
3. **`deploy-production`** (khi `push` lên `main` hoặc chạy `workflow_dispatch`): deploy lên Cloudflare Workers Static Assets (`batch-background-remover`).

## 1. Tạo Cloudflare API Token (Quyền tối thiểu)
Trong **Cloudflare Dashboard → My Profile → API Tokens → Create Token**, chọn quyền:
- `Account → Workers Scripts: Edit`
- `Account → Account Settings: Read`
- (Tùy chọn nếu gắn Custom Domain cho Worker) `Zone → Workers Routes: Edit`

## 2. Cấu hình GitHub Secrets & Variables
- **Secrets** (Settings → Secrets and variables → Actions → Secrets):
  - `CLOUDFLARE_API_TOKEN`: API Token vừa tạo
  - `CLOUDFLARE_ACCOUNT_ID`: Account ID Cloudflare của bạn
- **Variables** (Settings → Secrets and variables → Actions → Variables):
  - `VITE_MODEL_BASE_URL`: URL R2 Custom Domain (không có `/` cuối)
  - `VITE_BIREFNET_MODEL_PATH`: đường dẫn `/v1/birefnet-lite-mixed-fp16-<sha8>.onnx`
  - `VITE_BIREFNET_MODEL_SHA256`: chuỗi SHA-256 đầy đủ của `BiRefNet-lite`
  - `VITE_FALLBACK_MODEL_PATH`: đường dẫn `/v1/u2netp-<sha8>.onnx`
  - `VITE_FALLBACK_MODEL_SHA256`: chuỗi SHA-256 đầy đủ của `u2netp`
  - `VITE_ORT_WASM_BASE_URL`: để trống (mặc định tự host `/ort/` cùng origin; chỉ điền nếu nâng cấp ORT vượt `25 MiB`)

## 3. Lệnh nạp nhanh bằng GitHub CLI (`gh`)
```pwsh
# Nạp Secrets (nhập token bảo mật qua stdin, không in ra lịch sử lệnh)
gh secret set CLOUDFLARE_ACCOUNT_ID --body "<YOUR_ACCOUNT_ID>"
gh secret set CLOUDFLARE_API_TOKEN

# Nạp Variables từ .env.local
Get-Content .env.local | Where-Object { $_ -match '^VITE_' } | ForEach-Object {
  $k, $v = $_ -split '=', 2
  gh variable set $k --body $v
}
```
