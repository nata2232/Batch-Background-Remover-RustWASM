/// Minimum alpha denominator clamp to prevent neon firefly noise at fine hair tips.
pub const ALPHA_DENOM_MIN: f32 = 0.12;

/// Configuration for Clamped Multi-Level Blur-Fusion Foreground Estimation (Milestone 2).
#[derive(Debug, Clone, Copy)]
pub struct DecontaminationConfig {
    pub pyramid_levels: usize,
    pub alpha_denom_min: f32,
}

impl Default for DecontaminationConfig {
    fn default() -> Self {
        Self {
            pyramid_levels: 4,
            alpha_denom_min: ALPHA_DENOM_MIN,
        }
    }
}
