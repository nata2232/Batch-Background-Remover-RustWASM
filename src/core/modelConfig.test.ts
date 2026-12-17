import { describe, expect, it, vi } from 'vitest';
import { isAllowedAssetUrl, isValidSha256Hex, resolveRuntimeAssetConfig } from './modelConfig';

describe('resolveRuntimeAssetConfig', () => {
  it('resolves versioned R2 model URLs and defaults ORT WASM to versioned /ort/v1.25.1/', () => {
    const cfg = resolveRuntimeAssetConfig({
      VITE_MODEL_BASE_URL: 'https://models.example.com/',
      VITE_BIREFNET_MODEL_PATH: 'v1/birefnet-lite-mixed-fp16-9f4c2a10.onnx',
      VITE_BIREFNET_MODEL_SHA256: 'ABCDEF1234',
      VITE_FALLBACK_MODEL_PATH: '/v1/u2netp-11223344.onnx',
      VITE_FALLBACK_MODEL_SHA256: '99887766',
    });

    expect(cfg.modelBaseUrl).toBe('https://models.example.com');
    expect(cfg.birefnet.url).toBe(
      'https://models.example.com/v1/birefnet-lite-mixed-fp16-9f4c2a10.onnx',
    );
    expect(cfg.birefnet.sha256).toBe('abcdef1234');
    expect(cfg.cpuFallback.url).toBe('https://models.example.com/v1/u2netp-11223344.onnx');
    expect(cfg.ortWasmBaseUrl).toBe('/ort/v1.25.1/');
  });

  it('respects VITE_ORT_VERSION and supports empty version fallback to /ort/', () => {
    expect(resolveRuntimeAssetConfig({ VITE_ORT_VERSION: '1.26.0' }).ortWasmBaseUrl).toBe(
      '/ort/v1.26.0/',
    );
    expect(resolveRuntimeAssetConfig({ VITE_ORT_VERSION: '' }).ortWasmBaseUrl).toBe('/ort/');
  });

  it('supports R2 escape-hatch URL for ORT WASM when configured', () => {
    const cfg = resolveRuntimeAssetConfig({
      VITE_ORT_WASM_BASE_URL: 'https://models.example.com/ort/v1.31.1/',
    });

    expect(cfg.ortWasmBaseUrl).toBe('https://models.example.com/ort/v1.31.1/');
    expect(cfg.birefnet.url).toBeNull();
  });

  it('rejects insecure remote http:, javascript:, and traversal URLs while allowing localhost', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(isAllowedAssetUrl('https://models.example.com/v1/model.onnx')).toBe(true);
      expect(isAllowedAssetUrl('http://localhost:8787/v1/model.onnx')).toBe(true);
      expect(isAllowedAssetUrl('http://127.0.0.1:8787/v1/model.onnx')).toBe(true);
      expect(isAllowedAssetUrl('/ort/v1.25.1/')).toBe(true);

      expect(isAllowedAssetUrl('http://evil.example.com/model.onnx')).toBe(false);
      expect(isAllowedAssetUrl('javascript:alert(1)')).toBe(false);
      expect(isAllowedAssetUrl('//evil.example.com/model.onnx')).toBe(false);
      expect(isAllowedAssetUrl('/ort/../secret')).toBe(false);

      const insecureCfg = resolveRuntimeAssetConfig({
        VITE_MODEL_BASE_URL: 'http://evil.example.com',
        VITE_BIREFNET_MODEL_PATH: 'v1/model.onnx',
        VITE_ORT_WASM_BASE_URL: 'http://evil.example.com/ort/',
      });
      expect(insecureCfg.modelBaseUrl).toBe('');
      expect(insecureCfg.birefnet.url).toBeNull();
      expect(insecureCfg.ortWasmBaseUrl).toBe('/ort/v1.25.1/');

      const localCfg = resolveRuntimeAssetConfig({
        VITE_MODEL_BASE_URL: 'http://localhost:8787/',
        VITE_BIREFNET_MODEL_PATH: 'v1/model.onnx',
      });
      expect(localCfg.birefnet.url).toBe('http://localhost:8787/v1/model.onnx');
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('validates 64-character hexadecimal SHA-256 digests', () => {
    expect(isValidSha256Hex('a'.repeat(64))).toBe(true);
    expect(isValidSha256Hex('A'.repeat(64))).toBe(true);
    expect(isValidSha256Hex('a'.repeat(63))).toBe(false);
    expect(isValidSha256Hex('g'.repeat(64))).toBe(false);
  });
});
