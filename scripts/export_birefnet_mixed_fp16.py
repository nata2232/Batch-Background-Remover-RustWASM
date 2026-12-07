#!/usr/bin/env python3
"""
Convert an FP32 BiRefNet-lite ONNX model to a compact, WebGPU-native Mixed-FP16 ONNX model.

Graph optimizations applied before Mixed-FP16 conversion:
  1. Collapse PyTorch-unrolled `image2patches` subgraphs (Split 32/16/8/4 + Unsqueeze + Concat
     1024/256/64/16) into bit-exact 3-op `Reshape -> Transpose -> Reshape` blocks so every shader
     stays within WebGPU's `maxStorageBuffersPerShaderStage` baseline minimum (<= 8).
  2. Run FP32 constant folding (`ORT_ENABLE_BASIC`) to fold ~10,900 static Swin Transformer
     window-attention mask / coordinate / ScatterND / ConstantOfShape / Where nodes into static
     initializers (eliminating CPU <-> GPU sync ping-pongs and FP16 Sub constant-fold warnings).
  3. Rewrite all 20 DeformConv2d (`atrous_conv`) blocks for WebGPU + bounded peak VRAM + compact size:
     - Factor 40.3 MiB of static 6D `base_grid` constants into tiny broadcastable 1D/kernel
       constants (`k_off[1,1,K,1,1,1] + arange(H/W)`), cutting model size to ~97 MiB.
     - Compute `Floor(offset)` and fractional weights `offset - Floor(offset)` directly on small
       learned offsets (avoiding FP16 quantization at coordinates 128..261).
     - Cast clamped corner coordinates `[0..H_p-1]` to `INT32` BEFORE computing flat index
       `y * W_p + x` in exact `INT32` (preventing FP16 rounding/overflow when `y * W_p > 2048`).
     - Replace `GatherND` + `Sum` + 4x giant transposes + 6D Transpose + strided KxK Conv with
       native WebGPU `Gather(axis=0)` + sequential `Add` + single transpose + chunked 1x1 Conv,
       slashing peak buffer size in decoder_block1 from 392 MiB x 4 (1.57 GiB) to 56 MiB x 1.
  4. Convert to Mixed-FP16 (`keep_io_types=True`), keeping numerically sensitive ops in FP32.

Usage:
    python scripts/export_birefnet_mixed_fp16.py \
        --input models-local/raw/onnx/model.onnx \
        --out-dir models-local/release \
        --slug birefnet-lite-mixed-fp16
"""

import argparse
import hashlib
import math
import tempfile
from pathlib import Path

import numpy as np
import onnx
import onnxruntime as ort
from onnx import TensorProto, helper, numpy_helper, shape_inference
from onnxconverter_common import float16

SENSITIVE_FP32_OPS = [
    "LayerNormalization",
    "SimplifiedLayerNormalization",
    "Softmax",
    "Sigmoid",
    "ReduceMean",
    "ReduceSum",
    "Pow",
    "Sqrt",
    "Floor",
]

# WebGPU baseline spec minimum is maxStorageBuffersPerShaderStage = 8 (16 on desktop GPUs).
MAX_WEBGPU_STORAGE_BUFFERS = 7

# Cap single DeformConv2d Gather buffer at <= ~64 MiB in FP16 (32M elements)
DEFORM_CHUNK_MAX_ELEMS = 32 * 1024 * 1024


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def get_int_attr(node: onnx.NodeProto, name: str, default: int | None = None) -> int | None:
    for attr in node.attribute:
        if attr.name == name:
            return attr.i
    return default


def prune_dead_nodes_and_initializers(model: onnx.ModelProto) -> tuple[int, int]:
    """Remove nodes and initializers unreachable from graph outputs."""
    graph = model.graph
    node_by_out: dict[str, onnx.NodeProto] = {}
    for node in graph.node:
        for out in node.output:
            if out:
                node_by_out[out] = node

    needed_tensors: set[str] = {o.name for o in graph.output}
    visited_nodes: set[int] = set()
    queue = list(needed_tensors)

    while queue:
        tensor_name = queue.pop()
        producer = node_by_out.get(tensor_name)
        if producer is None:
            continue
        node_id = id(producer)
        if node_id in visited_nodes:
            continue
        visited_nodes.add(node_id)
        for inp in producer.input:
            if inp and inp not in needed_tensors:
                needed_tensors.add(inp)
                queue.append(inp)

    orig_nodes = len(graph.node)
    kept_nodes = [n for n in graph.node if id(n) in visited_nodes]
    del graph.node[:]
    graph.node.extend(kept_nodes)

    orig_inits = len(graph.initializer)
    kept_inits = [init for init in graph.initializer if init.name in needed_tensors]
    del graph.initializer[:]
    graph.initializer.extend(kept_inits)

    return orig_nodes - len(kept_nodes), orig_inits - len(kept_inits)


