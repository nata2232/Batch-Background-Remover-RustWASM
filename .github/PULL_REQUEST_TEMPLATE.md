## Summary

<!-- Briefly describe what this PR changes and why. -->

## Type of Change

- [ ] Bug fix (`fix`)
- [ ] New feature (`feat`)
- [ ] Performance / matting quality improvement
- [ ] Documentation / CI / Maintenance (`docs`, `ci`, `chore`)

## Verification Checklist

- [ ] `cargo clippy --locked --manifest-path crates/matte-core-wasm/Cargo.toml --all-targets -- -D warnings`
- [ ] `cargo test --locked --manifest-path crates/matte-core-wasm/Cargo.toml`
- [ ] `npm run lint` (Biome) & `npm run typecheck`
- [ ] `npm run test` (Vitest)
- [ ] `npm run build` (`< 25 MiB` asset cap, LGPL-3.0 isolation & notices, pinned CSP)
- [ ] `npm run test:golden` (WASM32 golden regression & bounded heap gate)
- [ ] `npm run deploy:dry-run`
- [ ] No `unsafe` added to Rust, no heavy pixel loops on Main Thread/JS, and EN/VI parity maintained in `src/core/i18n.ts`
