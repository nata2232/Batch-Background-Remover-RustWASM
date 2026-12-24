#!/usr/bin/env python3
"""
Offline A/B Quantitative & Visual Benchmark Harness for Background Removal Models.

Compares Model A (e.g. `BiRefNet-lite` general) vs Model B (e.g. `BiRefNet_lite-matting`)
using the exact Direct Bilinear Warp + ImageNet normalization pipeline of `inferenceMath.ts`.

Supports:
  1. Built-in 100% synthetic MIT/CC0 matting stress suite (Backlit Hair, Translucent Glass,
     White-on-White Studio + Shadow, POD Small Text & Counters) with exact ground-truth alpha.
  2. Optional `--gt-dir` (subfolders `images/` + `alphas/`) for private local datasets
     (`P3M-500-NP`, `AIM-500`, `AM-2k`, `DIS-VD` — stored under gitignored `benchmarks/`).
  3. Optional `--real-images` list/folder for side-by-side zoomed visual proof contact sheets
     and mask agreement/difference diagnostics.

Metrics computed (Rhemann et al., CVPR 2009):
  - SAD (scaled / 1000) & MAD (mean absolute alpha error in [0, 1])
  - MSE (* 1000)
  - Grad (sigma=1.4 separable L1-normalized Gaussian derivative squared error / 1000 & Grad MSE)
  - IoU @ 0.5 and F1 (for hard-edge / POD / DIS comparison)

Usage:
    python scripts/benchmark_models_ab.py \
        --model-a models-local/release/birefnet-lite-mixed-fp16-60e6975f.onnx \
        --model-b models-local/release/birefnet-lite-matting-mixed-fp16-XXXXXXXX.onnx \
        --out-dir benchmarks/ab_report
"""

from __future__ import annotations

import argparse
import json
import math
import time
from pathlib import Path

import numpy as np
import onnxruntime as ort
from PIL import Image, ImageDraw

IMAGENET_MEAN = np.array([0.485, 0.456, 0.406], dtype=np.float32).reshape(3, 1, 1)
IMAGENET_STD = np.array([0.229, 0.224, 0.225], dtype=np.float32).reshape(3, 1, 1)
RHEMANN_SIGMA = 1.4


def build_rhemann_kernels(sigma: float = RHEMANN_SIGMA) -> tuple[np.ndarray, np.ndarray]:
    radius = max(1, math.ceil(4.0 * sigma))
    ks = np.arange(-radius, radius + 1, dtype=np.float64)
    g = np.exp(-0.5 * (ks / sigma) ** 2)
    g /= g.sum()
    h = (ks / (sigma * sigma)) * g
    h /= np.sum(np.abs(h))
    return g, h


def _conv_x_replicate(img: np.ndarray, kernel: np.ndarray) -> np.ndarray:
    r = len(kernel) // 2
    w = img.shape[1]
    padded = np.pad(img, ((0, 0), (r, r)), mode="edge")
    out = np.zeros_like(img, dtype=np.float64)
    for idx, weight in enumerate(kernel):
        out += weight * padded[:, idx : idx + w]
    return out


def _conv_y_replicate(img: np.ndarray, kernel: np.ndarray) -> np.ndarray:
    r = len(kernel) // 2
    h = img.shape[0]
    padded = np.pad(img, ((r, r), (0, 0)), mode="edge")
    out = np.zeros_like(img, dtype=np.float64)
    for idx, weight in enumerate(kernel):
        out += weight * padded[idx : idx + h, :]
    return out


