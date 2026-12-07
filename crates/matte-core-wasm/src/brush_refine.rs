/// Extra context padding around the dirty brush bounding box (Milestone 4).
pub const DIRTY_ROI_MARGIN_PX: u32 = 24;

/// Supported local refinement brush modes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BrushMode {
    Keep,
    Erase,
    SmartEdge,
}
