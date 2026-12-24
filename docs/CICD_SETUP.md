# Cloudflare Workers CI/CD Setup Guide

The automated GitHub Actions workflow lives at [`.github/workflows/ci-cd.yml`](../.github/workflows/ci-cd.yml) and runs three jobs:

1. **`verify`** (every `push` and `pull_request`): runs `cargo clippy --locked --all-targets -- -D warnings`, `cargo test --locked`, `npm audit --omit=dev --audit-level=high`, `npm run lint` (Biome), `npm run test` (Vitest), `wasm-pack build --release -- --locked`, `npm run prepare:ort`, `npm run typecheck`, `vite build`, `npm run verify:dist` (`< 25 MiB` cap, LGPL-3.0 isolation & notices, mandatory `SHA-256`, pinned CSP), `npm run test:golden` (WASM32 adversarial & bounded heap gate), and `wrangler deploy --dry-run`.
2. **`deploy-preview`** (internal pull requests): uploads a preview version via `wrangler versions upload --preview-alias pr-<number>` (note: Cloudflare preview URLs are public by default, and if you test live model loading on preview aliases, include the preview origin in your R2 CORS / WAF allowlist or verify against local/staging models).
3. **`deploy-production`** (on `push` to `main` or manual `workflow_dispatch`): deploys to Cloudflare Workers Static Assets (`batch-background-remover`).

## 1. Create a Minimal-Scope Cloudflare API Token

In **Cloudflare Dashboard → My Profile → API Tokens → Create Token**, grant only:
- `Account → Workers Scripts: Edit`
- `Account → Account Settings: Read`
- *(Optional, if attaching a Custom Domain route)* `Zone → Workers Routes: Edit`

## 2. Configure GitHub Secrets & Variables

- **Secrets** (*Settings → Secrets and variables → Actions → Repository secrets*, so both `deploy-preview` and `deploy-production` can access them — do not scope them solely to the `production` environment if you want PR previews enabled):
  - `CLOUDFLARE_API_TOKEN`: the minimal-scope API token created above
  - `CLOUDFLARE_ACCOUNT_ID`: your Cloudflare Account ID
- **Variables** (*Settings → Secrets and variables → Actions → Repository variables*):
  - `VITE_MODEL_BASE_URL`: your R2 Custom Domain origin (no trailing slash)
  - `VITE_BIREFNET_MODEL_PATH`: versioned path `/v1/birefnet-lite-mixed-fp16-<sha8>.onnx`
  - `VITE_BIREFNET_MODEL_SHA256`: full 64-character hex SHA-256 digest of `BiRefNet-lite`
  - `VITE_FALLBACK_MODEL_PATH`: versioned path `/v1/u2netp-<sha8>.onnx`
  - `VITE_FALLBACK_MODEL_SHA256`: full 64-character hex SHA-256 digest of `u2netp`
  - `VITE_SITE_URL` *(optional)*: custom site origin (`https://yourdomain.com`) to automatically rewrite `canonical`, Open Graph URLs, `robots.txt`, and `sitemap.xml` during build
  - `VITE_ORT_WASM_BASE_URL` *(optional)*: leave empty to serve self-hosted `/ort/v<ver>/` same-origin; set only if a future `onnxruntime-web` `.wasm` exceeds 25 MiB
  - `R2_VERIFY_ORIGIN` *(optional)*: explicit `Origin` header sent by manual `workflow_dispatch` runs with `verify_r2_cdn=true` (defaults to `VITE_SITE_URL`, then the default Workers origin)
  - `DISABLE_CF_DEPLOY` *(optional)*: set to `true` to temporarily skip Cloudflare deploys while still running the full `verify` job

## 3. Quick Setup via GitHub CLI (`gh`)

```bash
# Set Secrets (enter token via stdin so it stays out of shell history)
gh secret set CLOUDFLARE_ACCOUNT_ID --body "<YOUR_ACCOUNT_ID>"
gh secret set CLOUDFLARE_API_TOKEN

# Import VITE_* Variables from .env.local (bash/zsh)
grep '^VITE_' .env.local | while IFS='=' read -r k v; do
  [ -n "$v" ] && gh variable set "$k" --body "$v"
done
```

> **Forking note**: In `.github/workflows/ci-cd.yml`, `deploy-preview` and `deploy-production` guard against accidental deploys on external forks via `github.repository_owner`. If you fork this repository to deploy your own instance, update `github.repository_owner` (or remove that condition after setting your own Secrets and Variables) and configure `VITE_SITE_URL` + `wrangler.jsonc` name.
