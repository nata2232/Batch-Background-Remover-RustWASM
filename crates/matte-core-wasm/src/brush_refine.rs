use std::collections::VecDeque;

use crate::crop_export::{
    downscale_straight_rgba_thumbnail, CleanAlphaBBox, CLEAN_BBOX_ALPHA_THRESHOLD,
};
use crate::decontamination::{decontaminate_foreground_in_place, DecontaminationConfig};
use crate::guided_filter::{trimap_guided_filter, GuidedFilterConfig};
use crate::png_encode::encode_straight_rgba_png;
use crate::trimap_band::{compress_mask_lz4, TRIMAP_BG, TRIMAP_FG, TRIMAP_UNKNOWN};

/// Extra context padding around the dirty brush bounding box (Milestone 4).
pub const DIRTY_ROI_MARGIN_PX: u32 = 24;

/// Maximum retained Dirty-ROI undo patches per session.
pub const MAX_UNDO_STEPS: usize = 20;

/// Hard memory budget for retained Dirty-ROI undo snapshots (96 MiB compressed).
pub const MAX_UNDO_BYTES: usize = 96 * 1024 * 1024;

/// Maximum polyline vertices rasterized in a single stroke (uniformly decimated if exceeded).
pub const MAX_STROKE_POINTS: usize = 2048;

/// Supported local refinement brush modes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BrushMode {
    Keep,
    Erase,
    SmartEdge,
}

impl BrushMode {
    pub fn from_code(code: u8) -> Self {
        match code {
            0 => Self::Keep,
            1 => Self::Erase,
            _ => Self::SmartEdge,
        }
    }
}

/// Dirty-ROI RGBA patch returned to the Canvas UI after each stroke or undo (< 50ms on 4K).
#[derive(Debug, Clone)]
pub struct BrushRoiPatch {
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
    pub rgba: Vec<u8>,
}

/// Final persisted outputs produced when committing a brush editing session.
#[derive(Debug, Clone)]
pub struct BrushCommitResult {
    pub base_png: Vec<u8>,
    pub mask_lz4: Vec<u8>,
    pub thumb_png: Vec<u8>,
    pub bbox: CleanAlphaBBox,
    pub thumb_w: u32,
    pub thumb_h: u32,
}

struct UndoEntry {
    x: usize,
    y: usize,
    width: usize,
    height: usize,
    prev_alpha_lz4: Vec<u8>,
    prev_rgba_lz4: Vec<u8>,
}

impl UndoEntry {
    fn retained_bytes(&self) -> usize {
        self.prev_alpha_lz4.len() + self.prev_rgba_lz4.len()
    }
}

fn decompress_roi_lz4_exact(compressed: &[u8], expected_len: usize) -> Option<Vec<u8>> {
    let (declared, payload) = lz4_flex::block::uncompressed_size(compressed).ok()?;
    if declared != expected_len {
        return None;
    }
    let out = lz4_flex::block::decompress(payload, declared).ok()?;
    if out.len() != expected_len {
        return None;
    }
    Some(out)
}

/// Persistent in-WASM local refinement session holding the original unmasked RGB,
/// working straight-alpha cutout RGBA, 8-bit alpha matte, and bounded LZ4 Dirty-ROI undo history.
pub struct BrushSessionCore {
    width: usize,
    height: usize,
    orig_rgba: Vec<u8>,
    work_rgba: Vec<u8>,
    alpha: Vec<u8>,
    undo_stack: VecDeque<UndoEntry>,
    undo_bytes: usize,
}

fn dist_sq_to_segment(px: f64, py: f64, ax: f64, ay: f64, bx: f64, by: f64) -> f64 {
    let vx = bx - ax;
    let vy = by - ay;
    let len = vx.hypot(vy);
    let dx_a = px - ax;
    let dy_a = py - ay;
    if len <= 1e-6 {
        return dx_a * dx_a + dy_a * dy_a;
    }
    let ux = vx / len;
    let uy = vy / len;
    if dx_a * ux + dy_a * uy <= 0.0 {
        return dx_a * dx_a + dy_a * dy_a;
    }
    let dx_b = bx - px;
    let dy_b = by - py;
    if dx_b * ux + dy_b * uy <= 0.0 {
        return dx_b * dx_b + dy_b * dy_b;
    }
    // Split `(px * uy - py * ux)` from `(ax * vy - ay * vx) / len` to eliminate catastrophic
    // cancellation even on extreme diagonal coordinates like `[-1e38, -1e38] -> [1e38, 1e38]`.
    let perp = (px * uy - py * ux) - (ax * vy - ay * vx) / len;
    perp * perp
}