def rhemann_metrics(pred: np.ndarray, gt: np.ndarray) -> dict[str, float]:
    """Compute exact Rhemann CVPR 2009 continuous alpha metrics + binary IoU/F1."""
    p = np.clip(pred.astype(np.float64), 0.0, 1.0)
    t = np.clip(gt.astype(np.float64), 0.0, 1.0)
    n = float(p.size)

    diff = np.abs(p - t)
    sad_raw = float(np.sum(diff))
    mse_raw = float(np.sum(diff * diff))

    g_k, h_k = build_rhemann_kernels(RHEMANN_SIGMA)
    p_gx = _conv_y_replicate(_conv_x_replicate(p, h_k), g_k)
    p_gy = _conv_x_replicate(_conv_y_replicate(p, h_k), g_k)
    t_gx = _conv_y_replicate(_conv_x_replicate(t, h_k), g_k)
    t_gy = _conv_x_replicate(_conv_y_replicate(t, h_k), g_k)
    grad_raw = float(np.sum((np.hypot(p_gx, p_gy) - np.hypot(t_gx, t_gy)) ** 2))

    # Semi-transparent band MAE (where 0.04 <= gt <= 0.96)
    band = (t >= 0.04) & (t <= 0.96)
    band_mad = float(np.mean(diff[band])) if np.any(band) else 0.0

    # Binary IoU @ 0.5
    pb = p >= 0.5
    tb = t >= 0.5
    inter = float(np.sum(pb & tb))
    union = float(np.sum(pb | tb))
    iou = inter / union if union > 0.0 else 1.0

    return {
        "sad_1000": sad_raw / 1000.0,
        "mad": sad_raw / n,
        "mse_1000": (mse_raw / n) * 1000.0,
        "grad_1000": grad_raw / 1000.0,
        "grad_mse": grad_raw / n,
        "band_mad": band_mad,
        "iou_05": iou,
    }


def preprocess_direct_warp(img: Image.Image, size: int) -> np.ndarray:
    resized = img.convert("RGB").resize((size, size), Image.Resampling.BILINEAR)
    arr = np.asarray(resized, dtype=np.float32) / 255.0
    chw = np.transpose(arr, (2, 0, 1))
    norm = (chw - IMAGENET_MEAN) / IMAGENET_STD
    return np.expand_dims(norm, axis=0)


def sigmoid_np(x: np.ndarray) -> np.ndarray:
    return (1.0 / (1.0 + np.exp(-np.clip(x.astype(np.float64), -80.0, 80.0)))).astype(np.float32)


def run_model_mask(session: ort.InferenceSession, img: Image.Image, size: int) -> tuple[np.ndarray, float]:
    inp_name = session.get_inputs()[0].name
    out_name = session.get_outputs()[-1].name
    tensor = preprocess_direct_warp(img, size)
    t0 = time.perf_counter()
    raw = session.run([out_name], {inp_name: tensor})[0]
    elapsed_ms = (time.perf_counter() - t0) * 1000.0

    if not np.all(np.isfinite(raw)):
        raise RuntimeError("NaN or Inf detected in model output!")

    raw_2d = raw.squeeze()
    if raw_2d.min() < -1e-4 or raw_2d.max() > 1.0 + 1e-4:
        prob_2d = sigmoid_np(raw_2d)
    else:
        prob_2d = np.clip(raw_2d.astype(np.float32), 0.0, 1.0)

    if (img.width, img.height) != (prob_2d.shape[1], prob_2d.shape[0]):
        mask_img = Image.fromarray((prob_2d * 255.0).round().astype(np.uint8)).resize(
            (img.width, img.height), Image.Resampling.BILINEAR
        )
        prob_full = np.asarray(mask_img, dtype=np.float32) / 255.0
    else:
        prob_full = prob_2d
    return prob_full, elapsed_ms


