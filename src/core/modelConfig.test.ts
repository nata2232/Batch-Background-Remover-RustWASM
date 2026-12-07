import { describe, expect, it } from 'vitest';
import { resolveRuntimeAssetConfig } from './modelConfig';

describe('resolveRuntimeAssetConfig', () => {
  it('resolves versioned R2 model URLs and defaults ORT WASM to same-origin /ort/', () => {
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
    expect(cfg.ortWasmBaseUrl).toBe('/ort/');
  });

  it('supports R2 escape-hatch URL for ORT WASM when configured', () => {
    const cfg = resolveRuntimeAssetConfig({
      VITE_ORT_WASM_BASE_URL: 'https://models.example.com/ort/v1.31.1/',
    });

    expect(cfg.ortWasmBaseUrl).toBe('https://models.example.com/ort/v1.31.1/');
    expect(cfg.birefnet.url).toBeNull();
  });
});