fn smoothstep_falloff(dist: f32, inner: f32, radius: f32) -> f32 {
    if !dist.is_finite() || dist >= radius {
        return 0.0;
    }
    if dist <= inner {
        return 1.0;
    }
    let span = (radius - inner).max(1e-4);
    let t = (1.0 - (dist - inner) / span).clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

fn collect_sanitized_stroke_points(points: &[f32]) -> Vec<[f32; 2]> {
    let num_pts = points.len() / 2;
    let mut finite = Vec::with_capacity(num_pts.min(MAX_STROKE_POINTS));
    for i in 0..num_pts {
        let px = points[i * 2];
        let py = points[i * 2 + 1];
        if px.is_finite() && py.is_finite() {
            finite.push([px, py]);
        }
    }
    if finite.len() <= MAX_STROKE_POINTS {
        return finite;
    }
    let total = finite.len();
    let mut decimated = Vec::with_capacity(MAX_STROKE_POINTS);
    let denom = (MAX_STROKE_POINTS - 1) as u64;
    let last_idx = (total - 1) as u64;
    for k in 0..MAX_STROKE_POINTS {
        let src_idx = ((k as u64 * last_idx) / denom) as usize;
        decimated.push(finite[src_idx]);
    }
    decimated
}

fn compute_tight_alpha_bbox(alpha: &[u8], width: usize, height: usize) -> CleanAlphaBBox {
    let mut min_x = width;
    let mut min_y = height;
    let mut max_x = 0usize;
    let mut max_y = 0usize;
    let mut any = false;

    for y in 0..height {
        let row = &alpha[y * width..(y + 1) * width];
        let mut row_hit = false;
        for (x, &a) in row.iter().enumerate() {
            if a >= CLEAN_BBOX_ALPHA_THRESHOLD {
                row_hit = true;
                if x < min_x {
                    min_x = x;
                }
                if x > max_x {
                    max_x = x;
                }
            }
        }
        if row_hit {
            any = true;
            if y < min_y {
                min_y = y;
            }
            if y > max_y {
                max_y = y;
            }
        }
    }

    if !any {
        return CleanAlphaBBox {
            x: 0,
            y: 0,
            width: width as u32,
            height: height as u32,
        };
    }

    CleanAlphaBBox {
        x: min_x as u32,
        y: min_y as u32,
        width: (max_x - min_x + 1) as u32,
        height: (max_y - min_y + 1) as u32,
    }
}

impl BrushSessionCore {
    pub fn new(
        orig_rgba: Vec<u8>,
        work_rgba: Vec<u8>,
        alpha: Vec<u8>,
        width: usize,
        height: usize,
    ) -> Result<Self, String> {
        let n = width
            .checked_mul(height)
            .ok_or_else(|| "BrushSessionCore dimensions overflow".to_string())?;
        let expected_rgba = n
            .checked_mul(4)
            .ok_or_else(|| "BrushSessionCore RGBA size overflow".to_string())?;
        if n == 0
            || orig_rgba.len() != expected_rgba
            || work_rgba.len() != expected_rgba
            || alpha.len() != n
        {
            return Err("Invalid buffer dimensions for BrushSessionCore".to_string());
        }
        Ok(Self {
            width,
            height,
            orig_rgba,
            work_rgba,
            alpha,
            undo_stack: VecDeque::with_capacity(MAX_UNDO_STEPS),
            undo_bytes: 0,
        })
    }

    pub fn width(&self) -> usize {
        self.width
    }

    pub fn height(&self) -> usize {
        self.height
    }

    pub fn work_rgba(&self) -> &[u8] {
        &self.work_rgba
    }

    pub fn alpha(&self) -> &[u8] {
        &self.alpha
    }

    pub fn can_undo(&self) -> bool {
        !self.undo_stack.is_empty()
    }

    pub fn undo_bytes(&self) -> usize {
        self.undo_bytes
    }

    fn extract_roi_rgba(&self, rx: usize, ry: usize, rw: usize, rh: usize) -> Vec<u8> {
        let mut out = vec![0u8; rw * rh * 4];
        for dy in 0..rh {
            let src_start = ((ry + dy) * self.width + rx) * 4;
            let dst_start = dy * rw * 4;
            out[dst_start..dst_start + rw * 4]
                .copy_from_slice(&self.work_rgba[src_start..src_start + rw * 4]);
        }
        out
    }

    fn push_undo_roi(&mut self, rx: usize, ry: usize, rw: usize, rh: usize) {
        let prev_alpha_lz4 = {
            let mut prev_alpha = vec![0u8; rw * rh];
            for dy in 0..rh {
                let src_a = (ry + dy) * self.width + rx;
                let dst_a = dy * rw;
                prev_alpha[dst_a..dst_a + rw].copy_from_slice(&self.alpha[src_a..src_a + rw]);
            }
            compress_mask_lz4(&prev_alpha)
        };

        let prev_rgba_lz4 = {
            let prev_rgba = self.extract_roi_rgba(rx, ry, rw, rh);
            lz4_flex::block::compress_prepend_size(&prev_rgba)
        };

        let entry = UndoEntry {
            x: rx,
            y: ry,
            width: rw,
            height: rh,
            prev_alpha_lz4,
            prev_rgba_lz4,
        };
        let entry_bytes = entry.retained_bytes();
        if entry_bytes > MAX_UNDO_BYTES {
            // Single incompressible ROI exceeds the undo memory ceiling: drop prior history
            // so undo never skips over this stroke and retained RAM stays strictly bounded.
            self.undo_stack.clear();
            self.undo_bytes = 0;
            return;
        }
        while self.undo_stack.len() >= MAX_UNDO_STEPS
            || self.undo_bytes.saturating_add(entry_bytes) > MAX_UNDO_BYTES
        {
            if let Some(evicted) = self.undo_stack.pop_front() {
                self.undo_bytes = self.undo_bytes.saturating_sub(evicted.retained_bytes());
            } else {
                break;
            }
        }
        self.undo_bytes += entry_bytes;
        self.undo_stack.push_back(entry);
    }

    /// Applies a single brush polyline stroke exclusively inside its Dirty ROI + 24px margin.
    /// - `Keep`: restores exact original RGB pixels from `orig_rgba` and pushes alpha toward 255.
    /// - `Erase`: pushes alpha toward 0 and clears transparent RGB.
    /// - `SmartEdge`: runs Trimap-Constrained Fast Guided Filter + Pull-Push Decontamination
    ///   strictly inside the Dirty ROI using `orig_rgba` as color guide.
    pub fn apply_stroke(
        &mut self,
        points: &[f32],
        radius: f32,
        mode: BrushMode,
        hardness: f32,
    ) -> Option<BrushRoiPatch> {
        if self.width == 0 || self.height == 0 || !radius.is_finite() || radius <= 0.0 {
            return None;
        }

        let valid_pts = collect_sanitized_stroke_points(points);
        if valid_pts.is_empty() {
            return None;
        }

        let r = radius.clamp(1.0, 256.0);
        let hard = if hardness.is_finite() {
            hardness.clamp(0.1, 0.98)
        } else {
            0.7
        };
        let inner = r * hard;

        let mut min_x = f64::INFINITY;
        let mut min_y = f64::INFINITY;
        let mut max_x = f64::NEG_INFINITY;
        let mut max_y = f64::NEG_INFINITY;
        for &[px_f, py_f] in &valid_pts {
            let px = f64::from(px_f);
            let py = f64::from(py_f);
            if px < min_x {
                min_x = px;
            }
            if px > max_x {
                max_x = px;
            }
            if py < min_y {
                min_y = py;
            }
            if py > max_y {
                max_y = py;
            }
        }

        // Clamp ROI bounds in f64 before casting to usize so extreme coordinates like +/-1e30 never wrap
        let margin = f64::from(r.ceil()) + f64::from(DIRTY_ROI_MARGIN_PX);
        let wf = self.width as f64;
        let hf = self.height as f64;
        let rx0 = ((min_x.floor() - margin).clamp(0.0, wf) as usize).min(self.width);
        let ry0 = ((min_y.floor() - margin).clamp(0.0, hf) as usize).min(self.height);
        let rx1 = ((max_x.ceil() + margin + 1.0).clamp(0.0, wf) as usize).min(self.width);
        let ry1 = ((max_y.ceil() + margin + 1.0).clamp(0.0, hf) as usize).min(self.height);

        if rx1 <= rx0 || ry1 <= ry0 {
            return None;
        }
        let rw = rx1.saturating_sub(rx0);
        let rh = ry1.saturating_sub(ry0);
        if rw == 0 || rh == 0 {
            return None;
        }

        self.push_undo_roi(rx0, ry0, rw, rh);

        // Rasterize polyline capsule falloff weights as compact `u8` (4x lower RAM on 6K strokes)
        let r_f64 = f64::from(r);
        let r_sq = r_f64 * r_f64;
        let mut strength = vec![0u8; rw * rh];
        let rx0_f = rx0 as f64;
        let ry0_f = ry0 as f64;
        let rx1_f = rx1 as f64;
        let ry1_f = ry1 as f64;

        if valid_pts.len() == 1 {
            let ax = f64::from(valid_pts[0][0]);
            let ay = f64::from(valid_pts[0][1]);
            let sx0 = ((ax - r_f64).floor().clamp(rx0_f, rx1_f) as usize).clamp(rx0, rx1);
            let sx1 = ((ax + r_f64).ceil().clamp(rx0_f, rx1_f) as usize)
                .saturating_add(1)
                .clamp(rx0, rx1);
            let sy0 = ((ay - r_f64).floor().clamp(ry0_f, ry1_f) as usize).clamp(ry0, ry1);
            let sy1 = ((ay + r_f64).ceil().clamp(ry0_f, ry1_f) as usize)
                .saturating_add(1)
                .clamp(ry0, ry1);

            for y in sy0..sy1 {
                let py = y as f64 + 0.5;
                let dy = y - ry0;
                let s_row = &mut strength[dy * rw..(dy + 1) * rw];
                for x in sx0..sx1 {
                    let px = x as f64 + 0.5;
                    let dx0 = px - ax;
                    let dy0 = py - ay;
                    let dsq = dx0 * dx0 + dy0 * dy0;
                    if dsq < r_sq {
                        let w = smoothstep_falloff(dsq.sqrt() as f32, inner, r);
                        let w_u8 = (w * 255.0 + 0.5).clamp(0.0, 255.0) as u8;
                        let slot = &mut s_row[x - rx0];
                        if w_u8 > *slot {
                            *slot = w_u8;
                        }
                    }
                }
            }
        } else {
            for seg in 0..(valid_pts.len() - 1) {
                let ax = f64::from(valid_pts[seg][0]);
                let ay = f64::from(valid_pts[seg][1]);
                let bx = f64::from(valid_pts[seg + 1][0]);
                let by = f64::from(valid_pts[seg + 1][1]);

                let sx0 = ((ax.min(bx) - r_f64).floor().clamp(rx0_f, rx1_f) as usize)
                    .clamp(rx0, rx1);
                let sx1 = ((ax.max(bx) + r_f64).ceil().clamp(rx0_f, rx1_f) as usize)
                    .saturating_add(1)
                    .clamp(rx0, rx1);
                let sy0 = ((ay.min(by) - r_f64).floor().clamp(ry0_f, ry1_f) as usize)
                    .clamp(ry0, ry1);
                let sy1 = ((ay.max(by) + r_f64).ceil().clamp(ry0_f, ry1_f) as usize)
                    .saturating_add(1)
                    .clamp(ry0, ry1);

                if sx1 <= sx0 || sy1 <= sy0 {
                    continue;
                }

                for y in sy0..sy1 {
                    let py = y as f64 + 0.5;
                    let dy = y - ry0;
                    let s_row = &mut strength[dy * rw..(dy + 1) * rw];
                    for x in sx0..sx1 {
                        let slot = &mut s_row[x - rx0];
                        if *slot == 255 {
                            continue;
                        }
                        let px = x as f64 + 0.5;
                        let dsq = dist_sq_to_segment(px, py, ax, ay, bx, by);
                        if dsq < r_sq {
                            let w = smoothstep_falloff(dsq.sqrt() as f32, inner, r);
                            let w_u8 = (w * 255.0 + 0.5).clamp(0.0, 255.0) as u8;
                            if w_u8 > *slot {
                                *slot = w_u8;
                            }
                        }
                    }
                }
            }
        }

        const INV255: f32 = 1.0 / 255.0;
        match mode {
            BrushMode::Keep => {
                let orig_px: &[[u8; 4]] = bytemuck::cast_slice(&self.orig_rgba);
                let work_px: &mut [[u8; 4]] = bytemuck::cast_slice_mut(&mut self.work_rgba);
                for dy in 0..rh {
                    let g_row = (ry0 + dy) * self.width + rx0;
                    let s_row = &strength[dy * rw..(dy + 1) * rw];
                    for (dx, &w_u8) in s_row.iter().enumerate() {
                        if w_u8 == 0 {
                            continue;
                        }
                        let w = f32::from(w_u8) * INV255;
                        let gi = g_row + dx;
                        let old_a_u8 = self.alpha[gi];
                        let old_a = f32::from(old_a_u8);
                        let new_a = (old_a + (255.0 - old_a) * w + 0.5).clamp(0.0, 255.0) as u8;
                        self.alpha[gi] = new_a;
                        let [or, og, ob, _] = orig_px[gi];
                        if old_a_u8 == 0 || w_u8 == 255 {
                            work_px[gi] = [or, og, ob, new_a];
                        } else {
                            // Smoothly blend toward original RGB on feathered edges so soft Keep
                            // strokes never stamp raw green-screen spill onto decontaminated hair.
                            let [wr, wg, wb, _] = work_px[gi];
                            let inv_w = 1.0 - w;
                            work_px[gi] = [
                                (f32::from(wr) * inv_w + f32::from(or) * w + 0.5).clamp(0.0, 255.0)
                                    as u8,
                                (f32::from(wg) * inv_w + f32::from(og) * w + 0.5).clamp(0.0, 255.0)
                                    as u8,
                                (f32::from(wb) * inv_w + f32::from(ob) * w + 0.5).clamp(0.0, 255.0)
                                    as u8,
                                new_a,
                            ];
                        }
                    }
                }
            }
            BrushMode::Erase => {
                let work_px: &mut [[u8; 4]] = bytemuck::cast_slice_mut(&mut self.work_rgba);
                for dy in 0..rh {
                    let g_row = (ry0 + dy) * self.width + rx0;
                    let s_row = &strength[dy * rw..(dy + 1) * rw];
                    for (dx, &w_u8) in s_row.iter().enumerate() {
                        if w_u8 == 0 {
                            continue;
                        }
                        let w = f32::from(w_u8) * INV255;
                        let gi = g_row + dx;
                        let old_a = f32::from(self.alpha[gi]);
                        let new_a = (old_a * (1.0 - w) + 0.5).clamp(0.0, 255.0) as u8;
                        self.alpha[gi] = new_a;
                        if new_a == 0 {
                            work_px[gi] = [0, 0, 0, 0];
                        } else {
                            work_px[gi][3] = new_a;
                        }
                    }
                }
            }
            BrushMode::SmartEdge => {
                const SMART_EDGE_TILE_MAX_PX: usize = 2_000_000;
                const SMART_EDGE_TILE_SIDE: usize = 1024;
                const SMART_EDGE_TILE_HALO: usize = 32;

                if rw.saturating_mul(rh) <= SMART_EDGE_TILE_MAX_PX {
                    self.apply_smart_edge_tile(rx0, ry0, rw, rh, rx0, ry0, rw, &strength, r, 0);
                } else {
                    // Tile oversized SmartEdge ROIs (e.g. diagonal 6K stroke) in 1024x1024 chunks
                    // with 32px context halo, skipping off-stroke tiles so peak temp RAM stays ~12 MiB.
                    let mut ty = ry0;
                    while ty < ry1 {
                        let ty_end = (ty + SMART_EDGE_TILE_SIDE).min(ry1);
                        let mut tx = rx0;
                        while tx < rx1 {
                            let tx_end = (tx + SMART_EDGE_TILE_SIDE).min(rx1);
                            let mut tile_active = false;
                            for y in ty..ty_end {
                                let row_off = (y - ry0) * rw;
                                if strength[row_off + (tx - rx0)..row_off + (tx_end - rx0)]
                                    .iter()
                                    .any(|&v| v > 0)
                                {
                                    tile_active = true;
                                    break;
                                }
                            }
                            if tile_active {
                                self.apply_smart_edge_tile(
                                    tx,
                                    ty,
                                    tx_end - tx,
                                    ty_end - ty,
                                    rx0,
                                    ry0,
                                    rw,
                                    &strength,
                                    r,
                                    SMART_EDGE_TILE_HALO,
                                );
                            }
                            tx = tx_end;
                        }
                        ty = ty_end;
                    }
                }
            }
        }

        let patch_rgba = self.extract_roi_rgba(rx0, ry0, rw, rh);
        Some(BrushRoiPatch {
            x: rx0 as u32,
            y: ry0 as u32,
            width: rw as u32,
            height: rh as u32,
            rgba: patch_rgba,
        })
    }

    /// Executes Trimap Guided Filter + seed-guarded Decontamination on one SmartEdge tile,
    /// writing back only pixels inside `(tx0..tx0+tw, ty0..ty0+th)` with smooth `w`-blended RGB.
    #[allow(clippy::too_many_arguments)]
    fn apply_smart_edge_tile(
        &mut self,
        tx0: usize,
        ty0: usize,
        tw: usize,
        th: usize,
        rx0: usize,
        ry0: usize,
        rw: usize,
        strength: &[u8],
        radius: f32,
        halo: usize,
    ) {
        const INV255: f32 = 1.0 / 255.0;
        let px0 = tx0.saturating_sub(halo);
        let py0 = ty0.saturating_sub(halo);
        let px1 = (tx0 + tw + halo).min(self.width);
        let py1 = (ty0 + th + halo).min(self.height);
        let pw = px1 - px0;
        let ph = py1 - py0;
        if pw == 0 || ph == 0 {
            return;
        }
        let rx1 = rx0 + rw;
        let ry1 = ry0 + (strength.len() / rw);

        let mut roi_orig = vec![0u8; pw * ph * 4];
        let mut roi_alpha = vec![0u8; pw * ph];
        let mut roi_trimap = vec![TRIMAP_UNKNOWN; pw * ph];

        for dy in 0..ph {
            let gy = py0 + dy;
            let g_idx = gy * self.width + px0;
            let r_idx = dy * pw;
            roi_orig[r_idx * 4..(r_idx + pw) * 4]
                .copy_from_slice(&self.orig_rgba[g_idx * 4..(g_idx + pw) * 4]);
            roi_alpha[r_idx..r_idx + pw].copy_from_slice(&self.alpha[g_idx..g_idx + pw]);

            let in_y = gy >= ry0 && gy < ry1;
            for dx in 0..pw {
                let gx = px0 + dx;
                let li = r_idx + dx;
                let w_u8 = if in_y && gx >= rx0 && gx < rx1 {
                    strength[(gy - ry0) * rw + (gx - rx0)]
                } else {
                    0
                };
                if w_u8 > 13 {
                    roi_trimap[li] = TRIMAP_UNKNOWN;
                } else {
                    let a = roi_alpha[li];
                    roi_trimap[li] = if a >= 245 {
                        TRIMAP_FG
                    } else if a <= 10 {
                        TRIMAP_BG
                    } else {
                        TRIMAP_UNKNOWN
                    };
                }
            }
        }

        let trimap_r = (radius * 0.7).round().clamp(8.0, 28.0) as u32;
        let mut gf_cfg = GuidedFilterConfig::for_dimensions(pw, ph, trimap_r);
        gf_cfg.eps = 2e-4;
        if pw * ph > 350_000 {
            gf_cfg.subsample = gf_cfg.subsample.max(2);
        }
        let guided_alpha =
            trimap_guided_filter(&roi_orig, &roi_alpha, &roi_trimap, pw, ph, gf_cfg);

        // Smoothly blend refined alpha strictly within brushed pixels & verify FG/BG seed coverage
        let mut blended_alpha = roi_alpha;
        let mut has_fg_seed = false;
        let mut has_bg_seed = false;
        for dy in 0..ph {
            let gy = py0 + dy;
            let in_y = gy >= ry0 && gy < ry1;
            let r_idx = dy * pw;
            for dx in 0..pw {
                let gx = px0 + dx;
                let li = r_idx + dx;
                let w_u8 = if in_y && gx >= rx0 && gx < rx1 {
                    strength[(gy - ry0) * rw + (gx - rx0)]
                } else {
                    0
                };
                if w_u8 > 0 {
                    let w = f32::from(w_u8) * INV255;
                    let old_a = f32::from(blended_alpha[li]);
                    let new_a = f32::from(guided_alpha[li]);
                    blended_alpha[li] =
                        (old_a * (1.0 - w) + new_a * w + 0.5).clamp(0.0, 255.0) as u8;
                }
                let a = blended_alpha[li];
                if a >= 230 {
                    has_fg_seed = true;
                } else if a <= 13 {
                    has_bg_seed = true;
                }
            }
        }

        // Only run local decontamination when the ROI has BOTH solid FG and BG seeds;
        // prevents stamping `[128,128,128]` neutral gray fallback onto uniform translucent veils/hair.
        let run_decontam = has_fg_seed && has_bg_seed;
        let mut roi_decontam = roi_orig;
        if run_decontam {
            decontaminate_foreground_in_place(
                &mut roi_decontam,
                &blended_alpha,
                pw,
                ph,
                DecontaminationConfig::default(),
            );
        }

        let roi_px: &[[u8; 4]] = bytemuck::cast_slice(&roi_decontam);
        let work_px: &mut [[u8; 4]] = bytemuck::cast_slice_mut(&mut self.work_rgba);
        for gy in ty0..(ty0 + th) {
            let g_row = gy * self.width;
            let r_row = (gy - py0) * pw;
            let s_row = (gy - ry0) * rw;
            for gx in tx0..(tx0 + tw) {
                let w_u8 = strength[s_row + (gx - rx0)];
                if w_u8 == 0 {
                    continue;
                }
                let li = r_row + (gx - px0);
                let gi = g_row + gx;
                let old_a_u8 = self.alpha[gi];
                let new_a = blended_alpha[li];
                self.alpha[gi] = new_a;
                if new_a == 0 {
                    work_px[gi] = [0, 0, 0, 0];
                } else if !run_decontam && old_a_u8 > 0 {
                    // Preserve existing decontaminated RGB on seedless translucent ROIs
                    work_px[gi][3] = new_a;
                } else if old_a_u8 == 0 || w_u8 == 255 {
                    let [rr, rg, rb, _] = roi_px[li];
                    work_px[gi] = [rr, rg, rb, new_a];
                } else {
                    let w = f32::from(w_u8) * INV255;
                    let inv_w = 1.0 - w;
                    let [wr, wg, wb, _] = work_px[gi];
                    let [rr, rg, rb, _] = roi_px[li];
                    work_px[gi] = [
                        (f32::from(wr) * inv_w + f32::from(rr) * w + 0.5).clamp(0.0, 255.0) as u8,
                        (f32::from(wg) * inv_w + f32::from(rg) * w + 0.5).clamp(0.0, 255.0) as u8,
                        (f32::from(wb) * inv_w + f32::from(rb) * w + 0.5).clamp(0.0, 255.0) as u8,
                        new_a,
                    ];
                }
            }
        }
    }

    /// Reverts the most recent brush stroke in O(ROI) time (< 2ms).
    pub fn undo(&mut self) -> Option<BrushRoiPatch> {
        let entry = self.undo_stack.pop_back()?;
        self.undo_bytes = self.undo_bytes.saturating_sub(entry.retained_bytes());
        let roi_px = entry.width.checked_mul(entry.height)?;
        let roi_rgba_bytes = roi_px.checked_mul(4)?;
        let prev_alpha = decompress_roi_lz4_exact(&entry.prev_alpha_lz4, roi_px)?;
        let prev_rgba = decompress_roi_lz4_exact(&entry.prev_rgba_lz4, roi_rgba_bytes)?;

        for dy in 0..entry.height {
            let dst_a = (entry.y + dy) * self.width + entry.x;
            let src_a = dy * entry.width;
            self.alpha[dst_a..dst_a + entry.width]
                .copy_from_slice(&prev_alpha[src_a..src_a + entry.width]);

            let dst_p = dst_a * 4;
            let src_p = src_a * 4;
            self.work_rgba[dst_p..dst_p + entry.width * 4]
                .copy_from_slice(&prev_rgba[src_p..src_p + entry.width * 4]);
        }

        Some(BrushRoiPatch {
            x: entry.x as u32,
            y: entry.y as u32,
            width: entry.width as u32,
            height: entry.height as u32,
            rgba: prev_rgba,
        })
    }

    /// Commits current refined matte & straight-alpha pixels to `.base.png`, `.mask.lz4`,
    /// updated `cleanAlphaBBox`, and `<= thumb_max_px` straight-alpha thumbnail PNG.
    pub fn commit(&self, thumb_max_px: u32) -> Result<BrushCommitResult, String> {
        let bbox = compute_tight_alpha_bbox(&self.alpha, self.width, self.height);
        let mask_lz4 = compress_mask_lz4(&self.alpha);
        let base_png =
            encode_straight_rgba_png(&self.work_rgba, self.width as u32, self.height as u32)?;
        let (thumb_rgba, thumb_w, thumb_h) = downscale_straight_rgba_thumbnail(
            &self.work_rgba,
            self.width,
            self.height,
            (thumb_max_px as usize).clamp(32, 300),
        );
        let thumb_png = encode_straight_rgba_png(&thumb_rgba, thumb_w, thumb_h)?;

        Ok(BrushCommitResult {
            base_png,
            mask_lz4,
            thumb_png,
            bbox,
            thumb_w,
            thumb_h,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keep_brush_restores_exact_original_rgb_from_zeroed_background_and_supports_undo() {
        let w = 80usize;
        let h = 80usize;
        let mut orig = vec![0u8; w * h * 4];
        let mut work = vec![0u8; w * h * 4];
        let alpha = vec![0u8; w * h];

        // Original image has distinct red texture at (40, 40) that was previously erased to [0,0,0,0]
        for y in 0..h {
            for x in 0..w {
                let i = (y * w + x) * 4;
                orig[i..i + 4].copy_from_slice(&[215, 45, 30, 255]);
                work[i..i + 4].copy_from_slice(&[0, 0, 0, 0]);
            }
        }

        let mut session = BrushSessionCore::new(orig, work, alpha, w, h).expect("session init");
        let patch = session
            .apply_stroke(&[35.0, 40.0, 45.0, 40.0], 10.0, BrushMode::Keep, 0.8)
            .expect("stroke patch");

        assert!(patch.width > 0 && patch.height > 0);
        let center_idx = 40 * w + 40;
        assert_eq!(session.alpha()[center_idx], 255);
        assert_eq!(
            &session.work_rgba()[center_idx * 4..center_idx * 4 + 4],
            &[215, 45, 30, 255]
        );
        assert!(session.can_undo());

        // Erase stroke must bring center alpha back down to 0
        let _erase_patch = session
            .apply_stroke(&[40.0, 40.0], 8.0, BrushMode::Erase, 0.9)
            .expect("erase patch");
        assert_eq!(session.alpha()[center_idx], 0);
        assert_eq!(
            &session.work_rgba()[center_idx * 4..center_idx * 4 + 4],
            &[0, 0, 0, 0]
        );

        // Undo erase restores Keep result
        let _u1 = session.undo().expect("undo erase");
        assert_eq!(session.alpha()[center_idx], 255);
        assert_eq!(
            &session.work_rgba()[center_idx * 4..center_idx * 4 + 4],
            &[215, 45, 30, 255]
        );

        // Undo Keep restores initial empty state
        let _u2 = session.undo().expect("undo keep");
        assert_eq!(session.alpha()[center_idx], 0);
        assert!(!session.can_undo());
    }

    #[test]
    fn smart_edge_brush_refines_hair_transition_strictly_inside_dirty_roi() {
        let w = 100usize;
        let h = 100usize;
        let mut orig = vec![0u8; w * h * 4];
        let mut work = vec![0u8; w * h * 4];
        let mut alpha = vec![0u8; w * h];

        for y in 0..h {
            for x in 0..w {
                let idx = y * w + x;
                if x < 50 {
                    orig[idx * 4..idx * 4 + 4].copy_from_slice(&[240, 240, 240, 255]);
                    work[idx * 4..idx * 4 + 4].copy_from_slice(&[240, 240, 240, 255]);
                    alpha[idx] = 255;
                } else {
                    orig[idx * 4..idx * 4 + 4].copy_from_slice(&[20, 200, 40, 255]);
                    work[idx * 4..idx * 4 + 4].copy_from_slice(&[0, 0, 0, 0]);
                    alpha[idx] = 0;
                }
            }
        }

        let mut session = BrushSessionCore::new(orig, work, alpha, w, h).expect("session init");
        let patch = session
            .apply_stroke(&[50.0, 40.0, 50.0, 60.0], 10.0, BrushMode::SmartEdge, 0.7)
            .expect("smart edge patch");

        // ROI must be strictly localized (far corner 0,0 untouched)
        assert!(patch.width < w as u32);
        assert_eq!(session.alpha()[0], 255);
        assert_eq!(session.alpha()[99], 0);

        // Commit produces valid straight-alpha PNG, LZ4 mask, and tight bbox
        let committed = session.commit(64).expect("commit must succeed");
        assert!(committed.base_png.starts_with(&[0x89, b'P', b'N', b'G']));
        assert!(committed.thumb_png.starts_with(&[0x89, b'P', b'N', b'G']));
        assert!(committed.bbox.width > 0 && committed.bbox.height > 0);
    }

    #[test]
    fn nan_inputs_extreme_coords_and_long_polylines_never_corrupt_or_erase_on_keep() {
        let w = 64usize;
        let h = 64usize;
        let mut orig = vec![0u8; w * h * 4];
        let mut work = vec![0u8; w * h * 4];
        let alpha = vec![255u8; w * h];
        for i in 0..(w * h) {
            orig[i * 4..i * 4 + 4].copy_from_slice(&[200, 100, 50, 255]);
            work[i * 4..i * 4 + 4].copy_from_slice(&[200, 100, 50, 255]);
        }

        let mut session = BrushSessionCore::new(orig, work, alpha, w, h).expect("session");

        // 1) Keep with hardness = NaN must NEVER erase opaque pixels
        let _ = session.apply_stroke(&[32.0, 32.0], 10.0, BrushMode::Keep, f32::NAN);
        assert_eq!(
            session.alpha()[32 * w + 32],
            255,
            "Keep with hardness=NaN must never erase opaque pixels"
        );

        // 2) radius = NaN / <= 0 / all-NaN points return None safely
        assert!(session
            .apply_stroke(&[32.0, 32.0], f32::NAN, BrushMode::Keep, 0.8)
            .is_none());
        assert!(session
            .apply_stroke(&[32.0, 32.0], -5.0, BrushMode::Keep, 0.8)
            .is_none());
        assert!(session
            .apply_stroke(&[f32::NAN, 10.0, 20.0, f32::INFINITY], 8.0, BrushMode::Keep, 0.8)
            .is_none());

        // 3) Erase row y=8 then restore using extreme coords [-1e30, 8, 1e30, 8]
        session
            .apply_stroke(&[32.0, 8.0], 6.0, BrushMode::Erase, 0.9)
            .expect("erase");
        assert_eq!(session.alpha()[8 * w + 32], 0);
        let patch = session
            .apply_stroke(&[-1e30, 8.0, 1e30, 8.0], 6.0, BrushMode::Keep, 0.9)
            .expect("extreme-coord stroke must not wrap or drop");
        assert!(patch.width == w as u32);
        assert_eq!(session.alpha()[8 * w + 32], 255);

        // 4) Oversized polyline (> MAX_STROKE_POINTS) decimates cleanly and retains bounded undo bytes
        let mut long_pts = Vec::with_capacity(6000);
        for k in 0..3000 {
            long_pts.push((k as f32 / 3000.0) * 60.0);
            long_pts.push(48.0);
        }
        assert!(session
            .apply_stroke(&long_pts, 4.0, BrushMode::Erase, 0.8)
            .is_some());
        assert_eq!(session.alpha()[48 * w + 30], 0);
        assert!(session.undo_bytes() > 0 && session.undo_bytes() <= MAX_UNDO_BYTES);
        assert!(session.undo().is_some());
        assert_eq!(session.alpha()[48 * w + 30], 255);

        // 5) Extreme diagonal [-1e38, -1e38] -> [1e38, 1e38] must ONLY affect pixels near x == y,
        //    never painting distant corner (60, 4) due to f64 cancellation!
        let mut diag_session = BrushSessionCore::new(
            vec![200u8; w * h * 4],
            vec![0u8; w * h * 4],
            vec![0u8; w * h],
            w,
            h,
        )
        .expect("diag session");
        let _ = diag_session.apply_stroke(&[-1e38, -1e38, 1e38, 1e38], 4.0, BrushMode::Keep, 0.8);
        assert_eq!(
            diag_session.alpha()[32 * w + 32],
            255,
            "pixel on diagonal y==x must be painted"
        );
        assert_eq!(
            diag_session.alpha()[4 * w + 60],
            0,
            "far off-diagonal pixel must stay untouched on +-1e38 diagonal stroke"
        );
    }

    #[test]
    fn keep_blends_feathered_rgb_smoothly_and_smart_edge_guards_seedless_translucent_veil() {
        let w = 64usize;
        let h = 64usize;
        // 1) Decontaminated white hair [245,245,245,120] whose original had green-screen spill [30,220,30,255]
        let mut orig = vec![0u8; w * h * 4];
        let mut work = vec![0u8; w * h * 4];
        let alpha = vec![120u8; w * h];
        for i in 0..(w * h) {
            orig[i * 4..i * 4 + 4].copy_from_slice(&[30, 220, 30, 255]);
            work[i * 4..i * 4 + 4].copy_from_slice(&[245, 245, 245, 120]);
        }
        let mut session = BrushSessionCore::new(orig, work, alpha, w, h).expect("session");
        // Soft Keep brush centered at (32, 32), radius 12, hardness 0.2 -> feather rim at x=42 has small w
        let _ = session.apply_stroke(&[32.0, 32.0], 12.0, BrushMode::Keep, 0.2);
        let feather_i = (32 * w + 42) * 4;
        assert!(
            session.work_rgba()[feather_i] >= 180,
            "soft Keep feather edge must blend RGB smoothly instead of stamping raw green spill: {:?}",
            &session.work_rgba()[feather_i..feather_i + 4]
        );

        // 2) SmartEdge on uniform translucent pink veil [235,140,180,128] (no FG>=230 or BG<=13 seeds)
        //    must NOT stamp [128,128,128] neutral fallback gray onto the veil!
        let mut veil_orig = vec![0u8; w * h * 4];
        let mut veil_work = vec![0u8; w * h * 4];
        let veil_alpha = vec![128u8; w * h];
        for i in 0..(w * h) {
            veil_orig[i * 4..i * 4 + 4].copy_from_slice(&[235, 140, 180, 255]);
            veil_work[i * 4..i * 4 + 4].copy_from_slice(&[235, 140, 180, 128]);
        }
        let mut veil_session =
            BrushSessionCore::new(veil_orig, veil_work, veil_alpha, w, h).expect("veil session");
        let _ = veil_session.apply_stroke(&[32.0, 32.0], 10.0, BrushMode::SmartEdge, 0.7);
        let vi = (32 * w + 32) * 4;
        assert!(
            veil_session.work_rgba()[vi] >= 220,
            "SmartEdge on seedless translucent veil must preserve veil RGB, not stamp gray [128]: {:?}",
            &veil_session.work_rgba()[vi..vi + 4]
        );
    }

    #[test]
    #[ignore]
    fn bench_4k_brush_dirty_roi_under_50ms() {
        use std::time::Instant;
        let w = 4000usize;
        let h = 3000usize;
        let mut orig = vec![0u8; w * h * 4];
        let mut work = vec![0u8; w * h * 4];
        let mut alpha = vec![0u8; w * h];

        for y in 0..h {
            let row = y * w;
            for x in 0..w {
                let idx = row + x;
                if x < 2000 {
                    orig[idx * 4..idx * 4 + 4].copy_from_slice(&[235, 235, 240, 255]);
                    work[idx * 4..idx * 4 + 4].copy_from_slice(&[235, 235, 240, 255]);
                    alpha[idx] = 255;
                } else {
                    orig[idx * 4..idx * 4 + 4].copy_from_slice(&[30, 180, 70, 255]);
                }
            }
        }

        let mut session = BrushSessionCore::new(orig, work, alpha, w, h).expect("4K session");

        let t0 = Instant::now();
        let p_keep = session
            .apply_stroke(&[2000.0, 1400.0, 2080.0, 1480.0], 32.0, BrushMode::Keep, 0.7)
            .expect("keep");
        let d_keep = t0.elapsed();

        let t1 = Instant::now();
        let p_erase = session
            .apply_stroke(&[1920.0, 1400.0, 1980.0, 1460.0], 32.0, BrushMode::Erase, 0.7)
            .expect("erase");
        let d_erase = t1.elapsed();

        let t2 = Instant::now();
        let p_edge = session
            .apply_stroke(
                &[2000.0, 1500.0, 2040.0, 1580.0],
                28.0,
                BrushMode::SmartEdge,
                0.7,
            )
            .expect("smart edge");
        let d_edge = t2.elapsed();

        println!(
            "4K (4000x3000) Dirty-ROI brush benchmark:\n  Keep ({}x{}): {:?}\n  Erase ({}x{}): {:?}\n  SmartEdge ({}x{}): {:?}",
            p_keep.width, p_keep.height, d_keep,
            p_erase.width, p_erase.height, d_erase,
            p_edge.width, p_edge.height, d_edge,
        );
        assert!(d_keep.as_millis() < 50, "Keep exceeded 50ms: {d_keep:?}");
        assert!(d_erase.as_millis() < 50, "Erase exceeded 50ms: {d_erase:?}");
        assert!(d_edge.as_millis() < 50, "SmartEdge exceeded 50ms: {d_edge:?}");
    }
}
