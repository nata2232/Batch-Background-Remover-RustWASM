import { describe, expect, it } from 'vitest';
import {
  blendPass2WithCosineFeather,
  computeCropIoU,
  evaluatePass2Candidate,
  intersectWithInputAlpha,
  normalizeModelOutput,
  PASS2_MIN_IOU,
  rgbaToImageNetChw,
} from './inferenceMath';

describe('inferenceMath', () => {
  it('pre-composites transparent RGBA over neutral gray #808080 and preserves input alpha', () => {
    // 2x1 pixels: pixel 0 fully transparent with black RGB, pixel 1 opaque white
    const rgba = new Uint8ClampedArray([0, 0, 0, 0, 255, 255, 255, 255]);
    const res = rgbaToImageNetChw(rgba, 2, 1);

    expect(res.hadExistingAlpha).toBe(true);
    expect(res.inputAlpha).toEqual(new Uint8Array([0, 255]));
    // Pixel 0 should become ~128/255 ≈ 0.502 before ImageNet normalization (not 0/255)
    const expectedR0 = (128 / 255 - 0.485) / 0.229;
    expect(res.tensor[0]).toBeCloseTo(expectedR0, 3);
  });

  it('detects NaN/Infinity immediately in model output fuse', () => {
    const bad = new Float32Array([0.1, Number.NaN, 0.9]);
    const res = normalizeModelOutput(bad);
    expect(res.hasNonFinite).toBe(true);
  });

  it('applies sigmoid to raw logits and leaves probability outputs in [0, 1]', () => {
    const logits = new Float32Array([-10, 0, 10]);
    const sig = normalizeModelOutput(logits);
    expect(sig.hasNonFinite).toBe(false);
    expect(sig.appliedSigmoid).toBe(true);
    expect(sig.mask[0]).toBeLessThan(0.001);
    expect(sig.mask[1]).toBeCloseTo(0.5, 5);
    expect(sig.mask[2]).toBeGreaterThan(0.999);

    const probs = new Float32Array([0.0, 0.4, 1.0]);
    const probRes = normalizeModelOutput(probs);
    expect(probRes.appliedSigmoid).toBe(false);
    expect(probRes.minAlpha).toBe(0);
    expect(probRes.maxAlpha).toBe(1);
  });

  it('triggers Pass 2 for a small corner subject on >1600px image with >=22% margin', () => {
    const maskW = 128;
    const maskH = 128;
    const mask = new Float32Array(maskW * maskH);
    // Small 24x24 square in top-left corner (~3.5% area < 32%)
    for (let y = 10; y < 34; y++) {
      for (let x = 10; x < 34; x++) {
        mask[y * maskW + x] = 0.95;
      }
    }

    const plan = evaluatePass2Candidate(mask, maskW, maskH, 4000, 3000);
    expect(plan).not.toBeNull();
    expect(plan?.subjectAreaRatio).toBeLessThan(0.32);
    // Original raw subject width = 24/128 * 4000 = 750px; with >=22% margin per side sw > 750 * 1.44
    expect(plan?.sw).toBeGreaterThan(750 * 1.4);
  });

  it('skips Pass 2 when image <= 1600px or subject occupies >= 32% area', () => {
    const maskW = 64;
    const maskH = 64;
    const smallMask = new Float32Array(maskW * maskH);
    for (let y = 5; y < 15; y++) {
      for (let x = 5; x < 15; x++) {
        smallMask[y * maskW + x] = 1;
      }
    }
    expect(evaluatePass2Candidate(smallMask, maskW, maskH, 1200, 900)).toBeNull();

    const bigMask = new Float32Array(maskW * maskH);
    for (let y = 8; y < 56; y++) {
      for (let x = 8; x < 56; x++) {
        bigMask[y * maskW + x] = 1;
      }
    }
    expect(evaluatePass2Candidate(bigMask, maskW, maskH, 4000, 3000)).toBeNull();
  });

  it('rejects low-IoU Pass 2 hallucination and blends high-IoU Pass 2 smoothly', () => {
    const w = 64;
    const h = 64;
    const pass1 = new Float32Array(w * h);
    for (let y = 16; y < 32; y++) {
      for (let x = 16; x < 32; x++) {
        pass1[y * w + x] = 1;
      }
    }
    const crop = evaluatePass2Candidate(pass1, w, h, 3200, 3200);
    expect(crop).not.toBeNull();
    if (!crop) return;

    // Hollowed Pass 2 (all zeros) must fail IoU < 0.55
    const hollowed = new Float32Array(64 * 64);
    const badIoU = computeCropIoU(pass1, w, h, hollowed, 64, 64, crop);
    expect(badIoU).toBeLessThan(PASS2_MIN_IOU);

    // Matching Pass 2 (all 1s on matching region) must pass IoU and feather cleanly
    const pass2Good = new Float32Array(64 * 64).fill(1);
    const blended = blendPass2WithCosineFeather(pass1, w, h, pass2Good, 64, 64, crop, 8);
    expect(blended[24 * w + 24]).toBeGreaterThan(0.95);
    expect(blended[0]).toBe(0);
  });

  it('intersects predicted mask with existing alpha channel', () => {
    const pred = new Float32Array([0.9, 0.3, 0.8]);
    const inputA = new Uint8Array([0, 255, 128]);
    intersectWithInputAlpha(pred, inputA);
    expect(pred[0]).toBe(0);
    expect(pred[1]).toBeCloseTo(0.3, 5);
    expect(pred[2]).toBeCloseTo(128 / 255, 3);
  });
});
