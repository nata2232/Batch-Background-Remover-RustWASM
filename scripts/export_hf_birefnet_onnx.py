#!/usr/bin/env python3
"""
Export a permissive MIT Hugging Face BiRefNet-lite PyTorch checkpoint
(e.g. `ZhengPeng7/BiRefNet_lite-matting` or `ZhengPeng7/BiRefNet_lite-2K`)
directly to a WebGPU-native Mixed-FP16 ONNX model compatible with `onnxruntime-web`.

Why this script replaces `torchvision.ops.deform_conv2d` at export time:
  - Standard ONNX opset 17 has no native DeformConv2d operator.
  - Replacing `DeformableConv2d.forward` with an algebraically exact zero-ring-padded
    `Gather(axis=0)` + INT32 flat-index + chunked 1x1 Conv formulation avoids `GatherND`,
    `Sum`, and 40+ MiB 6D `base_grid` initializers while matching `torchvision.ops.deform_conv2d`
    to ~1e-5 in FP32 and capping peak WebGPU FP16 Gather buffers at <= 64 MiB.

Usage:
    python scripts/export_hf_birefnet_onnx.py \
        --repo ZhengPeng7/BiRefNet_lite-matting \
        --out-dir models-local/release \
        --slug birefnet-lite-matting-mixed-fp16
"""

from __future__ import annotations

import argparse
import sys
import tempfile
from pathlib import Path

import numpy as np
import onnx
import onnxruntime as ort
import torch
import torch.nn as nn
import torch.nn.functional as F
from onnxconverter_common import float16
from transformers import AutoModelForImageSegmentation

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from export_birefnet_mixed_fp16 import (  # noqa: E402
    DEFORM_CHUNK_MAX_ELEMS,
    SENSITIVE_FP32_OPS,
    assert_webgpu_compatibility,
    choose_deform_chunk_size,
    collapse_image2patches_subgraphs,
    fold_fp32_constants_with_ort,
    prune_dead_nodes_and_initializers,
    sha256_file,
)


def _as_pair(v: int | tuple[int, int]) -> tuple[int, int]:
    return v if isinstance(v, tuple) else (int(v), int(v))


