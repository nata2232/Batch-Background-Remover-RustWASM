/// Computes adaptive morphological trimap transition-band radius:
/// `clamp(round(max(W, H) * 0.005), 4, 28)`.
pub fn adaptive_trimap_radius(width: u32, height: u32) -> u32 {
    let long_edge = f64::from(width.max(height));
    let raw = (long_edge * 0.005).round() as u32;
    raw.clamp(4, 28)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clamps_adaptive_radius_to_spec_bounds() {
        assert_eq!(adaptive_trimap_radius(400, 300), 4);
        assert_eq!(adaptive_trimap_radius(4000, 3000), 20);
        assert_eq!(adaptive_trimap_radius(6000, 4000), 28);
    }
}
