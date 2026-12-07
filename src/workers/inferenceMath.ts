export const IMAGENET_MEAN = [0.485, 0.456, 0.406] as const;
export const IMAGENET_STD = [0.229, 0.224, 0.225] as const;

export const PASS2_ALPHA_THRESHOLD = 0.15;
export const PASS2_MAX_AREA_RATIO = 0.32;
export const PASS2_MIN_AREA_RATIO = 0.002;
export const PASS2_MIN_LONG_EDGE_PX = 1600;
export const PASS2_MARGIN_RATIO = 0.22;
export const PASS2_MIN_IOU = 0.55;
export const PASS2_FEATHER_PX = 16;

export const EMPTY_MASK_MAX_THRESHOLD = 0.05;
export const FULL_MASK_MIN_THRESHOLD = 0.95;

export interface PreprocessedTensor {
  tensor: Float32Array;
  hadExistingAlpha: boolean;
  inputAlpha: Uint8Array | null;
}

export interface NormalizedMaskOutput {
  mask: Float32Array;
  hasNonFinite: boolean;
  appliedSigmoid: boolean;
  minAlpha: number;
  maxAlpha: number;
}

export interface Pass2CropPlan {
  sx: number;
  sy: number;
  sw: number;
  sh: number;
  nx0: number;
  ny0: number;
  nx1: number;
  ny1: number;
  subjectAreaRatio: number;
}

/**
 * Converts straight RGBA8 pixels directly into NCHW [1, 3, H, W] ImageNet-normalized Float32 tensor.
 * If any pixel has alpha < 255, pre-composites RGB over neutral gray (#808080) to avoid
 * transparent garbage RGB values confusing segmentation models.
 */
export function rgbaToImageNetChw(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
): PreprocessedTensor {
  const pixelCount = width * height;
  let hadExistingAlpha = false;
  for (let i = 3; i < rgba.length; i += 4) {
    if ((rgba[i] ?? 255) < 255) {
      hadExistingAlpha = true;
      break;
    }
  }

  const tensor = new Float32Array(3 * pixelCount);
  const inputAlpha = hadExistingAlpha ? new Uint8Array(pixelCount) : null;
  const gOffset = pixelCount;
  const bOffset = pixelCount * 2;

  const inv255 = 1 / 255;
  const invStdR = 1 / IMAGENET_STD[0];
  const invStdG = 1 / IMAGENET_STD[1];
  const invStdB = 1 / IMAGENET_STD[2];

  for (let i = 0; i < pixelCount; i++) {
    const base = i * 4;
    let r = rgba[base] ?? 0;
    let g = rgba[base + 1] ?? 0;
    let b = rgba[base + 2] ?? 0;
    const a = rgba[base + 3] ?? 255;

    if (inputAlpha) {
      inputAlpha[i] = a;
      if (a < 255) {
        const af = a * inv255;
        const invAf = 1 - af;
        r = r * af + 128 * invAf;
        g = g * af + 128 * invAf;
        b = b * af + 128 * invAf;
      }
    }

    tensor[i] = (r * inv255 - IMAGENET_MEAN[0]) * invStdR;
    tensor[gOffset + i] = (g * inv255 - IMAGENET_MEAN[1]) * invStdG;
    tensor[bOffset + i] = (b * inv255 - IMAGENET_MEAN[2]) * invStdB;
  }

  return { tensor, hadExistingAlpha, inputAlpha };
}

/**
 * Validates finite values (NaN/Infinity fuse), applies sigmoid if output is logits,
 * and returns normalized [0, 1] alpha mask along with min/max quality stats.
 */
export function normalizeModelOutput(raw: Float32Array): NormalizedMaskOutput {
  const len = raw.length;
  let rawMin = Number.POSITIVE_INFINITY;
  let rawMax = Number.NEGATIVE_INFINITY;

  for (let i = 0; i < len; i++) {
    const v = raw[i] ?? Number.NaN;
    if (!Number.isFinite(v)) {
      return {
        mask: new Float32Array(0),
        hasNonFinite: true,
        appliedSigmoid: false,
        minAlpha: 0,
        maxAlpha: 0,
      };
    }
    if (v < rawMin) rawMin = v;
    if (v > rawMax) rawMax = v;
  }

  const appliedSigmoid = rawMin < -1e-3 || rawMax > 1 + 1e-3;
  const mask = new Float32Array(len);
  let minAlpha = 1;
  let maxAlpha = 0;

  if (appliedSigmoid) {
    for (let i = 0; i < len; i++) {
      const clamped = Math.max(-80, Math.min(80, raw[i] ?? 0));
      const p = 1 / (1 + Math.exp(-clamped));
      mask[i] = p;
      if (p < minAlpha) minAlpha = p;
      if (p > maxAlpha) maxAlpha = p;
    }
  } else {
    for (let i = 0; i < len; i++) {
      const p = Math.max(0, Math.min(1, raw[i] ?? 0));
      mask[i] = p;
      if (p < minAlpha) minAlpha = p;
      if (p > maxAlpha) maxAlpha = p;
    }
  }

  return { mask, hasNonFinite: false, appliedSigmoid, minAlpha, maxAlpha };
}

