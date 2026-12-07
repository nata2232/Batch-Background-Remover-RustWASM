use crate::crop_export::{
    downscale_straight_rgba_thumbnail, CleanAlphaBBox, CLEAN_BBOX_ALPHA_THRESHOLD,
};
use crate::decontamination::{decontaminate_foreground_in_place, DecontaminationConfig};
use crate::guided_filter::{trimap_guided_filter, GuidedFilterConfig};
use crate::png_encode::encode_straight_rgba_png;
use crate::trimap_band::{compress_mask_lz4, TRIMAP_BG, TRIMAP_FG, TRIMAP_UNKNOWN};

/// Extra context padding around the dirty brush bounding box (Milestone 4).
pub const DIRTY_ROI_MARGIN_PX: u32 = 24;

/// Maximum retained Dirty-ROI undo patches per session (~O(1) memory).
pub const MAX_UNDO_STEPS: usize = 20;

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
    prev_alpha: Vec<u8>,
    prev_rgba: Vec<u8>,
}

/// Persistent in-WASM local refinement session holding the original unmasked RGB,
/// working straight-alpha cutout RGBA, 8-bit alpha matte, and compact Dirty-ROI undo history.
pub struct BrushSessionCore {
    width: usize,
    height: usize,
    orig_rgba: Vec<u8>,
    work_rgba: Vec<u8>,
    alpha: Vec<u8>,
    undo_stack: Vec<UndoEntry>,
}

fn dist_sq_to_segment(px: f32, py: f32, ax: f32, ay: f32, bx: f32, by: f32) -> f32 {
    let vx = bx - ax;
    let vy = by - ay;
    let wx = px - ax;
    let wy = py - ay;
    let len_sq = vx * vx + vy * vy;
    if len_sq <= 1e-6 {
        return wx * wx + wy * wy;
    }
    let t = ((wx * vx + wy * vy) / len_sq).clamp(0.0, 1.0);
    let proj_x = ax + t * vx;
    let proj_y = ay + t * vy;
    let dx = px - proj_x;
    let dy = py - proj_y;
    dx * dx + dy * dy
}

