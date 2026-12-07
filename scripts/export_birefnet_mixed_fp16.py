#!/usr/bin/env python3
"""
Convert an FP32 BiRefNet-lite ONNX model to WebGPU-safe Mixed-FP16.
Keeps I/O tensors and numerically sensitive ops (LayerNormalization, Softmax,
Resize, Sigmoid) in FP32 to prevent NaN overflows on integrated WebGPU drivers.

Usage:
    pip install onnx onnxconverter-common
    python scripts/export_birefnet_mixed_fp16.py \
        --input models-local/birefnet-lite-fp32.onnx \
        --out-dir models-local/release \
        --slug birefnet-lite-mixed-fp16
"""

import argparse
import hashlib
from pathlib import Path

import onnx
from onnxconverter_common import float16

SENSITIVE_FP32_OPS = [
    "LayerNormalization",
    "SimplifiedLayerNormalization",
    "Softmax",
    "Resize",
    "Sigmoid",
    "ReduceMean",
    "ReduceSum",
    "Pow",
    "Sqrt",
]


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def main() -> None:
    parser = argparse.ArgumentParser(description="Build Mixed-FP16 BiRefNet-lite ONNX")
    parser.add_argument("--input", required=True, type=Path, help="Path to FP32 ONNX model")
    parser.add_argument("--out-dir", required=True, type=Path, help="Output directory")
    parser.add_argument("--slug", default="birefnet-lite-mixed-fp16", help="Output model slug")
    args = parser.parse_args()

    model = onnx.load(str(args.input))
    mixed_model = float16.convert_float_to_float16(
        model,
        keep_io_types=True,
        op_block_list=SENSITIVE_FP32_OPS,
    )

    args.out_dir.mkdir(parents=True, exist_ok=True)
    temp_out = args.out_dir / f"{args.slug}.tmp.onnx"
    onnx.save(mixed_model, str(temp_out))

    full_sha = sha256_file(temp_out)
    short_sha = full_sha[:8]
    final_out = args.out_dir / f"{args.slug}-{short_sha}.onnx"
    temp_out.replace(final_out)

    size_mb = final_out.stat().st_size / (1024 * 1024)
    print(f"Saved:   {final_out} ({size_mb:.2f} MiB)")
    print(f"SHA-256: {full_sha}")
    print(f"R2 key:  v1/{final_out.name}")


if __name__ == "__main__":
    main()