/**
 * Intersects predicted alpha mask with original image alpha: alpha_final = min(alpha_in, alpha_pred).
 */
export function intersectWithInputAlpha(mask: Float32Array, inputAlpha: Uint8Array): void {
  const len = Math.min(mask.length, inputAlpha.length);
  const inv255 = 1 / 255;
  for (let i = 0; i < len; i++) {
    const inA = (inputAlpha[i] ?? 255) * inv255;
    const pred = mask[i] ?? 0;
    if (inA < pred) {
      mask[i] = inA;
    }
  }
}

/**
 * Determines whether Safe Pass 2 (Crop-to-Subject) should trigger:
 * - Long edge > 1600px
 * - Subject BBox (alpha >= 0.15) area < 32% of total image (and > 0.2% to ignore specks)
 * - Subject is a focused cluster (not scattered into opposite far corners of the frame)
 * Expands the crop box by >= 22% margin on every side, clamped to image bounds.
 */
export function evaluatePass2Candidate(
  mask: Float32Array,
  maskW: number,
  maskH: number,
  origW: number,
  origH: number,
): Pass2CropPlan | null {
  if (Math.max(origW, origH) <= PASS2_MIN_LONG_EDGE_PX) {
    return null;
  }

  let minX = maskW;
  let minY = maskH;
  let maxX = -1;
  let maxY = -1;
  let fgPixels = 0;

  // Track corner occupancy to detect scattered multi-corner subjects
  const cornerW = Math.max(1, Math.floor(maskW * 0.15));
  const cornerH = Math.max(1, Math.floor(maskH * 0.15));
  let cTL = 0;
  let cTR = 0;
  let cBL = 0;
  let cBR = 0;

  for (let y = 0; y < maskH; y++) {
    const rowOffset = y * maskW;
    for (let x = 0; x < maskW; x++) {
      if ((mask[rowOffset + x] ?? 0) >= PASS2_ALPHA_THRESHOLD) {
        fgPixels++;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;

        if (x < cornerW && y < cornerH) cTL++;
        else if (x >= maskW - cornerW && y < cornerH) cTR++;
        else if (x < cornerW && y >= maskH - cornerH) cBL++;
        else if (x >= maskW - cornerW && y >= maskH - cornerH) cBR++;
      }
    }
  }

  if (maxX < minX || maxY < minY || fgPixels === 0) {
    return null;
  }

  const bboxW = maxX - minX + 1;
  const bboxH = maxY - minY + 1;
  const totalPixels = maskW * maskH;
  const subjectAreaRatio = (bboxW * bboxH) / totalPixels;

  if (subjectAreaRatio >= PASS2_MAX_AREA_RATIO || subjectAreaRatio < PASS2_MIN_AREA_RATIO) {
    return null;
  }

  // Reject scattered layouts spanning >= 3 corners or sparse fragmented bbox (< 12% fill)
  const occupiedCorners = [cTL, cTR, cBL, cBR].filter((n) => n > 16).length;
  const bboxFillRatio = fgPixels / (bboxW * bboxH);
  if (occupiedCorners >= 3 || bboxFillRatio < 0.12) {
    return null;
  }

  // Map bbox to original pixel coordinates and expand by >= 22% margin per side
  const scaleX = origW / maskW;
  const scaleY = origH / maskH;
  const rawX0 = minX * scaleX;
  const rawY0 = minY * scaleY;
  const rawX1 = (maxX + 1) * scaleX;
  const rawY1 = (maxY + 1) * scaleY;
  const rawW = rawX1 - rawX0;
  const rawH = rawY1 - rawY0;

  const marginX = Math.max(rawW * PASS2_MARGIN_RATIO, origW * 0.04);
  const marginY = Math.max(rawH * PASS2_MARGIN_RATIO, origH * 0.04);

  const sx = Math.max(0, Math.floor(rawX0 - marginX));
  const sy = Math.max(0, Math.floor(rawY0 - marginY));
  const ex = Math.min(origW, Math.ceil(rawX1 + marginX));
  const ey = Math.min(origH, Math.ceil(rawY1 + marginY));
  const sw = ex - sx;
  const sh = ey - sy;

  if (sw < 64 || sh < 64) {
    return null;
  }

  return {
    sx,
    sy,
    sw,
    sh,
    nx0: sx / origW,
    ny0: sy / origH,
    nx1: ex / origW,
    ny1: ey / origH,
    subjectAreaRatio,
  };
}

