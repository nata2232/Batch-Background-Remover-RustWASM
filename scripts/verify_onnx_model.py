#!/usr/bin/env python3
"""
Milestone 0 ONNX numerical sanity check.
Runs 5 sample images (or 5 synthetic stress patterns if --images-dir is omitted)
through an ONNX segmentation model using Direct Bilinear Warp (no letterboxing),
verifying 0 NaN/Inf values and output range [0, 1] (or reporting logit activation).

Usage:
    pip install onnxruntime numpy pillow
    python scripts/verify_onnx_model.py --model models-local/release/birefnet-lite-mixed-fp16-xxxx.onnx
"""

import argparse
from pathlib import Path

import numpy as np
import onnxruntime as ort
from PIL import Image

IMAGENET_MEAN = np.array([0.485, 0.456, 0.406], dtype=np.float32).reshape(3, 1, 1)
IMAGENET_STD = np.array([0.229, 0.224, 0.225], dtype=np.float32).reshape(3, 1, 1)


def make_synthetic_samples(size: int) -> list[tuple[str, Image.Image]]:
    samples: list[tuple[str, Image.Image]] = []
    # 1. White object on dark backdrop
    arr = np.full((size, size, 3), 20, dtype=np.uint8)
    arr[size // 4 : 3 * size // 4, size // 4 : 3 * size // 4] = 245
    samples.append(("white_on_dark", Image.fromarray(arr)))

    # 2. High-contrast subject touching bottom border (tests non-letterbox direct warp)
    arr2 = np.full((size, size, 3), 235, dtype=np.uint8)
    arr2[size // 2 :, size // 3 : 2 * size // 3] = [30, 60, 140]
    samples.append(("bottom_edge_subject", Image.fromarray(arr2)))

    # 3. Small corner subject (Pass 2 candidate)
    arr3 = np.full((size, size, 3), 180, dtype=np.uint8)
    arr3[size // 12 : size // 4, size // 12 : size // 4] = [210, 40, 40]
    samples.append(("small_corner_subject", Image.fromarray(arr3)))

    # 4. Smooth gradient background + centered oval
    yy, xx = np.mgrid[0:size, 0:size]
    grad = np.clip((xx / max(size - 1, 1)) * 255, 0, 255).astype(np.uint8)
    arr4 = np.stack([grad, grad, np.full_like(grad, 128)], axis=-1)
    mask = ((xx - size / 2) ** 2 + (yy - size / 2) ** 2) < (size * 0.22) ** 2
    arr4[mask] = [25, 190, 120]
    samples.append(("gradient_with_circle", Image.fromarray(arr4)))

    # 5. Near-white product on light gray backdrop
    arr5 = np.full((size, size, 3), 215, dtype=np.uint8)
    arr5[size // 5 : 4 * size // 5, size // 3 : 2 * size // 3] = 250
    samples.append(("white_on_light_gray", Image.fromarray(arr5)))

    return samples


def load_samples(images_dir: Path | None, size: int) -> list[tuple[str, Image.Image]]:
    if images_dir is None:
        return make_synthetic_samples(size)

    paths = sorted(
        p for p in images_dir.iterdir() if p.suffix.lower() in {".jpg", ".jpeg", ".png", ".webp"}
    )[:5]
    if len(paths) < 5:
        raise SystemExit(f"Need at least 5 images in {images_dir}, found {len(paths)}")

    return [(p.name, Image.open(p).convert("RGB")) for p in paths]


def preprocess_direct_warp(img: Image.Image, target_w: int, target_h: int) -> np.ndarray:
    resized = img.resize((target_w, target_h), Image.Resampling.BILINEAR)
    arr = np.asarray(resized, dtype=np.float32) / 255.0
    chw = np.transpose(arr, (2, 0, 1))
    norm = (chw - IMAGENET_MEAN) / IMAGENET_STD
    return np.expand_dims(norm, axis=0)


def sigmoid(x: np.ndarray) -> np.ndarray:
    return 1.0 / (1.0 + np.exp(-np.clip(x, -80.0, 80.0)))


def main() -> None:
    parser = argparse.ArgumentParser(description="Verify ONNX model output range & zero NaNs")
    parser.add_argument("--model", required=True, type=Path, help="Path to .onnx model")
    parser.add_argument("--images-dir", type=Path, default=None, help="Optional folder with >=5 sample images")
    parser.add_argument("--size", type=int, default=1024, help="Model input resolution (default 1024)")
    parser.add_argument(
        "--output-index",
        type=int,
        default=None,
        help="Output tensor index to inspect (default: auto — 0 for u2net*, -1 for BiRefNet)",
    )
    args = parser.parse_args()

    session = ort.InferenceSession(str(args.model), providers=["CPUExecutionProvider"])
    input_meta = session.get_inputs()[0]
    outputs = session.get_outputs()
    if args.output_index is not None:
        out_idx = args.output_index
    elif "u2net" in args.model.name.lower():
        out_idx = 0
    else:
        out_idx = -1
    output_meta = outputs[out_idx]
    print(f"Input:  {input_meta.name} {input_meta.shape} ({input_meta.type})")
    print(f"Output: {output_meta.name} {output_meta.shape} ({output_meta.type})")

    samples = load_samples(args.images_dir, args.size)
    any_logits = False

    for name, img in samples:
        tensor = preprocess_direct_warp(img, args.size, args.size)
        raw = session.run([output_meta.name], {input_meta.name: tensor})[0]

        if not np.all(np.isfinite(raw)):
            raise SystemExit(f"FAIL [{name}]: NaN or Inf detected in model output!")

        raw_min = float(raw.min())
        raw_max = float(raw.max())
        is_prob = raw_min >= -1e-4 and raw_max <= 1.0 + 1e-4
        if not is_prob:
            any_logits = True
            prob = sigmoid(raw)
            print(
                f"OK [{name}]: logits=[{raw_min:.3f}, {raw_max:.3f}] -> sigmoid=[{prob.min():.4f}, {prob.max():.4f}]"
            )
        else:
            print(f"OK [{name}]: prob=[{raw_min:.4f}, {raw_max:.4f}]")

    print(
        "SUMMARY: PASS (0 NaN/Inf across 5 samples; "
        + ("apply sigmoid in inference.worker.ts)" if any_logits else "output already in [0, 1])")
    )


if __name__ == "__main__":
    main()