class WebGpuDeformableConv2d(nn.Module):
    """
    Drop-in WebGPU-native ONNX export replacement for BiRefNet's `DeformableConv2d`.

    Exact zero-padding semantics of `torchvision.ops.deform_conv2d` are preserved by adding
    a 1-pixel constant-zero border around `x` (`H_p = H + 2`, `W_p = W + 2`) and shifting
    sampling coordinates by `+1.0`, so clamping indices to `[0, H_p - 1]` lands cleanly on
    the zero border without conditional masks or `GatherND`.
    """

    def __init__(self, orig: nn.Module) -> None:
        super().__init__()
        self.offset_conv = orig.offset_conv
        self.modulator_conv = orig.modulator_conv
        self.regular_conv = orig.regular_conv
        self.stride = _as_pair(orig.stride)
        self.padding = _as_pair(orig.padding)
        self.dilation = _as_pair(getattr(orig.regular_conv, "dilation", 1))
        self.chunk_k: int | None = None
        self.chunk_weights = nn.ParameterList()

    def prepare_static_chunks(self, h_out: int, w_out: int) -> None:
        """Pre-slice 1x1 conv weights into static Parameters so ONNX emits constant Conv initializers."""
        weight = self.regular_conv.weight.detach()
        c_out, c_in, kh, kw = weight.shape
        k_total = kh * kw
        chunk_k = choose_deform_chunk_size(k_total, c_in, h_out, w_out)
        self.chunk_k = chunk_k
        w_flat = weight.reshape(c_out, c_in, k_total)
        chunks: list[nn.Parameter] = []
        for k_start in range(0, k_total, chunk_k):
            k_end = min(k_total, k_start + chunk_k)
            kc = k_end - k_start
            w_chunk = w_flat[:, :, k_start:k_end].reshape(c_out, c_in * kc, 1, 1).contiguous()
            chunks.append(nn.Parameter(w_chunk, requires_grad=False))
        self.chunk_weights = nn.ParameterList(chunks)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        offset = self.offset_conv(x)
        modulator = 2.0 * torch.sigmoid(self.modulator_conv(x))

        c_in = int(x.shape[1])
        h_in = int(x.shape[2])
        w_in = int(x.shape[3])
        weight = self.regular_conv.weight
        bias = self.regular_conv.bias
        c_out = int(weight.shape[0])
        kh = int(weight.shape[2])
        kw = int(weight.shape[3])
        stride_h, stride_w = self.stride
        pad_h, pad_w = self.padding
        dil_h, dil_w = self.dilation
        k_total = kh * kw

        h_out = int(offset.shape[2])
        w_out = int(offset.shape[3])
        if self.chunk_k is None:
            self.prepare_static_chunks(h_out, w_out)
        assert self.chunk_k is not None

        # 1px zero guard ring around spatial borders for exact zero-padded bilinear sampling
        x_pad = F.pad(x, (1, 1, 1, 1), mode="constant", value=0.0)
        h_p = h_in + 2
        w_p = w_in + 2
        data_flat = x_pad.permute(0, 2, 3, 1).reshape(h_p * w_p, c_in)

        # Torchvision offset layout: [1, 2*K, H_out, W_out] where pairs (2k, 2k+1) are (dy, dx)
        off_5d = offset.reshape(1, k_total, 2, h_out, w_out)
        mod_4d = modulator.reshape(1, k_total, h_out, w_out)

        ky = torch.arange(kh, dtype=x.dtype, device=x.device) * float(dil_h) - float(pad_h) + 1.0
        kx = torch.arange(kw, dtype=x.dtype, device=x.device) * float(dil_w) - float(pad_w) + 1.0
        k_off_y_all = ky.view(kh, 1).expand(kh, kw).reshape(1, k_total, 1, 1)
        k_off_x_all = kx.view(1, kw).expand(kh, kw).reshape(1, k_total, 1, 1)
        ar_h = (torch.arange(h_out, dtype=x.dtype, device=x.device) * float(stride_h)).reshape(
            1, 1, h_out, 1
        )
        ar_w = (torch.arange(w_out, dtype=x.dtype, device=x.device) * float(stride_w)).reshape(
            1, 1, 1, w_out
        )

        chunk_k = self.chunk_k
        num_chunks = len(self.chunk_weights)

        acc_out: torch.Tensor | None = None
        max_y_f = float(h_p - 1)
        max_x_f = float(w_p - 1)

        for ci in range(num_chunks):
            k_start = ci * chunk_k
            k_end = min(k_total, k_start + chunk_k)
            kc = k_end - k_start
            n_pts = kc * h_out * w_out

            c_off = off_5d if num_chunks == 1 else off_5d[:, k_start:k_end]
            c_mod = mod_4d if num_chunks == 1 else mod_4d[:, k_start:k_end]
            c_ky = k_off_y_all[:, k_start:k_end]
            c_kx = k_off_x_all[:, k_start:k_end]

            # Floor & fractional weights directly on small learned offsets (high FP16 precision)
            o_floor = torch.floor(c_off)
            o_frac = c_off - o_floor
            oy_fl = o_floor[:, :, 0]
            ox_fl = o_floor[:, :, 1]
            dy = o_frac[:, :, 0]
            dx = o_frac[:, :, 1]

            y0 = oy_fl + c_ky + ar_h
            x0 = ox_fl + c_kx + ar_w
            y1 = y0 + 1.0
            x1 = x0 + 1.0

            # Cast clamped integer coords to INT32 BEFORE flat index `y * W_p + x`
            y0c = torch.clamp(y0, 0.0, max_y_f).to(torch.int32)
            y1c = torch.clamp(y1, 0.0, max_y_f).to(torch.int32)
            x0c = torch.clamp(x0, 0.0, max_x_f).to(torch.int32)
            x1c = torch.clamp(x1, 0.0, max_x_f).to(torch.int32)

            y0_row = y0c * w_p
            y1_row = y1c * w_p
            one_m_dy = 1.0 - dy
            one_m_dx = 1.0 - dx

            def sample(y_row: torch.Tensor, xc: torch.Tensor, wy: torch.Tensor, wx: torch.Tensor) -> torch.Tensor:
                idx = (y_row + xc).reshape(n_pts)
                gathered = torch.index_select(data_flat, 0, idx)
                w_flat = (wy * wx).reshape(n_pts, 1)
                return gathered * w_flat

            acc = sample(y0_row, x0c, one_m_dy, one_m_dx)
            acc = acc + sample(y0_row, x1c, one_m_dy, dx)
            acc = acc + sample(y1_row, x0c, dy, one_m_dx)
            acc = acc + sample(y1_row, x1c, dy, dx)
            acc = acc * c_mod.reshape(n_pts, 1)

            s_nchw = (
                acc.reshape(kc, h_out, w_out, c_in)
                .permute(3, 0, 1, 2)
                .reshape(1, c_in * kc, h_out, w_out)
            )
            w_chunk = self.chunk_weights[ci]
            chunk_bias = bias if ci == 0 else None
            conv_out = F.conv2d(s_nchw, w_chunk, chunk_bias)
            acc_out = conv_out if acc_out is None else (acc_out + conv_out)

        assert acc_out is not None
        return acc_out