function sampleBilinear(data: Float32Array, w: number, h: number, u: number, v: number): number {
  const x = Math.max(0, Math.min(w - 1, u * (w - 1)));
  const y = Math.max(0, Math.min(h - 1, v * (h - 1)));
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const x1 = Math.min(w - 1, x0 + 1);
  const y1 = Math.min(h - 1, y0 + 1);
  const fx = x - x0;
  const fy = y - y0;

  const v00 = data[y0 * w + x0] ?? 0;
  const v10 = data[y0 * w + x1] ?? 0;
  const v01 = data[y1 * w + x0] ?? 0;
  const v11 = data[y1 * w + x1] ?? 0;

  const top = v00 + (v10 - v00) * fx;
  const bot = v01 + (v11 - v01) * fx;
  return top + (bot - top) * fy;
}

/**
 * Computes binary IoU (threshold 0.5) between Pass 1 and Pass 2 inside the crop region.
 */
export function computeCropIoU(
  pass1Mask: Float32Array,
  maskW: number,
  maskH: number,
  pass2Mask: Float32Array,
  p2W: number,
  p2H: number,
  crop: Pass2CropPlan,
): number {
  const xStart = Math.max(0, Math.floor(crop.nx0 * maskW));
  const yStart = Math.max(0, Math.floor(crop.ny0 * maskH));
  const xEnd = Math.min(maskW, Math.ceil(crop.nx1 * maskW));
  const yEnd = Math.min(maskH, Math.ceil(crop.ny1 * maskH));

  const spanX = Math.max(1e-6, crop.nx1 - crop.nx0);
  const spanY = Math.max(1e-6, crop.ny1 - crop.ny0);

  let intersection = 0;
  let union = 0;

  for (let y = yStart; y < yEnd; y++) {
    const ny = (y + 0.5) / maskH;
    const v = (ny - crop.ny0) / spanY;
    const rowOffset = y * maskW;
    for (let x = xStart; x < xEnd; x++) {
      const nx = (x + 0.5) / maskW;
      const u = (nx - crop.nx0) / spanX;
      const p1 = (pass1Mask[rowOffset + x] ?? 0) >= 0.5;
      const p2 = sampleBilinear(pass2Mask, p2W, p2H, u, v) >= 0.5;
      if (p1 && p2) intersection++;
      if (p1 || p2) union++;
    }
  }

  return union === 0 ? 1 : intersection / union;
}

/**
 * Blends Pass 2 mask back into Pass 1 mask coordinates with a smooth cosine feather
 * along internal crop boundaries (edges touching full-image borders remain unfeathered).
 */
export function blendPass2WithCosineFeather(
  pass1Mask: Float32Array,
  maskW: number,
  maskH: number,
  pass2Mask: Float32Array,
  p2W: number,
  p2H: number,
  crop: Pass2CropPlan,
  featherPx = PASS2_FEATHER_PX,
): Float32Array {
  const out = new Float32Array(pass1Mask);
  const xStart = Math.max(0, Math.floor(crop.nx0 * maskW));
  const yStart = Math.max(0, Math.floor(crop.ny0 * maskH));
  const xEnd = Math.min(maskW, Math.ceil(crop.nx1 * maskW));
  const yEnd = Math.min(maskH, Math.ceil(crop.ny1 * maskH));

  const spanX = Math.max(1e-6, crop.nx1 - crop.nx0);
  const spanY = Math.max(1e-6, crop.ny1 - crop.ny0);

  const featherLeft = crop.nx0 > 1e-4;
  const featherRight = crop.nx1 < 1 - 1e-4;
  const featherTop = crop.ny0 > 1e-4;
  const featherBottom = crop.ny1 < 1 - 1e-4;

  const ramp = (dist: number): number => {
    if (featherPx <= 0 || dist >= featherPx) return 1;
    if (dist <= 0) return 0;
    return 0.5 * (1 - Math.cos((Math.PI * dist) / featherPx));
  };

  for (let y = yStart; y < yEnd; y++) {
    const ny = (y + 0.5) / maskH;
    const v = (ny - crop.ny0) / spanY;
    const wyTop = featherTop ? ramp(y - yStart + 0.5) : 1;
    const wyBot = featherBottom ? ramp(yEnd - 0.5 - y) : 1;
    const wy = Math.min(wyTop, wyBot);
    const rowOffset = y * maskW;

    for (let x = xStart; x < xEnd; x++) {
      const nx = (x + 0.5) / maskW;
      const u = (nx - crop.nx0) / spanX;
      const wxLeft = featherLeft ? ramp(x - xStart + 0.5) : 1;
      const wxRight = featherRight ? ramp(xEnd - 0.5 - x) : 1;
      const weight = Math.min(wxLeft, wxRight, wy);

      const p1 = pass1Mask[rowOffset + x] ?? 0;
      const p2 = sampleBilinear(pass2Mask, p2W, p2H, u, v);
      out[rowOffset + x] = p1 + (p2 - p1) * weight;
    }
  }

  return out;
}