def collapse_image2patches_subgraphs(model: onnx.ModelProto) -> int:
    """
    Replace PyTorch-unrolled BiRefNet image2patches subgraphs:
      Split(axis=-1, G) -> G x Split(axis=-2, G) -> G^2 x Unsqueeze(0) -> Concat(axis=1, G^2)
    with a bit-exact 3-op Reshape -> Transpose -> Reshape sequence.
    """
    graph = model.graph
    input_dims = (
        [d.dim_value for d in graph.input[0].type.tensor_type.shape.dim] if graph.input else []
    )
    if len(input_dims) != 4 or any(d <= 0 for d in input_dims):
        raise ValueError(f"Expected static 4D NCHW graph input, got {input_dims}")
    _, channels, height, width = input_dims

    node_by_out: dict[str, onnx.NodeProto] = {}
    consumers: dict[str, list[onnx.NodeProto]] = {}
    for node in graph.node:
        for out in node.output:
            if out:
                node_by_out[out] = node
        for inp in node.input:
            if inp:
                consumers.setdefault(inp, []).append(node)

    replacements: dict[int, list[onnx.NodeProto]] = {}
    new_initializers: list[onnx.TensorProto] = []
    collapsed_count = 0

    for node in graph.node:
        if node.op_type != "Concat" or get_int_attr(node, "axis") != 1:
            continue
        num_inputs = len(node.input)
        grid = math.isqrt(num_inputs)
        if grid < 4 or grid * grid != num_inputs:
            continue
        if height % grid != 0 or width % grid != 0:
            continue

        valid = True
        top_split: onnx.NodeProto | None = None
        child_split_set: set[int] = set()
        unsqueeze_set: set[int] = set()

        for idx, concat_in in enumerate(node.input):
            w_idx = idx // grid
            h_idx = idx % grid

            u_node = node_by_out.get(concat_in)
            if u_node is None or u_node.op_type != "Unsqueeze":
                valid = False
                break
            if len(consumers.get(concat_in, [])) != 1:
                valid = False
                break
            unsqueeze_set.add(id(u_node))

            child_split_out = u_node.input[0]
            child_split = node_by_out.get(child_split_out)
            if (
                child_split is None
                or child_split.op_type != "Split"
                or get_int_attr(child_split, "axis") != -2
                or len(child_split.output) != grid
                or list(child_split.output).index(child_split_out) != h_idx
                or len(consumers.get(child_split_out, [])) != 1
            ):
                valid = False
                break
            child_split_set.add(id(child_split))

            top_split_out = child_split.input[0]
            cand_top = node_by_out.get(top_split_out)
            if (
                cand_top is None
                or cand_top.op_type != "Split"
                or get_int_attr(cand_top, "axis") != -1
                or len(cand_top.output) != grid
                or list(cand_top.output).index(top_split_out) != w_idx
                or len(consumers.get(top_split_out, [])) != 1
            ):
                valid = False
                break

            if top_split is None:
                top_split = cand_top
            elif id(cand_top) != id(top_split):
                valid = False
                break

        if not valid or top_split is None or len(child_split_set) != grid:
            continue

        src_tensor = top_split.input[0]
        out_tensor = node.output[0]
        ph = height // grid
        pw = width // grid
        tag = f"webgpu_patches_g{grid}_{collapsed_count}"

        shape5_name = f"{tag}_shape5"
        shape4_name = f"{tag}_shape4"
        r1_out = f"{tag}_reshape5_out"
        t1_out = f"{tag}_transpose_out"

        new_initializers.append(
            numpy_helper.from_array(
                np.array([channels, grid, ph, grid, pw], dtype=np.int64),
                name=shape5_name,
            )
        )
        new_initializers.append(
            numpy_helper.from_array(
                np.array([1, channels * grid * grid, ph, pw], dtype=np.int64),
                name=shape4_name,
            )
        )

        r1_node = helper.make_node(
            "Reshape",
            inputs=[src_tensor, shape5_name],
            outputs=[r1_out],
            name=f"{tag}_Reshape5",
        )
        t1_node = helper.make_node(
            "Transpose",
            inputs=[r1_out],
            outputs=[t1_out],
            name=f"{tag}_Transpose",
            perm=[3, 1, 0, 2, 4],
        )
        r2_node = helper.make_node(
            "Reshape",
            inputs=[t1_out, shape4_name],
            outputs=[out_tensor],
            name=f"{tag}_Reshape4",
        )

        replacements[id(node)] = [r1_node, t1_node, r2_node]
        collapsed_count += 1
        print(
            f"Collapsed image2patches grid={grid} ({node.name}): "
            f"{1 + grid + len(unsqueeze_set) + 1} nodes -> 3 nodes (Reshape->Transpose->Reshape)"
        )

    if collapsed_count == 0:
        return 0

    rebuilt_nodes: list[onnx.NodeProto] = []
    for node in graph.node:
        rep = replacements.get(id(node))
        if rep is not None:
            rebuilt_nodes.extend(rep)
        else:
            rebuilt_nodes.append(node)

    del graph.node[:]
    graph.node.extend(rebuilt_nodes)
    graph.initializer.extend(new_initializers)

    pruned_nodes, pruned_inits = prune_dead_nodes_and_initializers(model)
    print(f"Pruned {pruned_nodes} dead nodes and {pruned_inits} dead initializers.")
    return collapsed_count