def make_synthetic_matting_suite(size: int = 512) -> list[tuple[str, Image.Image, np.ndarray]]:
    """Generate 4 synthetic ground-truth matting cases covering key failure modes."""
    yy, xx = np.mgrid[0:size, 0:size].astype(np.float32)
    cases: list[tuple[str, Image.Image, np.ndarray]] = []

    # 1. Backlit Fine Hair / Fur Silhouette over bright sky gradient
    bg_r = np.clip(225.0 + 25.0 * (yy / size), 0, 255)
    bg_g = np.clip(236.0 + 16.0 * (yy / size), 0, 255)
    bg_b = np.full_like(bg_r, 252.0)
    bg = np.stack([bg_r, bg_g, bg_b], axis=-1)

    d_head = np.hypot((xx - size * 0.44) / (size * 0.19), (yy - size * 0.50) / (size * 0.25))
    alpha = np.clip((1.02 - d_head) * 18.0, 0.0, 1.0)
    for s in range(28):
        angle = -1.15 + s * (2.30 / 27.0)
        cx, cy = size * 0.46, size * 0.50
        dx = xx - cx
        dy = yy - cy
        along = dx * math.cos(angle) + dy * math.sin(angle)
        perp = -dx * math.sin(angle) + dy * math.cos(angle)
        wave = 6.0 * np.sin(along * 0.055 + s * 0.7)
        in_len = (along >= size * 0.14) & (along <= size * 0.40)
        taper = np.clip(1.0 - (along - size * 0.14) / (size * 0.28), 0.0, 1.0)
        strand = np.where(in_len, np.clip(1.0 - np.abs(perp - wave) / 1.8, 0.0, 1.0) * (0.25 + 0.65 * taper), 0.0)
        alpha = np.maximum(alpha, strand)
    fg = np.zeros((size, size, 3), dtype=np.float32)
    fg[:, :, 0] = 88.0 + 18.0 * np.sin(xx * 0.04)
    fg[:, :, 1] = 56.0 + 12.0 * np.cos(yy * 0.05)
    fg[:, :, 2] = 38.0
    comp = np.clip(fg * alpha[..., None] + bg * (1.0 - alpha[..., None]), 0, 255).astype(np.uint8)
    cases.append(("synth_backlit_hair", Image.fromarray(comp), alpha))

    # 2. Translucent Frosted Glass Goblet (semi-transparent interior + specular rim)
    bg2 = np.zeros((size, size, 3), dtype=np.float32)
    bg2[:, :, 0] = 45.0 + 60.0 * (xx / size)
    bg2[:, :, 1] = 65.0 + 85.0 * (yy / size)
    bg2[:, :, 2] = 115.0 + 70.0 * (1.0 - xx / size)
    d_bowl = np.hypot((xx - size * 0.5) / (size * 0.20), (yy - size * 0.40) / (size * 0.24))
    bowl_in = d_bowl <= 1.0
    rim = np.clip(1.0 - np.abs(d_bowl - 0.94) / 0.08, 0.0, 1.0)
    a2 = np.where(bowl_in, 0.28 + 0.55 * rim, 0.0).astype(np.float32)
    stem = (np.abs(xx - size * 0.5) <= size * 0.025) & (yy >= size * 0.62) & (yy <= size * 0.84)
    base = (np.abs(xx - size * 0.5) <= size * 0.15) & (yy >= size * 0.82) & (yy <= size * 0.86)
    a2 = np.where(stem | base, 0.72, a2).astype(np.float32)
    fg2 = np.full((size, size, 3), [232.0, 244.0, 252.0], dtype=np.float32)
    comp2 = np.clip(fg2 * a2[..., None] + bg2 * (1.0 - a2[..., None]), 0, 255).astype(np.uint8)
    cases.append(("synth_translucent_glass", Image.fromarray(comp2), a2))

    # 3. White Product on Light Studio Cyclorama + Soft Floor Shadow
    bg3 = np.full((size, size, 3), 248.0, dtype=np.float32)
    s_dist = np.hypot((xx - size * 0.5) / (size * 0.28), (yy - size * 0.76) / (size * 0.07))
    shadow = np.clip(1.0 - s_dist, 0.0, 1.0) ** 1.6
    bg3 = np.clip(bg3 - shadow[..., None] * 62.0, 0, 255)
    d_prod = np.hypot((xx - size * 0.5) / (size * 0.22), (yy - size * 0.48) / (size * 0.25))
    a3 = np.clip((1.01 - d_prod) * 32.0, 0.0, 1.0)
    shade3 = 236.0 + 16.0 * np.cos((xx - size * 0.42) / (size * 0.25))
    fg3 = np.stack([shade3, shade3 - 2.0, shade3 - 5.0], axis=-1)
    comp3 = np.clip(fg3 * a3[..., None] + bg3 * (1.0 - a3[..., None]), 0, 255).astype(np.uint8)
    cases.append(("synth_white_studio_product", Image.fromarray(comp3), a3))

    # 4. High-Contrast POD Badge + Enclosed O Counter on Pure White
    img4 = Image.new("RGB", (size, size), (255, 255, 255))
    gt4_img = Image.new("L", (size, size), 0)
    draw4 = ImageDraw.Draw(img4)
    draw_gt4 = ImageDraw.Draw(gt4_img)
    pad = size // 6
    draw4.ellipse([pad, pad, size - pad, size - pad], fill=(255, 200, 30), outline=(0, 0, 0), width=14)
    draw_gt4.ellipse([pad, pad, size - pad, size - pad], fill=255)
    inner = size // 3
    draw4.ellipse([inner, inner, size - inner, size - inner], fill=(255, 255, 255), outline=(0, 0, 0), width=12)
    draw_gt4.ellipse([inner + 12, inner + 12, size - inner - 12, size - inner - 12], fill=0)
    a4 = np.asarray(gt4_img, dtype=np.float32) / 255.0
    cases.append(("synth_pod_badge_counter", img4, a4))

    return cases


