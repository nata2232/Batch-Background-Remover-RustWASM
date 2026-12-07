/// Configuration for Trimap-Constrained O(N) Fast Guided Filter (implemented in Milestone 2).
#[derive(Debug, Clone, Copy)]
pub struct GuidedFilterConfig {
    pub radius: u32,
    pub eps: f32,
    pub subsample: u32,
}

impl Default for GuidedFilterConfig {
    fn default() -> Self {
        Self {
            radius: 8,
            eps: 1e-4,
            subsample: 2,
        }
    }
}