def fold_fp32_constants_with_ort(model: onnx.ModelProto) -> onnx.ModelProto:
    """
    Run ONNX Runtime BASIC optimization in FP32 to fold static Swin window-attention masks,
    relative position indices, ScatterND, ConstantOfShape, Equal, and Where subgraphs into
    static initializers (standard ONNX opset only, zero custom Microsoft ops).
    """
    before = len(model.graph.node)
    with tempfile.TemporaryDirectory() as tmpdir:
        in_path = Path(tmpdir) / "in.onnx"
        out_path = Path(tmpdir) / "folded.onnx"
        onnx.save(model, str(in_path))

        so = ort.SessionOptions()
        so.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_BASIC
        so.optimized_model_filepath = str(out_path)
        ort.InferenceSession(str(in_path), sess_options=so, providers=["CPUExecutionProvider"])

        folded = onnx.load(str(out_path))

    used_domains = {n.domain for n in folded.graph.node} | {""}
    kept_opsets = [op for op in folded.opset_import if op.domain in used_domains]
    del folded.opset_import[:]
    folded.opset_import.extend(kept_opsets)

    print(f"ORT_ENABLE_BASIC FP32 folding: {before} -> {len(folded.graph.node)} nodes")
    return folded


def choose_deform_chunk_size(k_total: int, c_in: int, height: int, width: int) -> int:
    """Choose a divisor-friendly kernel chunk size keeping each Gather tensor <= DEFORM_CHUNK_MAX_ELEMS."""
    elems_per_tap = c_in * height * width
    max_taps = max(1, DEFORM_CHUNK_MAX_ELEMS // max(elems_per_tap, 1))
    if k_total <= max_taps:
        return k_total
    for d in range(min(max_taps, k_total), 0, -1):
        if k_total % d == 0:
            return d
    return max_taps


def rewrite_deform_conv_for_webgpu(model: onnx.ModelProto) -> int:
    """
    Rewrite every DeformConv2d (`atrous_conv`) subgraph in BiRefNet-lite:
      - Eliminates 40.3 MiB of repeated 6D base_grid constants via exact algebraic factoring:
          floor(base_int + offset) = base_int + floor(offset)
          frac(base_int + offset)  = offset - floor(offset)
      - Computes fractional bilinear weights directly on small learned offsets (high FP16 precision).
      - Casts clamped corner coordinates [0..H_p-1] to INT32 BEFORE computing flat index
        `y * W_p + x` in exact INT32 (completely immune to FP16 conversion rounding/overflow).
      - Uses native WebGPU `Gather(axis=0)` + sequential `Add` + chunked 1x1 Conv.
    """
    inferred = shape_inference.infer_shapes(model)
    vi = {
        v.name: v
        for v in list(inferred.graph.value_info)
        + list(inferred.graph.input)
        + list(inferred.graph.output)
    }
    init_map = {init.name: numpy_helper.to_array(init) for init in model.graph.initializer}
    node_by_out = {o: n for n in model.graph.node for o in n.output if o}
    consumers: dict[str, list[onnx.NodeProto]] = {}
    for n in model.graph.node:
        for inp in n.input:
            if inp:
                consumers.setdefault(inp, []).append(n)

    def get_dims(tensor_name: str) -> list[int]:
        if tensor_name not in vi:
            raise ValueError(f"Missing shape info for {tensor_name}")
        return [d.dim_value for d in vi[tensor_name].type.tensor_type.shape.dim]

    sum_nodes = [n for n in model.graph.node if n.op_type == "Sum"]
    if not sum_nodes:
        return 0

    replacements: dict[int, list[onnx.NodeProto]] = {}
    new_initializers: list[onnx.TensorProto] = []
    shared_arange_h: dict[int, str] = {}
    shared_arange_w: dict[int, str] = {}

    def add_init(name: str, arr: np.ndarray) -> str:
        new_initializers.append(numpy_helper.from_array(arr, name=name))
        return name

    def get_arange_h(h: int) -> str:
        if h not in shared_arange_h:
            shared_arange_h[h] = add_init(
                f"webgpu_dcn_arange_h{h}",
                np.arange(h, dtype=np.float32).reshape(1, 1, 1, 1, h, 1),
            )
        return shared_arange_h[h]

    def get_arange_w(w: int) -> str:
        if w not in shared_arange_w:
            shared_arange_w[w] = add_init(
                f"webgpu_dcn_arange_w{w}",
                np.arange(w, dtype=np.float32).reshape(1, 1, 1, 1, 1, w),
            )
        return shared_arange_w[w]

    for block_idx, sum_node in enumerate(sum_nodes):
        prefix = sum_node.name.rsplit("/", 1)[0] + "/"
        conv_node = next(n for n in model.graph.node if n.name == prefix + "Conv")
        gnd_node = next(
            n for n in model.graph.node if n.name.startswith(prefix) and n.op_type == "GatherND"
        )
        cast_node = next(
            n for n in model.graph.node if n.name.startswith(prefix) and n.op_type == "Cast"
        )
        floor_node = node_by_out[cast_node.input[0]]
        coords_tensor = floor_node.input[0]
        coords_add_node = node_by_out[coords_tensor]
        assert coords_add_node.op_type == "Add", coords_add_node.op_type

        # Split Add(base_grid_init, offset_tensor) so we never materialize the 24.5 MiB base_grid
        base_grid_name = next(x for x in coords_add_node.input if x in init_map)
        offset_tensor = next(x for x in coords_add_node.input if x != base_grid_name)
        base_grid_arr = init_map[base_grid_name]  # [1, 1, K, 2, H, W]
        assert float(np.max(np.abs(base_grid_arr - np.round(base_grid_arr)))) == 0.0

        data_tensor = gnd_node.input[0]
        mul_after_sum = consumers[sum_node.output[0]][0]
        mod_tensor = next(x for x in mul_after_sum.input if x != sum_node.output[0])

        data_dims = get_dims(data_tensor)  # [1, 1, H_p, W_p, C_in]
        coords_dims = get_dims(coords_tensor)  # [1, 1, K, 2, H, W]
        mod_dims = get_dims(mod_tensor)  # [1, 1, 1, K, H, W]
        weight_arr = init_map[conv_node.input[1]]  # [C_out, C_in, kH, kW]
        bias_name = conv_node.input[2] if len(conv_node.input) >= 3 and conv_node.input[2] else None

        assert len(data_dims) == 5 and data_dims[0] == 1 and data_dims[1] == 1, data_dims
        _, _, h_p, w_p, c_in = data_dims
        assert len(coords_dims) == 6 and coords_dims[0] == 1 and coords_dims[1] == 1, coords_dims
        _, _, k_total, two, height, width = coords_dims
        assert two == 2
        assert mod_dims == [1, 1, 1, k_total, height, width], mod_dims
        c_out, w_cin, kh, kw = weight_arr.shape
        assert w_cin == c_in and kh * kw == k_total

        # Verify exact base_grid = k_off[1,1,K,2,1,1] + arange(H/W)
        k_off_y_all = np.ascontiguousarray(base_grid_arr[:, :, :, 0:1, 0:1, 0:1].astype(np.float32))
        k_off_x_all = np.ascontiguousarray(base_grid_arr[:, :, :, 1:2, 0:1, 0:1].astype(np.float32))
        arange_h_arr = np.arange(height, dtype=np.float32).reshape(1, 1, 1, 1, height, 1)
        arange_w_arr = np.arange(width, dtype=np.float32).reshape(1, 1, 1, 1, 1, width)
        assert float(np.max(np.abs(base_grid_arr[:, :, :, 0:1] - (k_off_y_all + arange_h_arr)))) == 0.0
        assert float(np.max(np.abs(base_grid_arr[:, :, :, 1:2] - (k_off_x_all + arange_w_arr)))) == 0.0

        chunk_k = choose_deform_chunk_size(k_total, c_in, height, width)
        num_chunks = (k_total + chunk_k - 1) // chunk_k
        tag = f"webgpu_dcn_{block_idx}"

        nodes: list[onnx.NodeProto] = []

        data_flat_shape = add_init(
            f"{tag}_data_flat_shape", np.array([h_p * w_p, c_in], dtype=np.int64)
        )
        const_zero_f = add_init(f"{tag}_zero_f", np.array(0.0, dtype=np.float32))
        const_one_f = add_init(f"{tag}_one_f", np.array(1.0, dtype=np.float32))
        const_max_y_f = add_init(f"{tag}_max_y_f", np.array(float(h_p - 1), dtype=np.float32))
        const_max_x_f = add_init(f"{tag}_max_x_f", np.array(float(w_p - 1), dtype=np.float32))
        const_wp_i32 = add_init(f"{tag}_wp_i32", np.array(w_p, dtype=np.int32))
        slice_0 = add_init(f"{tag}_s0", np.array([0], dtype=np.int64))
        slice_1 = add_init(f"{tag}_s1", np.array([1], dtype=np.int64))
        slice_2 = add_init(f"{tag}_s2", np.array([2], dtype=np.int64))
        axis_2 = add_init(f"{tag}_ax2", np.array([2], dtype=np.int64))
        axis_3 = add_init(f"{tag}_ax3", np.array([3], dtype=np.int64))
        arange_h_name = get_arange_h(height)
        arange_w_name = get_arange_w(width)

        # Flatten data once: [1, 1, H_p, W_p, C_in] -> [H_p * W_p, C_in]
        data_flat = f"{tag}_data_flat"
        nodes.append(
            helper.make_node(
                "Reshape",
                inputs=[data_tensor, data_flat_shape],
                outputs=[data_flat],
                name=f"{tag}_ReshapeDataFlat",
            )
        )

        weight_flat_k = weight_arr.reshape(c_out, c_in, k_total)
        acc_conv_out: str | None = None

        for ci in range(num_chunks):
            k_start = ci * chunk_k
            k_end = min(k_total, k_start + chunk_k)
            kc = k_end - k_start
            n_pts = kc * height * width
            ctag = f"{tag}_c{ci}"

            if num_chunks == 1:
                c_offset = offset_tensor
                c_mod = mod_tensor
            else:
                ks_init = add_init(f"{ctag}_ks", np.array([k_start], dtype=np.int64))
                ke_init = add_init(f"{ctag}_ke", np.array([k_end], dtype=np.int64))
                c_offset = f"{ctag}_offset"
                nodes.append(
                    helper.make_node(
                        "Slice",
                        inputs=[offset_tensor, ks_init, ke_init, axis_2],
                        outputs=[c_offset],
                        name=f"{ctag}_SliceOffset",
                    )
                )
                c_mod = f"{ctag}_mod"
                nodes.append(
                    helper.make_node(
                        "Slice",
                        inputs=[mod_tensor, ks_init, ke_init, axis_3],
                        outputs=[c_mod],
                        name=f"{ctag}_SliceMod",
                    )
                )

            # Tiny kernel base offsets for this chunk (e.g. 7 floats instead of 24.5 MiB!)
            k_off_y_name = add_init(
                f"{ctag}_koff_y", np.ascontiguousarray(k_off_y_all[:, :, k_start:k_end])
            )
            k_off_x_name = add_init(
                f"{ctag}_koff_x", np.ascontiguousarray(k_off_x_all[:, :, k_start:k_end])
            )

            # 1. Floor & fractional weights directly on small learned offsets
            o_floor = f"{ctag}_o_floor"
            o_frac = f"{ctag}_o_frac"
            oy_fl = f"{ctag}_oy_fl"
            ox_fl = f"{ctag}_ox_fl"
            dy_f = f"{ctag}_dy"
            dx_f = f"{ctag}_dx"
            y0_k = f"{ctag}_y0_k"
            x0_k = f"{ctag}_x0_k"
            y0_f = f"{ctag}_y0_f"
            x0_f = f"{ctag}_x0_f"
            y1_f = f"{ctag}_y1_f"
            x1_f = f"{ctag}_x1_f"
            y0c_f = f"{ctag}_y0c_f"
            y1c_f = f"{ctag}_y1c_f"
            x0c_f = f"{ctag}_x0c_f"
            x1c_f = f"{ctag}_x1c_f"
            y0c_i32 = f"{ctag}_y0c_i32"
            y1c_i32 = f"{ctag}_y1c_i32"
            x0c_i32 = f"{ctag}_x0c_i32"
            x1c_i32 = f"{ctag}_x1c_i32"
            y0_row_i32 = f"{ctag}_y0_row_i32"
            y1_row_i32 = f"{ctag}_y1_row_i32"

            nodes.extend(
                [
                    helper.make_node("Floor", [c_offset], [o_floor], name=f"{ctag}_Floor"),
                    helper.make_node("Sub", [c_offset, o_floor], [o_frac], name=f"{ctag}_Frac"),
                    helper.make_node(
                        "Slice", [o_floor, slice_0, slice_1, axis_3], [oy_fl], name=f"{ctag}_SliceOy"
                    ),
                    helper.make_node(
                        "Slice", [o_floor, slice_1, slice_2, axis_3], [ox_fl], name=f"{ctag}_SliceOx"
                    ),
                    helper.make_node(
                        "Slice", [o_frac, slice_0, slice_1, axis_3], [dy_f], name=f"{ctag}_SliceDy"
                    ),
                    helper.make_node(
                        "Slice", [o_frac, slice_1, slice_2, axis_3], [dx_f], name=f"{ctag}_SliceDx"
                    ),
                    # Integer coordinates in [-50, 320] are 100% exact in both FP16 and FP32
                    helper.make_node("Add", [oy_fl, k_off_y_name], [y0_k], name=f"{ctag}_AddKy"),
                    helper.make_node("Add", [y0_k, arange_h_name], [y0_f], name=f"{ctag}_AddHy"),
                    helper.make_node("Add", [ox_fl, k_off_x_name], [x0_k], name=f"{ctag}_AddKx"),
                    helper.make_node("Add", [x0_k, arange_w_name], [x0_f], name=f"{ctag}_AddWx"),
                    helper.make_node("Add", [y0_f, const_one_f], [y1_f], name=f"{ctag}_AddY1"),
                    helper.make_node("Add", [x0_f, const_one_f], [x1_f], name=f"{ctag}_AddX1"),
                    helper.make_node(
                        "Clip", [y0_f, const_zero_f, const_max_y_f], [y0c_f], name=f"{ctag}_ClipY0"
                    ),
                    helper.make_node(
                        "Clip", [y1_f, const_zero_f, const_max_y_f], [y1c_f], name=f"{ctag}_ClipY1"
                    ),
                    helper.make_node(
                        "Clip", [x0_f, const_zero_f, const_max_x_f], [x0c_f], name=f"{ctag}_ClipX0"
                    ),
                    helper.make_node(
                        "Clip", [x1_f, const_zero_f, const_max_x_f], [x1c_f], name=f"{ctag}_ClipX1"
                    ),
                    # Cast to exact INT32 BEFORE multiplying by W_p (prevents FP16 rounding > 2048!)
                    helper.make_node(
                        "Cast", [y0c_f], [y0c_i32], name=f"{ctag}_CastY0", to=TensorProto.INT32
                    ),
                    helper.make_node(
                        "Cast", [y1c_f], [y1c_i32], name=f"{ctag}_CastY1", to=TensorProto.INT32
                    ),
                    helper.make_node(
                        "Cast", [x0c_f], [x0c_i32], name=f"{ctag}_CastX0", to=TensorProto.INT32
                    ),
                    helper.make_node(
                        "Cast", [x1c_f], [x1c_i32], name=f"{ctag}_CastX1", to=TensorProto.INT32
                    ),
                    helper.make_node(
                        "Mul", [y0c_i32, const_wp_i32], [y0_row_i32], name=f"{ctag}_MulY0Wp"
                    ),
                    helper.make_node(
                        "Mul", [y1c_i32, const_wp_i32], [y1_row_i32], name=f"{ctag}_MulY1Wp"
                    ),
                ]
            )

            one_m_dy = f"{ctag}_1m_dy"
            one_m_dx = f"{ctag}_1m_dx"
            w_shape = add_init(f"{ctag}_w_shape", np.array([n_pts, 1], dtype=np.int64))
            idx_shape = add_init(f"{ctag}_idx_shape", np.array([n_pts], dtype=np.int64))

            nodes.extend(
                [
                    helper.make_node("Sub", [const_one_f, dy_f], [one_m_dy], name=f"{ctag}_1mDy"),
                    helper.make_node("Sub", [const_one_f, dx_f], [one_m_dx], name=f"{ctag}_1mDx"),
                ]
            )

            corners = [
                ("00", y0_row_i32, x0c_i32, one_m_dx, one_m_dy),
                ("01", y0_row_i32, x1c_i32, dx_f, one_m_dy),
                ("10", y1_row_i32, x0c_i32, one_m_dx, dy_f),
                ("11", y1_row_i32, x1c_i32, dx_f, dy_f),
            ]

            acc_pts: str | None = None
            for corner_tag, y_row_i32, x_i32, wx, wy in corners:
                idx_nd_i32 = f"{ctag}_idx{corner_tag}_nd"
                idx_flat_i32 = f"{ctag}_idx{corner_tag}_i32"
                w_raw = f"{ctag}_w{corner_tag}_raw"
                w_flat = f"{ctag}_w{corner_tag}_flat"
                gathered = f"{ctag}_g{corner_tag}"
                weighted = f"{ctag}_wg{corner_tag}"

                nodes.extend(
                    [
                        helper.make_node(
                            "Add",
                            [y_row_i32, x_i32],
                            [idx_nd_i32],
                            name=f"{ctag}_IdxAdd{corner_tag}",
                        ),
                        helper.make_node(
                            "Reshape",
                            [idx_nd_i32, idx_shape],
                            [idx_flat_i32],
                            name=f"{ctag}_IdxReshape{corner_tag}",
                        ),
                        helper.make_node(
                            "Gather",
                            [data_flat, idx_flat_i32],
                            [gathered],
                            name=f"{ctag}_Gather{corner_tag}",
                            axis=0,
                        ),
                        helper.make_node("Mul", [wx, wy], [w_raw], name=f"{ctag}_WMul{corner_tag}"),
                        helper.make_node(
                            "Reshape",
                            [w_raw, w_shape],
                            [w_flat],
                            name=f"{ctag}_WReshape{corner_tag}",
                        ),
                        helper.make_node(
                            "Mul",
                            [gathered, w_flat],
                            [weighted],
                            name=f"{ctag}_ApplyW{corner_tag}",
                        ),
                    ]
                )

                if acc_pts is None:
                    acc_pts = weighted
                else:
                    next_acc = f"{ctag}_acc_{corner_tag}"
                    nodes.append(
                        helper.make_node(
                            "Add", [acc_pts, weighted], [next_acc], name=f"{ctag}_Add{corner_tag}"
                        )
                    )
                    acc_pts = next_acc

            assert acc_pts is not None

            mod_flat = f"{ctag}_mod_flat"
            modulated = f"{ctag}_modulated"
            nodes.append(
                helper.make_node("Reshape", [c_mod, w_shape], [mod_flat], name=f"{ctag}_ModReshape")
            )
            nodes.append(
                helper.make_node("Mul", [acc_pts, mod_flat], [modulated], name=f"{ctag}_ApplyMod")
            )

            s_4d_shape = add_init(
                f"{ctag}_s4d_shape", np.array([kc, height, width, c_in], dtype=np.int64)
            )
            s_nchw_shape = add_init(
                f"{ctag}_snchw_shape", np.array([1, c_in * kc, height, width], dtype=np.int64)
            )
            s_4d = f"{ctag}_s4d"
            s_trans = f"{ctag}_s_trans"
            s_nchw = f"{ctag}_s_nchw"

            nodes.extend(
                [
                    helper.make_node("Reshape", [modulated, s_4d_shape], [s_4d], name=f"{ctag}_S4D"),
                    helper.make_node(
                        "Transpose",
                        [s_4d],
                        [s_trans],
                        name=f"{ctag}_STranspose",
                        perm=[3, 0, 1, 2],
                    ),
                    helper.make_node(
                        "Reshape", [s_trans, s_nchw_shape], [s_nchw], name=f"{ctag}_SNCHW"
                    ),
                ]
            )

            w_chunk_arr = np.ascontiguousarray(
                weight_flat_k[:, :, k_start:k_end].reshape(c_out, c_in * kc, 1, 1)
            )
            w_chunk_name = add_init(f"{ctag}_W1x1", w_chunk_arr)
            conv_inputs = [s_nchw, w_chunk_name]
            if ci == 0 and bias_name is not None:
                conv_inputs.append(bias_name)

            conv_out_name = conv_node.output[0] if num_chunks == 1 else f"{ctag}_conv_out"
            nodes.append(
                helper.make_node(
                    "Conv",
                    inputs=conv_inputs,
                    outputs=[conv_out_name],
                    name=f"{ctag}_Conv1x1",
                    kernel_shape=[1, 1],
                    strides=[1, 1],
                    pads=[0, 0, 0, 0],
                    dilations=[1, 1],
                    group=1,
                )
            )

            if acc_conv_out is None:
                acc_conv_out = conv_out_name
            else:
                is_last = ci == num_chunks - 1
                next_conv_acc = conv_node.output[0] if is_last else f"{ctag}_conv_acc"
                nodes.append(
                    helper.make_node(
                        "Add",
                        [acc_conv_out, conv_out_name],
                        [next_conv_acc],
                        name=f"{ctag}_ConvAcc",
                    )
                )
                acc_conv_out = next_conv_acc

        replacements[id(conv_node)] = nodes
        if num_chunks > 1:
            peak_fp16_mb = (c_in * chunk_k * height * width * 2) / (1024 * 1024)
            orig_fp16_mb = (c_in * k_total * height * width * 2) / (1024 * 1024)
            print(
                f"Rewrote DeformConv2d {prefix} (K={k_total}, {height}x{width}): "
                f"{num_chunks} chunks x {chunk_k} taps (peak {orig_fp16_mb:.1f} -> {peak_fp16_mb:.1f} MiB FP16)"
            )

    rebuilt_nodes: list[onnx.NodeProto] = []
    for node in model.graph.node:
        rep = replacements.get(id(node))
        if rep is not None:
            rebuilt_nodes.extend(rep)
        else:
            rebuilt_nodes.append(node)

    del model.graph.node[:]
    model.graph.node.extend(rebuilt_nodes)
    model.graph.initializer.extend(new_initializers)

    pruned_nodes, pruned_inits = prune_dead_nodes_and_initializers(model)
    print(
        f"Rewrote {len(sum_nodes)} DeformConv2d blocks; pruned {pruned_nodes} dead nodes and {pruned_inits} dead initializers."
    )
    return len(sum_nodes)


def assert_webgpu_compatibility(model: onnx.ModelProto) -> None:
    """Fail export if any WebGPU-hostile op or buffer-limit violation remains in the graph."""
    violations: list[str] = []
    for node in model.graph.node:
        ni = sum(1 for x in node.input if x)
        no = sum(1 for x in node.output if x)
        if node.op_type in {"GatherND", "ScatterND", "Sum"}:
            violations.append(f"Unsupported/CPU-fallback op {node.op_type} ({node.name})")
        elif node.op_type == "Concat" and ni + no > MAX_WEBGPU_STORAGE_BUFFERS:
            violations.append(f"{node.op_type} {node.name} (in={ni}, out={no})")
        elif node.op_type == "Split" and 1 + no > MAX_WEBGPU_STORAGE_BUFFERS:
            violations.append(f"{node.op_type} {node.name} (in={ni}, out={no})")

    if violations:
        details = "\n  ".join(violations[:12])
        raise RuntimeError(
            f"Model still has {len(violations)} WebGPU compatibility violation(s):\n  {details}"
        )


def main() -> None:
    parser = argparse.ArgumentParser(description="Build WebGPU-native Mixed-FP16 BiRefNet-lite ONNX")
    parser.add_argument("--input", required=True, type=Path, help="Path to FP32 ONNX model")
    parser.add_argument("--out-dir", required=True, type=Path, help="Output directory")
    parser.add_argument("--slug", default="birefnet-lite-mixed-fp16", help="Output model slug")
    parser.add_argument(
        "--save-rewritten-fp32",
        type=Path,
        default=None,
        help="Optional path to save rewritten FP32 model for numerical equivalence testing",
    )
    args = parser.parse_args()

    model = onnx.load(str(args.input))
    print(f"Loaded FP32 model: {len(model.graph.node)} nodes")

    collapse_image2patches_subgraphs(model)
    model = fold_fp32_constants_with_ort(model)
    rewrite_deform_conv_for_webgpu(model)
    assert_webgpu_compatibility(model)
    print(f"Final rewritten FP32 graph: {len(model.graph.node)} nodes")

    if args.save_rewritten_fp32 is not None:
        args.save_rewritten_fp32.parent.mkdir(parents=True, exist_ok=True)
        onnx.save(model, str(args.save_rewritten_fp32))
        print(f"Saved rewritten FP32 reference: {args.save_rewritten_fp32}")

    mixed_model = float16.convert_float_to_float16(
        model,
        keep_io_types=True,
        op_block_list=SENSITIVE_FP32_OPS,
    )
    assert_webgpu_compatibility(mixed_model)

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