def composite_on_checker(img: Image.Image, alpha: np.ndarray, tile: int = 16) -> Image.Image:
    rgb = np.asarray(img.convert("RGB"), dtype=np.float32)
    h, w = alpha.shape
    yy, xx = np.mgrid[0:h, 0:w]
    checker = (((xx // tile) + (yy // tile)) % 2 == 0)
    bg = np.where(checker[..., None], np.array([30, 34, 43], dtype=np.float32), np.array([48, 54, 68], dtype=np.float32))
    out = np.clip(rgb * alpha[..., None] + bg * (1.0 - alpha[..., None]), 0, 255).astype(np.uint8)
    return Image.fromarray(out)


def make_diff_heatmap(a: np.ndarray, b: np.ndarray) -> Image.Image:
    # Green = Model B higher alpha than Model A; Magenta/Red = Model A higher alpha than Model B
    delta = b - a  # [-1, 1]
    h, w = delta.shape
    vis = np.full((h, w, 3), 20, dtype=np.uint8)
    pos = np.clip(delta * 255.0 * 2.0, 0, 255).astype(np.uint8)
    neg = np.clip(-delta * 255.0 * 2.0, 0, 255).astype(np.uint8)
    vis[:, :, 1] = np.maximum(vis[:, :, 1], pos)
    vis[:, :, 0] = np.maximum(vis[:, :, 0], neg)
    vis[:, :, 2] = np.maximum(vis[:, :, 2], (neg * 0.6).astype(np.uint8))
    return Image.fromarray(vis)


def save_contact_sheet(
    name: str,
    orig: Image.Image,
    mask_a: np.ndarray,
    mask_b: np.ndarray,
    out_path: Path,
    thumb_max: int = 384,
) -> None:
    scale = min(1.0, thumb_max / max(orig.width, orig.height))
    tw = max(1, int(round(orig.width * scale)))
    th = max(1, int(round(orig.height * scale)))

    panels = [
        ("Original", orig.convert("RGB").resize((tw, th), Image.Resampling.LANCZOS)),
        ("A: General Mask", Image.fromarray((mask_a * 255).round().astype(np.uint8)).convert("RGB").resize((tw, th), Image.Resampling.BILINEAR)),
        ("B: Matting Mask", Image.fromarray((mask_b * 255).round().astype(np.uint8)).convert("RGB").resize((tw, th), Image.Resampling.BILINEAR)),
        ("A Cutout (Dark)", composite_on_checker(orig, mask_a).resize((tw, th), Image.Resampling.LANCZOS)),
        ("B Cutout (Dark)", composite_on_checker(orig, mask_b).resize((tw, th), Image.Resampling.LANCZOS)),
        ("Diff (Green=B>A, Pink=A>B)", make_diff_heatmap(mask_a, mask_b).resize((tw, th), Image.Resampling.BILINEAR)),
    ]

    header_h = 26
    pad = 8
    cols = 3
    rows = 2
    canvas = Image.new(
        "RGB",
        (cols * tw + (cols + 1) * pad, rows * (th + header_h) + (rows + 1) * pad),
        (11, 13, 18),
    )
    draw = ImageDraw.Draw(canvas)
    for idx, (label, panel) in enumerate(panels):
        r = idx // cols
        c = idx % cols
        x0 = pad + c * (tw + pad)
        y0 = pad + r * (th + header_h + pad)
        draw.text((x0 + 4, y0 + 5), f"{label} [{name}]", fill=(243, 245, 248))
        canvas.paste(panel, (x0, y0 + header_h))

    out_path.parent.mkdir(parents=True, exist_ok=True)
    canvas.save(out_path)


def main() -> None:
    parser = argparse.ArgumentParser(description="Quantitative & Visual A/B Benchmark for ONNX Matting Models")
    parser.add_argument("--model-a", required=True, type=Path, help="Baseline Model A (.onnx)")
    parser.add_argument("--model-b", required=True, type=Path, help="Candidate Model B (.onnx)")
    parser.add_argument("--label-a", default="BiRefNet_lite (General)", help="Display name for Model A")
    parser.add_argument("--label-b", default="BiRefNet_lite-matting", help="Display name for Model B")
    parser.add_argument("--size", type=int, default=1024, help="Model input resolution (default 1024)")
    parser.add_argument("--gt-dir", type=Path, default=None, help="Optional local dataset with images/ & alphas/")
    parser.add_argument("--real-images", nargs="*", type=Path, default=[], help="Optional real image paths for A/B sheets")
    parser.add_argument("--out-dir", type=Path, default=Path("benchmarks/ab_report"), help="Output folder")
    args = parser.parse_args()

    avail = ort.get_available_providers()
    providers = ["CUDAExecutionProvider", "CPUExecutionProvider"] if "CUDAExecutionProvider" in avail else ["CPUExecutionProvider"]
    print(f"ORT providers: {providers}")
    print(f"Loading Model A: {args.model_a} ...")
    sess_a = ort.InferenceSession(str(args.model_a), providers=providers)
    print(f"Loading Model B: {args.model_b} ...")
    sess_b = ort.InferenceSession(str(args.model_b), providers=providers)

    args.out_dir.mkdir(parents=True, exist_ok=True)
    summary: dict[str, object] = {
        "model_a": {"label": args.label_a, "path": str(args.model_a)},
        "model_b": {"label": args.label_b, "path": str(args.model_b)},
        "synthetic_gt": [],
        "dataset_gt": [],
        "real_images": [],
    }

    # 1. Synthetic ground-truth suite
    print("\n=== SUITE 1: Synthetic Ground-Truth Alpha Matting Stress Suite ===")
    print(f"{'Case':<28} | {'MAD A -> B':<21} | {'MSE*1e3 A -> B':<21} | {'Grad A -> B':<21} | {'BandMAD A -> B':<21} | {'IoU A -> B'}")
    print("-" * 138)
    for name, img, gt in make_synthetic_matting_suite(512):
        ma, ta = run_model_mask(sess_a, img, args.size)
        mb, tb = run_model_mask(sess_b, img, args.size)
        met_a = rhemann_metrics(ma, gt)
        met_b = rhemann_metrics(mb, gt)
        print(
            f"{name:<28} | {met_a['mad']:.4f} -> {met_b['mad']:.4f}   | "
            f"{met_a['mse_1000']:6.2f} -> {met_b['mse_1000']:6.2f}     | "
            f"{met_a['grad_1000']:6.3f} -> {met_b['grad_1000']:6.3f}     | "
            f"{met_a['band_mad']:.4f} -> {met_b['band_mad']:.4f}   | "
            f"{met_a['iou_05']:.4f} -> {met_b['iou_05']:.4f}"
        )
        sheet_path = args.out_dir / f"sheet_{name}.png"
        save_contact_sheet(name, img, ma, mb, sheet_path)
        summary["synthetic_gt"].append({
            "name": name,
            "ms_a": round(ta, 1),
            "ms_b": round(tb, 1),
            "metrics_a": met_a,
            "metrics_b": met_b,
            "sheet": str(sheet_path),
        })

    # 2. Optional local private dataset (--gt-dir containing images/ and alphas/)
    if args.gt_dir is not None:
        img_dir = args.gt_dir / "images"
        gt_dir = args.gt_dir / "alphas"
        if not img_dir.is_dir() or not gt_dir.is_dir():
            raise SystemExit(f"--gt-dir must contain images/ and alphas/: {args.gt_dir}")
        print(f"\n=== SUITE 2: Local Ground-Truth Dataset ({args.gt_dir}) ===")
        agg_a: list[dict[str, float]] = []
        agg_b: list[dict[str, float]] = []
        for p in sorted(img_dir.iterdir()):
            if p.suffix.lower() not in {".jpg", ".jpeg", ".png", ".webp"}:
                continue
            gt_path = gt_dir / f"{p.stem}.png"
            if not gt_path.exists():
                continue
            img = Image.open(p).convert("RGB")
            gt = np.asarray(Image.open(gt_path).convert("L"), dtype=np.float32) / 255.0
            ma, ta = run_model_mask(sess_a, img, args.size)
            mb, tb = run_model_mask(sess_b, img, args.size)
            met_a = rhemann_metrics(ma, gt)
            met_b = rhemann_metrics(mb, gt)
            agg_a.append(met_a)
            agg_b.append(met_b)
            summary["dataset_gt"].append({"name": p.name, "ms_a": ta, "ms_b": tb, "metrics_a": met_a, "metrics_b": met_b})
        if agg_a:
            for key in ("sad_1000", "mad", "mse_1000", "grad_1000", "band_mad", "iou_05"):
                va = float(np.mean([m[key] for m in agg_a]))
                vb = float(np.mean([m[key] for m in agg_b]))
                print(f"  Mean {key:<10}: A={va:.4f} -> B={vb:.4f} (delta={vb - va:+.4f})")

    # 3. Real images visual A/B comparison & mask statistics
    if args.real_images:
        print("\n=== SUITE 3: Real-World Images A/B Comparison ===")
        print(f"{'Image':<34} | {'MeanA -> MeanB':<17} | {'Soft%(A->B)':<17} | {'IoU(A,B)':<9} | {'Mean|A-B|':<10} | {'ms(A/B)'}")
        print("-" * 112)
        for p in args.real_images:
            if not p.is_file():
                continue
            img = Image.open(p).convert("RGB")
            ma, ta = run_model_mask(sess_a, img, args.size)
            mb, tb = run_model_mask(sess_b, img, args.size)
            soft_a = float(np.mean((ma > 0.04) & (ma < 0.96))) * 100.0
            soft_b = float(np.mean((mb > 0.04) & (mb < 0.96))) * 100.0
            inter = float(np.sum((ma >= 0.5) & (mb >= 0.5)))
            union = float(np.sum((ma >= 0.5) | (mb >= 0.5)))
            iou_ab = inter / union if union > 0 else 1.0
            mean_diff = float(np.mean(np.abs(ma - mb)))
            print(
                f"{p.name:<34} | {ma.mean():.3f} -> {mb.mean():.3f}   | "
                f"{soft_a:5.2f}% -> {soft_b:5.2f}%  | {iou_ab:.4f}    | {mean_diff:.4f}     | {ta:.0f}/{tb:.0f}"
            )
            sheet_path = args.out_dir / f"real_{p.stem}.png"
            save_contact_sheet(p.stem, img, ma, mb, sheet_path)
            summary["real_images"].append({
                "name": p.name,
                "size": [img.width, img.height],
                "mean_a": float(ma.mean()),
                "mean_b": float(mb.mean()),
                "soft_pct_a": soft_a,
                "soft_pct_b": soft_b,
                "iou_ab": iou_ab,
                "mean_abs_diff": mean_diff,
                "ms_a": round(ta, 1),
                "ms_b": round(tb, 1),
                "sheet": str(sheet_path),
            })

    report_json = args.out_dir / "ab_summary.json"
    report_json.write_text(json.dumps(summary, indent=2), encoding="utf-8")
    print(f"\nSaved JSON scorecard & contact sheets to: {args.out_dir}")


if __name__ == "__main__":
    main()