fn smoothstep_falloff(dist: f32, inner: f32, radius: f32) -> f32 {
    if dist <= inner {
        return 1.0;
    }
    if dist >= radius {
        return 0.0;
    }
    let span = (radius - inner).max(1e-4);
    let t = (1.0 - (dist - inner) / span).clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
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
        let n = width * height;
        if n == 0 || orig_rgba.len() != n * 4 || work_rgba.len() != n * 4 || alpha.len() != n {
            return Err("Invalid buffer dimensions for BrushSessionCore".to_string());
        }
        Ok(Self {
            width,
            height,
            orig_rgba,
            work_rgba,
            alpha,
            undo_stack: Vec::with_capacity(MAX_UNDO_STEPS),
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
        if self.undo_stack.len() >= MAX_UNDO_STEPS {
            self.undo_stack.remove(0);
        }
        let mut prev_alpha = vec![0u8; rw * rh];
        let mut prev_rgba = vec![0u8; rw * rh * 4];
        for dy in 0..rh {
            let src_a = (ry + dy) * self.width + rx;
            let dst_a = dy * rw;
            prev_alpha[dst_a..dst_a + rw].copy_from_slice(&self.alpha[src_a..src_a + rw]);

            let src_p = src_a * 4;
            let dst_p = dst_a * 4;
            prev_rgba[dst_p..dst_p + rw * 4]
                .copy_from_slice(&self.work_rgba[src_p..src_p + rw * 4]);
        }
        self.undo_stack.push(UndoEntry {
            x: rx,
            y: ry,
            width: rw,
            height: rh,
            prev_alpha,
            prev_rgba,
        });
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
        let num_pts = points.len() / 2;
        if num_pts == 0 || self.width == 0 || self.height == 0 {
            return None;
        }

        let r = radius.clamp(1.0, 256.0);
        let hard = hardness.clamp(0.1, 0.98);
        let inner = r * hard;

        let mut min_x = f32::INFINITY;
        let mut min_y = f32::INFINITY;
        let mut max_x = f32::NEG_INFINITY;
        let mut max_y = f32::NEG_INFINITY;
        for i in 0..num_pts {
            let px = points[i * 2];
            let py = points[i * 2 + 1];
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

        let margin = r.ceil() as i32 + DIRTY_ROI_MARGIN_PX as i32;
        let rx0 = (min_x.floor() as i32 - margin).clamp(0, (self.width - 1) as i32) as usize;
        let ry0 = (min_y.floor() as i32 - margin).clamp(0, (self.height - 1) as i32) as usize;
        let rx1 = (max_x.ceil() as i32 + margin + 1).clamp(1, self.width as i32) as usize;
        let ry1 = (max_y.ceil() as i32 + margin + 1).clamp(1, self.height as i32) as usize;

        if rx1 <= rx0 || ry1 <= ry0 {
            return None;
        }
        let rw = rx1 - rx0;
        let rh = ry1 - ry0;

        self.push_undo_roi(rx0, ry0, rw, rh);

        // Rasterize polyline capsule falloff weights into compact ROI buffer
        let r_sq = r * r;
        let mut strength = vec![0.0f32; rw * rh];
        for dy in 0..rh {
            let py = (ry0 + dy) as f32 + 0.5;
            let s_row = &mut strength[dy * rw..(dy + 1) * rw];
            for (dx, slot) in s_row.iter_mut().enumerate() {
                let px = (rx0 + dx) as f32 + 0.5;
                let mut best_sq = f32::INFINITY;
                if num_pts == 1 {
                    let dx0 = px - points[0];
                    let dy0 = py - points[1];
                    best_sq = dx0 * dx0 + dy0 * dy0;
                } else {
                    for seg in 0..(num_pts - 1) {
                        let dsq = dist_sq_to_segment(
                            px,
                            py,
                            points[seg * 2],
                            points[seg * 2 + 1],
                            points[(seg + 1) * 2],
                            points[(seg + 1) * 2 + 1],
                        );
                        if dsq < best_sq {
                            best_sq = dsq;
                            if best_sq <= inner * inner {
                                break;
                            }
                        }
                    }
                }
                if best_sq < r_sq {
                    *slot = smoothstep_falloff(best_sq.sqrt(), inner, r);
                }
            }
        }

        match mode {
            BrushMode::Keep => {
                let orig_px: &[[u8; 4]] = bytemuck::cast_slice(&self.orig_rgba);
                let work_px: &mut [[u8; 4]] = bytemuck::cast_slice_mut(&mut self.work_rgba);
                for dy in 0..rh {
                    let g_row = (ry0 + dy) * self.width + rx0;
                    let s_row = &strength[dy * rw..(dy + 1) * rw];
                    for (dx, &w) in s_row.iter().enumerate() {
                        if w <= 0.0 {
                            continue;
                        }
                        let gi = g_row + dx;
                        let old_a = f32::from(self.alpha[gi]);
                        let new_a = (old_a + (255.0 - old_a) * w + 0.5).clamp(0.0, 255.0) as u8;
                        self.alpha[gi] = new_a;
                        // Restore exact original RGB pixels when keeping foreground
                        let [or, og, ob, _] = orig_px[gi];
                        work_px[gi] = [or, og, ob, new_a];
                    }
                }
            }
            BrushMode::Erase => {
                let work_px: &mut [[u8; 4]] = bytemuck::cast_slice_mut(&mut self.work_rgba);
                for dy in 0..rh {
                    let g_row = (ry0 + dy) * self.width + rx0;
                    let s_row = &strength[dy * rw..(dy + 1) * rw];
                    for (dx, &w) in s_row.iter().enumerate() {
                        if w <= 0.0 {
                            continue;
                        }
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
                // Extract compact ROI buffers from original image & current matte
                let mut roi_orig = vec![0u8; rw * rh * 4];
                let mut roi_alpha = vec![0u8; rw * rh];
                let mut roi_trimap = vec![TRIMAP_UNKNOWN; rw * rh];

                for dy in 0..rh {
                    let g_idx = (ry0 + dy) * self.width + rx0;
                    let r_idx = dy * rw;
                    roi_orig[r_idx * 4..(r_idx + rw) * 4]
                        .copy_from_slice(&self.orig_rgba[g_idx * 4..(g_idx + rw) * 4]);
                    roi_alpha[r_idx..r_idx + rw].copy_from_slice(&self.alpha[g_idx..g_idx + rw]);

                    for dx in 0..rw {
                        let li = r_idx + dx;
                        if strength[li] > 0.05 {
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

                let gf_radius = (r * 0.35).round().clamp(4.0, 14.0) as u32;
                let gf_subsample = if rw * rh > 350_000 { 2 } else { 1 };
                let guided_alpha = trimap_guided_filter(
                    &roi_orig,
                    &roi_alpha,
                    &roi_trimap,
                    rw,
                    rh,
                    GuidedFilterConfig {
                        radius: gf_radius,
                        eps: 2e-4,
                        subsample: gf_subsample,
                    },
                );

                // Smoothly blend refined alpha strictly within brushed region
                let mut blended_alpha = roi_alpha;
                for i in 0..(rw * rh) {
                    let w = strength[i];
                    if w > 0.0 {
                        let old_a = f32::from(blended_alpha[i]);
                        let new_a = f32::from(guided_alpha[i]);
                        blended_alpha[i] =
                            (old_a * (1.0 - w) + new_a * w + 0.5).clamp(0.0, 255.0) as u8;
                    }
                }

                // Local foreground color decontamination on the Dirty ROI
                let mut roi_decontam = roi_orig;
                decontaminate_foreground_in_place(
                    &mut roi_decontam,
                    &blended_alpha,
                    rw,
                    rh,
                    DecontaminationConfig::default(),
                );

                let roi_px: &[[u8; 4]] = bytemuck::cast_slice(&roi_decontam);
                let work_px: &mut [[u8; 4]] = bytemuck::cast_slice_mut(&mut self.work_rgba);
                for dy in 0..rh {
                    let g_row = (ry0 + dy) * self.width + rx0;
                    let r_row = dy * rw;
                    for dx in 0..rw {
                        let li = r_row + dx;
                        if strength[li] <= 0.0 {
                            continue;
                        }
                        let gi = g_row + dx;
                        self.alpha[gi] = blended_alpha[li];
                        work_px[gi] = roi_px[li];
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

    /// Reverts the most recent brush stroke in O(ROI) time (< 1ms).
    pub fn undo(&mut self) -> Option<BrushRoiPatch> {
        let entry = self.undo_stack.pop()?;
        for dy in 0..entry.height {
            let dst_a = (entry.y + dy) * self.width + entry.x;
            let src_a = dy * entry.width;
            self.alpha[dst_a..dst_a + entry.width]
                .copy_from_slice(&entry.prev_alpha[src_a..src_a + entry.width]);

            let dst_p = dst_a * 4;
            let src_p = src_a * 4;
            self.work_rgba[dst_p..dst_p + entry.width * 4]
                .copy_from_slice(&entry.prev_rgba[src_p..src_p + entry.width * 4]);
        }

        Some(BrushRoiPatch {
            x: entry.x as u32,
            y: entry.y as u32,
            width: entry.width as u32,
            height: entry.height as u32,
            rgba: entry.prev_rgba,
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