def patch_deform_conv_modules(root: nn.Module) -> int:
    replaced = 0
    for name, child in list(root.named_children()):
        if type(child).__name__ == "DeformableConv2d":
            setattr(root, name, WebGpuDeformableConv2d(child))
            replaced += 1
        else:
            replaced += patch_deform_conv_modules(child)
    return replaced


class BiRefNetPrimaryLogitWrapper(nn.Module):
    """Wraps BiRefNet to expose only the final full-resolution logit tensor (`scaled_preds[-1]`)."""

    def __init__(self, model: nn.Module) -> None:
        super().__init__()
        self.model = model

    def forward(self, input_image: torch.Tensor) -> torch.Tensor:
        out = self.model(input_image)
        if isinstance(out, (list, tuple)):
            return out[-1]
        return out


def sigmoid_np(x: np.ndarray) -> np.ndarray:
    return 1.0 / (1.0 + np.exp(-np.clip(x.astype(np.float64), -80.0, 80.0)))


def make_probe_input(size: int) -> np.ndarray:
    """Deterministic realistic gradient + object input normalized with ImageNet stats."""
    yy, xx = np.mgrid[0:size, 0:size].astype(np.float32)
    r = np.clip(0.85 - 0.5 * (xx / size), 0.0, 1.0)
    g = np.clip(0.35 + 0.4 * (yy / size), 0.0, 1.0)
    b = np.full_like(r, 0.55)
    circle = ((xx - size * 0.5) ** 2 + (yy - size * 0.48) ** 2) < (size * 0.25) ** 2
    r[circle] = 0.15
    g[circle] = 0.12
    b[circle] = 0.10
    chw = np.stack([r, g, b], axis=0)
    mean = np.array([0.485, 0.456, 0.406], dtype=np.float32).reshape(3, 1, 1)
    std = np.array([0.229, 0.224, 0.225], dtype=np.float32).reshape(3, 1, 1)
    return np.expand_dims((chw - mean) / std, axis=0)


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Export MIT HF BiRefNet-lite variant to WebGPU-native Mixed-FP16 ONNX"
    )
    parser.add_argument(
        "--repo",
        default="ZhengPeng7/BiRefNet_lite-matting",
        help="Hugging Face model repository ID (must be permissive MIT BiRefNet v1 lite variant)",
    )
    parser.add_argument(
        "--cache-dir",
        type=Path,
        default=Path("models-local/raw/hf-cache"),
        help="Local cache directory under models-local/",
    )
    parser.add_argument(
        "--out-dir",
        type=Path,
        default=Path("models-local/release"),
        help="Output directory for release Mixed-FP16 ONNX",
    )
    parser.add_argument(
        "--slug",
        default="birefnet-lite-matting-mixed-fp16",
        help="Output ONNX filename slug",
    )
    parser.add_argument("--size", type=int, default=1024, help="Static square input size (default 1024)")
    parser.add_argument(
        "--save-fp32",
        type=Path,
        default=None,
        help="Optional path to save the rewritten FP32 ONNX reference",
    )
    args = parser.parse_args()

    # Safety guard: refuse known non-OSI/DINOv3 or non-commercial repos
    lower_repo = args.repo.lower()
    if any(blocked in lower_repo for blocked in ("birefnet-v2", "rmbg", "ben3", "matanyone")):
        raise SystemExit(f"REFUSED: {args.repo} violates permissive commercial license guardrails.")

    args.cache_dir.mkdir(parents=True, exist_ok=True)
    print(f"[1/6] Loading PyTorch model from HF: {args.repo} ...")
    model = AutoModelForImageSegmentation.from_pretrained(
        args.repo,
        trust_remote_code=True,
        cache_dir=str(args.cache_dir),
    )
    model = model.float().eval()

    probe_np = make_probe_input(args.size)
    probe_pt = torch.from_numpy(probe_np)

    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    print(f"[2/6] Computing reference PyTorch FP32 output on {device} ...")
    model.to(device)
    with torch.no_grad():
        ref_out = model(probe_pt.to(device))
        ref_logits_orig = (ref_out[-1] if isinstance(ref_out, (list, tuple)) else ref_out).cpu().numpy()

    replaced = patch_deform_conv_modules(model)
    print(f"[3/6] Patched {replaced} DeformableConv2d modules -> WebGpuDeformableConv2d (chunk cap {DEFORM_CHUNK_MAX_ELEMS:,} elems)")
    if replaced == 0:
        raise RuntimeError("Expected BiRefNet DeformableConv2d modules, found 0!")

    with torch.no_grad():
        patched_out = model(probe_pt.to(device))
        patched_logits = (
            patched_out[-1] if isinstance(patched_out, (list, tuple)) else patched_out
        ).cpu().numpy()

    pt_prob_diff = float(np.max(np.abs(sigmoid_np(ref_logits_orig) - sigmoid_np(patched_logits))))
    pt_logit_diff = float(np.max(np.abs(ref_logits_orig - patched_logits)))
    print(
        f"      PyTorch parity check: max |Δ logit| = {pt_logit_diff:.3e}, max |Δ prob| = {pt_prob_diff:.3e}"
    )
    if pt_prob_diff > 5e-4:
        raise RuntimeError(f"WebGpuDeformableConv2d parity failed: max |Δ prob| = {pt_prob_diff}")

    # Export on CPU in FP32 to guarantee clean deterministic opset 17 tracing
    model.cpu().eval()
    wrapper = BiRefNetPrimaryLogitWrapper(model).eval()

    with tempfile.TemporaryDirectory() as tmpdir:
        raw_fp32_path = Path(tmpdir) / "raw_fp32.onnx"
        print(f"[4/6] Exporting static {args.size}x{args.size} FP32 ONNX (opset 17) ...")
        with torch.no_grad():
            torch.onnx.export(
                wrapper,
                (probe_pt,),
                str(raw_fp32_path),
                export_params=True,
                opset_version=17,
                do_constant_folding=True,
                input_names=["input_image"],
                output_names=["output_image"],
                dynamo=False,
            )

        onnx_fp32 = onnx.load(str(raw_fp32_path))
        print(f"      Raw exported FP32 graph: {len(onnx_fp32.graph.node)} nodes")

        collapse_image2patches_subgraphs(onnx_fp32)
        onnx_fp32 = fold_fp32_constants_with_ort(onnx_fp32)
        pruned_n, pruned_i = prune_dead_nodes_and_initializers(onnx_fp32)
        if pruned_n or pruned_i:
            print(f"      Pruned {pruned_n} dead nodes, {pruned_i} dead initializers")
        assert_webgpu_compatibility(onnx_fp32)
        print(f"      WebGPU-compatible FP32 graph: {len(onnx_fp32.graph.node)} nodes")

        fp32_eval_path = args.save_fp32 if args.save_fp32 is not None else (Path(tmpdir) / "opt_fp32.onnx")
        fp32_eval_path.parent.mkdir(parents=True, exist_ok=True)
        onnx.save(onnx_fp32, str(fp32_eval_path))

        print("[5/6] Converting to Mixed-FP16 (keep_io_types=True, FP32 sensitive ops) ...")
        mixed_model = float16.convert_float_to_float16(
            onnx_fp32,
            keep_io_types=True,
            op_block_list=SENSITIVE_FP32_OPS,
        )
        assert_webgpu_compatibility(mixed_model)

        args.out_dir.mkdir(parents=True, exist_ok=True)
        temp_out = args.out_dir / f"{args.slug}.tmp.onnx"
        onnx.save(mixed_model, str(temp_out))

        print("[6/6] Running 3-way numerical equivalence check (PyTorch FP32 vs ONNX FP32 vs Mixed-FP16) ...")
        sess_fp32 = ort.InferenceSession(str(fp32_eval_path), providers=["CPUExecutionProvider"])
        onnx_fp32_logits = sess_fp32.run(["output_image"], {"input_image": probe_np})[0]

        sess_fp16 = ort.InferenceSession(str(temp_out), providers=["CPUExecutionProvider"])
        onnx_fp16_logits = sess_fp16.run(["output_image"], {"input_image": probe_np})[0]

        if not np.all(np.isfinite(onnx_fp16_logits)):
            temp_out.unlink(missing_ok=True)
            raise RuntimeError("FAIL: Mixed-FP16 ONNX produced NaN or Inf!")

        p_pt = sigmoid_np(ref_logits_orig)
        p_fp32 = sigmoid_np(onnx_fp32_logits)
        p_fp16 = sigmoid_np(onnx_fp16_logits)

        fp32_max = float(np.max(np.abs(p_pt - p_fp32)))
        fp32_mae = float(np.mean(np.abs(p_pt - p_fp32)))
        fp16_max = float(np.max(np.abs(p_fp32 - p_fp16)))
        fp16_mae = float(np.mean(np.abs(p_fp32 - p_fp16)))
        print(f"      PyTorch vs ONNX FP32:    MAE={fp32_mae:.3e}, max={fp32_max:.3e}")
        print(f"      ONNX FP32 vs Mixed-FP16: MAE={fp16_mae:.3e}, max={fp16_max:.3e}")

        if fp32_max > 1e-3:
            temp_out.unlink(missing_ok=True)
            raise RuntimeError(f"ONNX FP32 parity failed: max |Δ prob| = {fp32_max}")
        if fp16_mae > 5e-3:
            temp_out.unlink(missing_ok=True)
            raise RuntimeError(f"Mixed-FP16 MAE drift too high: MAE = {fp16_mae}")

        full_sha = sha256_file(temp_out)
        short_sha = full_sha[:8]
        final_out = args.out_dir / f"{args.slug}-{short_sha}.onnx"
        temp_out.replace(final_out)

        size_mib = final_out.stat().st_size / (1024 * 1024)
        print("============================================================")
        print(f"PASS! Exported WebGPU-native Mixed-FP16 ONNX:")
        print(f"  File:    {final_out} ({size_mib:.2f} MiB, {len(mixed_model.graph.node)} nodes)")
        print(f"  SHA-256: {full_sha}")
        print(f"  R2 key:  v1/{final_out.name}")
        print("============================================================")


if __name__ == "__main__":
    main()
