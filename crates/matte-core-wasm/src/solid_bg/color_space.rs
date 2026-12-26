//! IEC 61966-2-1 Linear-Light Transfer Functions (`1 KiB` static EOTF LUT), W3C CSS Color 4
//! Oklab Perceptual Color Space (Björn Ottosson 2020, MIT License) + HyAB Distance, and
//! Per-Image Adaptive Gamma Compositing Model Selection (`\hat{\gamma} in {1.0, 2.2}`, M5).
//!
//! Zero `unsafe`, zero external crates, cross-architecture deterministic (avoids `f32::mul_add`).

/// Exact IEC 61966-2-1 sRGB `u8 -> linear [0.0, 1.0]` EOTF lookup table (`1 KiB` static RO data).
#[rustfmt::skip]
#[allow(clippy::excessive_precision)]
pub(super) const SRGB_TO_LINEAR_LUT: [f32; 256] = [
    0.00000000e+00, 3.03526984e-04, 6.07053967e-04, 9.10580951e-04,
    1.21410793e-03, 1.51763492e-03, 1.82116190e-03, 2.12468888e-03,
    2.42821587e-03, 2.73174285e-03, 3.03526984e-03, 3.34653576e-03,
    3.67650732e-03, 4.02471702e-03, 4.39144204e-03, 4.77695348e-03,
    5.18151670e-03, 5.60539162e-03, 6.04883302e-03, 6.51209079e-03,
    6.99541019e-03, 7.49903204e-03, 8.02319299e-03, 8.56812562e-03,
    9.13405870e-03, 9.72121732e-03, 1.03298230e-02, 1.09600940e-02,
    1.16122452e-02, 1.22864884e-02, 1.29830323e-02, 1.37020830e-02,
    1.44438436e-02, 1.52085144e-02, 1.59962934e-02, 1.68073758e-02,
    1.76419545e-02, 1.85002201e-02, 1.93823610e-02, 2.02885631e-02,
    2.12190104e-02, 2.21738848e-02, 2.31533662e-02, 2.41576324e-02,
    2.51868596e-02, 2.62412219e-02, 2.73208916e-02, 2.84260395e-02,
    2.95568344e-02, 3.07134437e-02, 3.18960331e-02, 3.31047666e-02,
    3.43398068e-02, 3.56013149e-02, 3.68894504e-02, 3.82043716e-02,
    3.95462353e-02, 4.09151969e-02, 4.23114106e-02, 4.37350293e-02,
    4.51862044e-02, 4.66650863e-02, 4.81718242e-02, 4.97065660e-02,
    5.12694584e-02, 5.28606470e-02, 5.44802764e-02, 5.61284900e-02,
    5.78054302e-02, 5.95112382e-02, 6.12460542e-02, 6.30100177e-02,
    6.48032667e-02, 6.66259386e-02, 6.84781698e-02, 7.03600957e-02,
    7.22718507e-02, 7.42135684e-02, 7.61853815e-02, 7.81874218e-02,
    8.02198203e-02, 8.22827071e-02, 8.43762115e-02, 8.65004620e-02,
    8.86555863e-02, 9.08417112e-02, 9.30589628e-02, 9.53074666e-02,
    9.75873471e-02, 9.98987282e-02, 1.02241733e-01, 1.04616484e-01,
    1.07023103e-01, 1.09461711e-01, 1.11932428e-01, 1.14435374e-01,
    1.16970668e-01, 1.19538428e-01, 1.22138772e-01, 1.24771818e-01,
    1.27437680e-01, 1.30136477e-01, 1.32868322e-01, 1.35633330e-01,
    1.38431615e-01, 1.41263291e-01, 1.44128471e-01, 1.47027266e-01,
    1.49959790e-01, 1.52926152e-01, 1.55926464e-01, 1.58960835e-01,
    1.62029376e-01, 1.65132195e-01, 1.68269400e-01, 1.71441101e-01,
    1.74647404e-01, 1.77888416e-01, 1.81164244e-01, 1.84474995e-01,
    1.87820772e-01, 1.91201683e-01, 1.94617830e-01, 1.98069320e-01,
    2.01556254e-01, 2.05078736e-01, 2.08636870e-01, 2.12230757e-01,
    2.15860500e-01, 2.19526200e-01, 2.23227957e-01, 2.26965874e-01,
    2.30740049e-01, 2.34550582e-01, 2.38397574e-01, 2.42281122e-01,
    2.46201327e-01, 2.50158285e-01, 2.54152094e-01, 2.58182853e-01,
    2.62250658e-01, 2.66355605e-01, 2.70497791e-01, 2.74677312e-01,
    2.78894263e-01, 2.83148740e-01, 2.87440838e-01, 2.91770650e-01,
    2.96138271e-01, 3.00543794e-01, 3.04987314e-01, 3.09468923e-01,
    3.13988713e-01, 3.18546778e-01, 3.23143209e-01, 3.27778098e-01,
    3.32451536e-01, 3.37163615e-01, 3.41914425e-01, 3.46704056e-01,
    3.51532600e-01, 3.56400144e-01, 3.61306780e-01, 3.66252596e-01,
    3.71237680e-01, 3.76262123e-01, 3.81326011e-01, 3.86429434e-01,
    3.91572478e-01, 3.96755231e-01, 4.01977780e-01, 4.07240212e-01,
    4.12542613e-01, 4.17885071e-01, 4.23267670e-01, 4.28690497e-01,
    4.34153636e-01, 4.39657174e-01, 4.45201195e-01, 4.50785783e-01,
    4.56411023e-01, 4.62077000e-01, 4.67783796e-01, 4.73531496e-01,
    4.79320183e-01, 4.85149940e-01, 4.91020850e-01, 4.96932995e-01,
    5.02886458e-01, 5.08881321e-01, 5.14917665e-01, 5.20995573e-01,
    5.27115126e-01, 5.33276404e-01, 5.39479489e-01, 5.45724461e-01,
    5.52011402e-01, 5.58340390e-01, 5.64711506e-01, 5.71124829e-01,
    5.77580440e-01, 5.84078418e-01, 5.90618841e-01, 5.97201788e-01,
    6.03827339e-01, 6.10495571e-01, 6.17206562e-01, 6.23960392e-01,
    6.30757136e-01, 6.37596874e-01, 6.44479682e-01, 6.51405637e-01,
    6.58374817e-01, 6.65387298e-01, 6.72443157e-01, 6.79542470e-01,
    6.86685312e-01, 6.93871761e-01, 7.01101892e-01, 7.08375780e-01,
    7.15693501e-01, 7.23055129e-01, 7.30460740e-01, 7.37910409e-01,
    7.45404210e-01, 7.52942217e-01, 7.60524505e-01, 7.68151147e-01,
    7.75822218e-01, 7.83537792e-01, 7.91297940e-01, 7.99102738e-01,
    8.06952258e-01, 8.14846572e-01, 8.22785754e-01, 8.30769877e-01,
    8.38799012e-01, 8.46873232e-01, 8.54992608e-01, 8.63157213e-01,
    8.71367119e-01, 8.79622397e-01, 8.87923118e-01, 8.96269353e-01,
    9.04661174e-01, 9.13098652e-01, 9.21581856e-01, 9.30110858e-01,
    9.38685728e-01, 9.47306537e-01, 9.55973353e-01, 9.64686248e-01,
    9.73445290e-01, 9.82250550e-01, 9.91102097e-01, 1.00000000e+00,
];

#[inline(always)]
pub(super) fn srgb_u8_to_linear(v: u8) -> f32 {
    SRGB_TO_LINEAR_LUT[usize::from(v)]
}

/// Converts a continuous `[0.0, 255.0]` sRGB channel to linear `[0.0, 1.0]` using exact IEC 61966-2-1.
#[inline(always)]
pub(super) fn srgb_255_to_linear(v: f32) -> f32 {
    let c = (v * (1.0 / 255.0)).clamp(0.0, 1.0);
    if c <= 0.04045 {
        c / 12.92
    } else {
        ((c + 0.055) / 1.055).powf(2.4)
    }
}

/// Exact IEC 61966-2-1 OETF converting linear `[0.0, 1.0]` to continuous sRGB `[0.0, 255.0]`.
#[inline(always)]
pub(super) fn linear_to_srgb_255(c_lin: f32) -> f32 {
    let c = c_lin.clamp(0.0, 1.0);
    let s = if c <= 0.003_130_8 {
        12.92 * c
    } else {
        1.055 * c.powf(1.0 / 2.4) - 0.055
    };
    (s * 255.0).clamp(0.0, 255.0)
}

/// Converts sRGB `[u8; 3]` to W3C CSS Color 4 Oklab `[L, a, b]` (Björn Ottosson 2020, MIT License).
/// Uses the official W3C CSS Color 4 `M1` matrix anchored at `0.4122214708`.
#[inline(always)]
pub(super) fn srgb_u8_to_oklab(r: u8, g: u8, b: u8) -> [f32; 3] {
    let rl = SRGB_TO_LINEAR_LUT[usize::from(r)];
    let gl = SRGB_TO_LINEAR_LUT[usize::from(g)];
    let bl = SRGB_TO_LINEAR_LUT[usize::from(b)];

    let l = 0.412_221_46 * rl + 0.536_332_55 * gl + 0.051_445_995 * bl;
    let m = 0.211_903_5 * rl + 0.680_699_5 * gl + 0.107_396_96 * bl;
    let s = 0.088_302_46 * rl + 0.281_718_84 * gl + 0.629_978_7 * bl;

    let l_ = l.max(0.0).cbrt();
    let m_ = m.max(0.0).cbrt();
    let s_ = s.max(0.0).cbrt();

    let lab_l = 0.210_454_26 * l_ + 0.793_617_8 * m_ - 0.004_072_047 * s_;
    let lab_a = 1.977_998_5 * l_ - 2.428_592_2 * m_ + 0.450_593_7 * s_;
    let lab_b = 0.025_904_037 * l_ + 0.782_771_77 * m_ - 0.808_675_77 * s_;
    [lab_l, lab_a, lab_b]
}

/// Perceptual Oklab chroma `C = sqrt(a^2 + b^2)` (neutral grays have `C == 0.0`, warm cream
/// `[250, 240, 218]` has `C ~ 0.031`, vivid colors have `C ~ 0.12..0.32`).
#[inline(always)]
pub(super) fn oklab_chroma_u8(r: u8, g: u8, b: u8) -> f32 {
    let [_, a, bv] = srgb_u8_to_oklab(r, g, b);
    (a * a + bv * bv).sqrt()
}

/// Hybrid perceptual Oklab HyAB distance (Abasi et al. 2020): `|L1 - L2| + hypot(a1 - a2, b1 - b2)`.
/// Delivers ~2.43x higher sensitivity on dark-on-dark tones than sRGB Euclidean distance.
#[inline(always)]
#[allow(dead_code)]
pub(super) fn oklab_hyab_dist_u8(p: [u8; 3], q: [u8; 3]) -> f32 {
    let lp = srgb_u8_to_oklab(p[0], p[1], p[2]);
    let lq = srgb_u8_to_oklab(q[0], q[1], q[2]);
    let da = lp[1] - lq[1];
    let db = lp[2] - lq[2];
    (lp[0] - lq[0]).abs() + (da * da + db * db).sqrt()
}

/// Projects `s_u8` onto segment `b_srgb -> f_u8` in **IEC 61966-2-1 Linear Light** (`gamma = 1.0`),
/// returning `(alpha_linear in [0, 1], residual_srgb_sq)` where the residual is mapped back into
/// `[0..255]` sRGB units for apples-to-apples comparison against sRGB 2-color projection!
#[inline(never)]
pub(super) fn project_two_color_linear(
    s_u8: [u8; 3],
    b_srgb: [f32; 3],
    f_u8: [u8; 3],
) -> Option<(f32, f32)> {
    let b_lin = [
        srgb_255_to_linear(b_srgb[0]),
        srgb_255_to_linear(b_srgb[1]),
        srgb_255_to_linear(b_srgb[2]),
    ];
    let f_lin = [
        srgb_u8_to_linear(f_u8[0]),
        srgb_u8_to_linear(f_u8[1]),
        srgb_u8_to_linear(f_u8[2]),
    ];
    let s_lin = [
        srgb_u8_to_linear(s_u8[0]),
        srgb_u8_to_linear(s_u8[1]),
        srgb_u8_to_linear(s_u8[2]),
    ];

    let vr = f_lin[0] - b_lin[0];
    let vg = f_lin[1] - b_lin[1];
    let vb = f_lin[2] - b_lin[2];
    let v_len_sq = vr * vr + vg * vg + vb * vb;
    if v_len_sq < 1e-4 {
        return None;
    }

    let dr = s_lin[0] - b_lin[0];
    let dg = s_lin[1] - b_lin[1];
    let db = s_lin[2] - b_lin[2];
    let t = ((dr * vr + dg * vg + db * vb) / v_len_sq).clamp(0.0, 1.0);

    // Reconstruct in linear light -> convert to [0..255] sRGB to compare residual in identical units
    let hat_r = linear_to_srgb_255(b_lin[0] + t * vr);
    let hat_g = linear_to_srgb_255(b_lin[1] + t * vg);
    let hat_b = linear_to_srgb_255(b_lin[2] + t * vb);

    let er = f32::from(s_u8[0]) - hat_r;
    let eg = f32::from(s_u8[1]) - hat_g;
    let eb = f32::from(s_u8[2]) - hat_b;
    Some((t, er * er + eg * eg + eb * eb))
}

/// Evaluates a slice of `(s_u8, b_srgb, f_core_u8)` high-contrast edge samples and selects
/// **Linear Light (`true`, gamma=1.0)** vs **sRGB (`false`, gamma=2.2)** compositing space.
///
/// Requires `>= 24` qualifying samples and a strict 18% relative + 2.5 RGB absolute residual win
/// for Linear Light so sRGB-composited POD/Photoshop/Gigapixel graphics (like `Anh[00]`) stay on
/// the zero-overhead sRGB fast path while physically linear-composited graphics/SVG/3D renders
/// automatically switch to Linear Light (preventing +/-0.2828 alpha bias & 96.5 RGB hue shifts!).
pub(super) fn should_use_linear_light_from_samples(samples: &[([u8; 3], [f32; 3], [u8; 3])]) -> bool {
    if samples.len() < 24 {
        return false;
    }
    let mut res_srgb = Vec::with_capacity(samples.len());
    let mut res_lin = Vec::with_capacity(samples.len());

    for &(s_u8, b_srgb, f_u8) in samples {
        let vr = f32::from(f_u8[0]) - b_srgb[0];
        let vg = f32::from(f_u8[1]) - b_srgb[1];
        let vb = f32::from(f_u8[2]) - b_srgb[2];
        let v_len_sq = vr * vr + vg * vg + vb * vb;
        if v_len_sq < 90.0 * 90.0 {
            continue;
        }
        let dr = f32::from(s_u8[0]) - b_srgb[0];
        let dg = f32::from(s_u8[1]) - b_srgb[1];
        let db = f32::from(s_u8[2]) - b_srgb[2];
        let t_s = (dr * vr + dg * vg + db * vb) / v_len_sq;
        if !(0.15..=0.85).contains(&t_s) {
            continue;
        }
        let sr = dr - t_s * vr;
        let sg = dg - t_s * vg;
        let sb = db - t_s * vb;
        let err_s = (sr * sr + sg * sg + sb * sb).sqrt();

        let Some((_, err_l_sq)) = project_two_color_linear(s_u8, b_srgb, f_u8) else {
            continue;
        };
        let err_l = err_l_sq.sqrt();
        if err_s.min(err_l) > 32.0 {
            continue;
        }
        res_srgb.push(err_s);
        res_lin.push(err_l);
    }

    if res_srgb.len() < 24 {
        return false;
    }
    let mid = res_srgb.len() / 2;
    let (_, med_s, _) = res_srgb.select_nth_unstable_by(mid, |a, b| a.total_cmp(b));
    let (_, med_l, _) = res_lin.select_nth_unstable_by(mid, |a, b| a.total_cmp(b));

    *med_l < *med_s * 0.82 && (*med_s - *med_l) >= 2.5
}

/// Beer-Lambert / Kubelka-Munk weak-scattering Optical Density Unmixing for translucent
/// watercolor / ink washes on bright white or cream paper `paper_srgb` (M7).
///
/// Solves `C_lin = T * W_lin` with `T_c = clamp(C_lin_c / W_lin_c, 0, 1)`:
/// - `alpha_bl = 1 - min(T_R, T_G, T_B)` (monotonically increasing with pigment thickness `t`)
/// - `F_pure_lin_c = 1 - (1 - T_c) / alpha_bl` (SymPy-proven finite limit `1 - k_c / k_max` as `t -> 0+`)
/// - For thin tails (`alpha_bl < 0.14`), stabilizes `F_pure_lin` smoothly toward the nearest
///   solid core's normalized optical density direction `D_core_c = -ln(T_core_c) / max_j(-ln(T_core_j))`
///   to suppress 8-bit quantization noise.
///
/// Returns `None` on non-paper backdrops (`min_ch < 175`), on opaque highlights brighter than
/// paper (`s_c > paper_c + 6`), or on neutral/gray ink (`t_max - t_min < 0.04`).
#[inline(never)]
pub(super) fn beer_lambert_paper_unmix(
    s_u8: [u8; 3],
    paper_srgb: [f32; 3],
    core_opt: Option<[u8; 3]>,
) -> Option<(f32, [u8; 3])> {
    if paper_srgb[0] < 175.0 || paper_srgb[1] < 175.0 || paper_srgb[2] < 175.0 {
        return None;
    }
    let bg_chroma = paper_srgb[0].max(paper_srgb[1]).max(paper_srgb[2])
        - paper_srgb[0].min(paper_srgb[1]).min(paper_srgb[2]);
    if bg_chroma > 35.0 {
        return None;
    }
    // Strictly subtractive wash: reject pixels brighter than the paper (opaque white highlights!)
    if f32::from(s_u8[0]) > paper_srgb[0] + 6.0
        || f32::from(s_u8[1]) > paper_srgb[1] + 6.0
        || f32::from(s_u8[2]) > paper_srgb[2] + 6.0
    {
        return None;
    }

    let w_lin = [
        srgb_255_to_linear(paper_srgb[0]).max(1e-3),
        srgb_255_to_linear(paper_srgb[1]).max(1e-3),
        srgb_255_to_linear(paper_srgb[2]).max(1e-3),
    ];
    let t_r = (srgb_u8_to_linear(s_u8[0]) / w_lin[0]).clamp(0.0, 1.0);
    let t_g = (srgb_u8_to_linear(s_u8[1]) / w_lin[1]).clamp(0.0, 1.0);
    let t_b = (srgb_u8_to_linear(s_u8[2]) / w_lin[2]).clamp(0.0, 1.0);

    let t_min = t_r.min(t_g).min(t_b);
    let t_max = t_r.max(t_g).max(t_b);
    let a_bl = (1.0 - t_min).clamp(0.0, 1.0);
    // Require genuine chromatic spectral absorption (neutral black/gray ink uses 2-color path)
    if a_bl < 0.03 || (t_max - t_min) < 0.04 {
        return None;
    }

    let inv_a = 1.0 / a_bl.max(1e-5);
    let mut f_lin = [
        (1.0 - (1.0 - t_r) * inv_a).clamp(0.0, 1.0),
        (1.0 - (1.0 - t_g) * inv_a).clamp(0.0, 1.0),
        (1.0 - (1.0 - t_b) * inv_a).clamp(0.0, 1.0),
    ];

    // Thin-wash optical-density core stabilization (`a_bl < 0.14`):
    // blends smoothly toward the limiting pigment `1 - D_core_c / D_core_max` of the nearest solid
    // subtractive core so faint 8-bit watercolor tails stay smooth and noise-free.
    if a_bl < 0.14 {
        if let Some(core) = core_opt {
            let tc_r = (srgb_u8_to_linear(core[0]) / w_lin[0]).clamp(1e-3, 1.0);
            let tc_g = (srgb_u8_to_linear(core[1]) / w_lin[1]).clamp(1e-3, 1.0);
            let tc_b = (srgb_u8_to_linear(core[2]) / w_lin[2]).clamp(1e-3, 1.0);
            let tc_min = tc_r.min(tc_g).min(tc_b);
            let tc_max = tc_r.max(tc_g).max(tc_b);
            if tc_min < 0.85 && (tc_max - tc_min) >= 0.08 {
                let d_r = -tc_r.ln();
                let d_g = -tc_g.ln();
                let d_b = -tc_b.ln();
                let d_max = d_r.max(d_g).max(d_b).max(1e-4);
                let lim_r = (1.0 - d_r / d_max).clamp(0.0, 1.0);
                let lim_g = (1.0 - d_g / d_max).clamp(0.0, 1.0);
                let lim_b = (1.0 - d_b / d_max).clamp(0.0, 1.0);
                let w_stab = ((0.14 - a_bl) / 0.14).clamp(0.0, 1.0);
                let keep = 1.0 - w_stab;
                f_lin[0] = f_lin[0] * keep + lim_r * w_stab;
                f_lin[1] = f_lin[1] * keep + lim_g * w_stab;
                f_lin[2] = f_lin[2] * keep + lim_b * w_stab;
            }
        }
    }

    let rgb = [
        linear_to_srgb_255(f_lin[0]).round() as u8,
        linear_to_srgb_255(f_lin[1]).round() as u8,
        linear_to_srgb_255(f_lin[2]).round() as u8,
    ];
    Some((a_bl, rgb))
}

/// Per-image Beer-Lambert exponential optical-density wash detector (`M7`, `< 0.15 ms`):
/// compares exponential optical-density ray projection `C_hat = OETF(exp(-t * D_core) * W_lin)`
/// against the straight sRGB chord `W + a * (F_core - W)` across chromatic subtractive band samples
/// on bright paper. Triggers ONLY when exponential Beer-Lambert physics decisively beats sRGB
/// (`med_bl < 0.72 * med_srgb` and `med_srgb - med_bl >= 1.5` RGB across `>= 18` wash samples).
#[inline(never)]
pub(super) fn should_use_beer_lambert_from_samples(
    samples: &[([u8; 3], [f32; 3], [u8; 3])],
) -> bool {
    if samples.len() < 18 {
        return false;
    }
    let mut err_bl = Vec::with_capacity(samples.len());
    let mut err_srgb = Vec::with_capacity(samples.len());

    for &(s_u8, b_srgb, f_u8) in samples {
        if b_srgb[0] < 175.0 || b_srgb[1] < 175.0 || b_srgb[2] < 175.0 {
            continue;
        }
        let bg_chroma = b_srgb[0].max(b_srgb[1]).max(b_srgb[2])
            - b_srgb[0].min(b_srgb[1]).min(b_srgb[2]);
        if bg_chroma > 35.0 {
            continue;
        }
        if f32::from(s_u8[0]) > b_srgb[0] + 6.0
            || f32::from(s_u8[1]) > b_srgb[1] + 6.0
            || f32::from(s_u8[2]) > b_srgb[2] + 6.0
        {
            continue;
        }

        let w_lin = [
            srgb_255_to_linear(b_srgb[0]).max(1e-3),
            srgb_255_to_linear(b_srgb[1]).max(1e-3),
            srgb_255_to_linear(b_srgb[2]).max(1e-3),
        ];
        let tc = [
            (srgb_u8_to_linear(f_u8[0]) / w_lin[0]).clamp(1e-3, 1.0),
            (srgb_u8_to_linear(f_u8[1]) / w_lin[1]).clamp(1e-3, 1.0),
            (srgb_u8_to_linear(f_u8[2]) / w_lin[2]).clamp(1e-3, 1.0),
        ];
        let tc_span = tc[0].max(tc[1]).max(tc[2]) - tc[0].min(tc[1]).min(tc[2]);
        if tc_span < 0.18 {
            // Only strongly chromatic pigments show clear Beer-Lambert curvature vs sRGB chord
            continue;
        }

        let dc = [-tc[0].ln(), -tc[1].ln(), -tc[2].ln()];
        let dc_norm_sq = dc[0] * dc[0] + dc[1] * dc[1] + dc[2] * dc[2];
        if dc_norm_sq < 0.08 {
            continue;
        }

        let ts = [
            (srgb_u8_to_linear(s_u8[0]) / w_lin[0]).clamp(1e-3, 1.0),
            (srgb_u8_to_linear(s_u8[1]) / w_lin[1]).clamp(1e-3, 1.0),
            (srgb_u8_to_linear(s_u8[2]) / w_lin[2]).clamp(1e-3, 1.0),
        ];
        let ds = [-ts[0].ln(), -ts[1].ln(), -ts[2].ln()];
        let t_bl = ((ds[0] * dc[0] + ds[1] * dc[1] + ds[2] * dc[2]) / dc_norm_sq).clamp(0.0, 1.0);
        if !(0.15..=0.85).contains(&t_bl) {
            continue;
        }

        let hat_r = linear_to_srgb_255((-t_bl * dc[0]).exp() * w_lin[0]);
        let hat_g = linear_to_srgb_255((-t_bl * dc[1]).exp() * w_lin[1]);
        let hat_b = linear_to_srgb_255((-t_bl * dc[2]).exp() * w_lin[2]);
        let e_bl = ((f32::from(s_u8[0]) - hat_r).powi(2)
            + (f32::from(s_u8[1]) - hat_g).powi(2)
            + (f32::from(s_u8[2]) - hat_b).powi(2))
        .sqrt();

        let vr = f32::from(f_u8[0]) - b_srgb[0];
        let vg = f32::from(f_u8[1]) - b_srgb[1];
        let vb = f32::from(f_u8[2]) - b_srgb[2];
        let vv = vr * vr + vg * vg + vb * vb;
        if vv < 3600.0 {
            continue;
        }
        let dr = f32::from(s_u8[0]) - b_srgb[0];
        let dg = f32::from(s_u8[1]) - b_srgb[1];
        let db = f32::from(s_u8[2]) - b_srgb[2];
        let t_s = ((dr * vr + dg * vg + db * vb) / vv).clamp(0.0, 1.0);
        let e_sr = ((dr - t_s * vr).powi(2) + (dg - t_s * vg).powi(2) + (db - t_s * vb).powi(2))
            .sqrt();

        if e_bl.min(e_sr) > 22.0 {
            continue;
        }
        err_bl.push(e_bl);
        err_srgb.push(e_sr);
    }

    if err_bl.len() < 18 {
        return false;
    }
    let mid = err_bl.len() / 2;
    let (_, med_bl, _) = err_bl.select_nth_unstable_by(mid, |a, b| a.total_cmp(b));
    let (_, med_sr, _) = err_srgb.select_nth_unstable_by(mid, |a, b| a.total_cmp(b));
    *med_bl < *med_sr * 0.72 && (*med_sr - *med_bl) >= 1.5
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn iec_srgb_lut_roundtrips_bit_exact_and_oklab_verifies_dark_and_cream_sensitivity() {
        for v in 0..=255u8 {
            let lin = srgb_u8_to_linear(v);
            let rt = linear_to_srgb_255(lin).round() as u8;
            assert_eq!(rt, v, "IEC 61966-2-1 LUT roundtrip mismatch at {v}");
        }

        // Oklab dark sensitivity vs light sensitivity (~2.43x stronger on dark tones!)
        let d_dark = oklab_hyab_dist_u8([35, 35, 35], [0, 0, 0]);
        let d_light = oklab_hyab_dist_u8([220, 220, 220], [255, 255, 255]);
        assert!(
            d_dark / d_light > 2.2,
            "Oklab HyAB must be >2.2x more sensitive on dark tones: {d_dark} vs {d_light}"
        );

        // Cream [250,240,218] vs neutral gray halo [225,225,225] chroma separation
        let c_cream = oklab_chroma_u8(250, 240, 218);
        let c_gray = oklab_chroma_u8(225, 225, 225);
        assert!(c_cream > 0.025 && c_gray < 1e-4, "cream={c_cream}, gray={c_gray}");
    }

    #[test]
    fn auto_gamma_selects_linear_for_linear_orange_teal_and_srgb_for_srgb_pod() {
        // Wolfram-verified Orange BG [248,159,42] + Teal FG [0,180,180]
        let bg = [248.0f32, 159.0, 42.0];
        let fg = [0u8, 180, 180];
        let bg_lin = [
            srgb_255_to_linear(bg[0]),
            srgb_255_to_linear(bg[1]),
            srgb_255_to_linear(bg[2]),
        ];
        let fg_lin = [
            srgb_u8_to_linear(fg[0]),
            srgb_u8_to_linear(fg[1]),
            srgb_u8_to_linear(fg[2]),
        ];

        let mut linear_samples = Vec::new();
        let mut srgb_samples = Vec::new();
        for k in 0..40 {
            let a = 0.20 + 0.60 * (k as f32 / 39.0);
            let s_lin = [
                linear_to_srgb_255(a * fg_lin[0] + (1.0 - a) * bg_lin[0]).round() as u8,
                linear_to_srgb_255(a * fg_lin[1] + (1.0 - a) * bg_lin[1]).round() as u8,
                linear_to_srgb_255(a * fg_lin[2] + (1.0 - a) * bg_lin[2]).round() as u8,
            ];
            linear_samples.push((s_lin, bg, fg));

            let s_srgb = [
                (a * f32::from(fg[0]) + (1.0 - a) * bg[0]).round() as u8,
                (a * f32::from(fg[1]) + (1.0 - a) * bg[1]).round() as u8,
                (a * f32::from(fg[2]) + (1.0 - a) * bg[2]).round() as u8,
            ];
            srgb_samples.push((s_srgb, bg, fg));
        }

        assert!(
            should_use_linear_light_from_samples(&linear_samples),
            "Linear-light composited Orange+Teal edges must select Linear Light"
        );
        assert!(
            !should_use_linear_light_from_samples(&srgb_samples),
            "sRGB-composited POD edges must stay on sRGB model"
        );

        // Exact Wolfram check at a = 0.50: linear projection recovers alpha == 0.50 within 0.01!
        let s50 = [
            linear_to_srgb_255(0.5 * fg_lin[0] + 0.5 * bg_lin[0]).round() as u8,
            linear_to_srgb_255(0.5 * fg_lin[1] + 0.5 * bg_lin[1]).round() as u8,
            linear_to_srgb_255(0.5 * fg_lin[2] + 0.5 * bg_lin[2]).round() as u8,
        ];
        let (a_lin, res_sq) =
            project_two_color_linear(s50, bg, fg).expect("linear projection must succeed");
        assert!((a_lin - 0.50).abs() < 0.01, "expected a_lin ~ 0.50, got {a_lin}");
        assert!(res_sq < 4.0, "expected near-zero sRGB residual, got {res_sq}");
    }

    #[test]
    fn beer_lambert_recovers_exact_watercolor_alpha_and_pigment_on_cream_paper_with_thin_limit() {
        let paper = [250.0f32, 242.0, 222.0];
        let w_lin = [
            srgb_255_to_linear(paper[0]),
            srgb_255_to_linear(paper[1]),
            srgb_255_to_linear(paper[2]),
        ];
        // Golden ochre pigment absorption coefficients k = [0.15, 0.90, 2.40]
        let k = [0.15f32, 0.90, 2.40];
        let core_u8 = [
            linear_to_srgb_255((-k[0]).exp() * w_lin[0]).round() as u8,
            linear_to_srgb_255((-k[1]).exp() * w_lin[1]).round() as u8,
            linear_to_srgb_255((-k[2]).exp() * w_lin[2]).round() as u8,
        ];

        // 1. Exact recovery at t = 0.50 (a_true = 1 - exp(-1.2) = 0.6988, F_true = [243, 184, 0])
        let s50 = [
            linear_to_srgb_255((-k[0] * 0.5).exp() * w_lin[0]).round() as u8,
            linear_to_srgb_255((-k[1] * 0.5).exp() * w_lin[1]).round() as u8,
            linear_to_srgb_255((-k[2] * 0.5).exp() * w_lin[2]).round() as u8,
        ];
        let (a_bl, f_bl) = beer_lambert_paper_unmix(s50, paper, Some(core_u8))
            .expect("Beer-Lambert must unmix chromatic wash on cream paper");
        assert!((a_bl - 0.699).abs() < 0.015, "expected a_bl ~ 0.699, got {a_bl}");
        assert!(
            (i32::from(f_bl[0]) - 243).abs() <= 4
                && (i32::from(f_bl[1]) - 184).abs() <= 4
                && f_bl[2] <= 3,
            "expected golden pigment near [243,184,0], got {f_bl:?}"
        );

        // 2. Thin wash limit t = 0.05 stays finite and stabilized near [247, 205, 0]
        let s05 = [
            linear_to_srgb_255((-k[0] * 0.05).exp() * w_lin[0]).round() as u8,
            linear_to_srgb_255((-k[1] * 0.05).exp() * w_lin[1]).round() as u8,
            linear_to_srgb_255((-k[2] * 0.05).exp() * w_lin[2]).round() as u8,
        ];
        let (a_thin, f_thin) = beer_lambert_paper_unmix(s05, paper, Some(core_u8))
            .expect("thin watercolor wash must stay finite");
        assert!((a_thin - 0.113).abs() < 0.02, "expected thin a_bl ~ 0.113, got {a_thin}");
        assert!(f_thin[0] >= 235 && f_thin[1] >= 190 && f_thin[2] <= 10, "got {f_thin:?}");

        // 3. Opaque white highlight [255,255,255] brighter than cream paper MUST be rejected!
        assert!(beer_lambert_paper_unmix([255, 255, 255], paper, Some(core_u8)).is_none());

        // 4. Discriminator separates true Beer-Lambert wash from sRGB chord POD
        let mut bl_samples = Vec::new();
        let mut srgb_samples = Vec::new();
        for idx in 0..30 {
            let t = 0.18 + 0.64 * (idx as f32 / 29.0);
            let s_bl = [
                linear_to_srgb_255((-k[0] * t).exp() * w_lin[0]).round() as u8,
                linear_to_srgb_255((-k[1] * t).exp() * w_lin[1]).round() as u8,
                linear_to_srgb_255((-k[2] * t).exp() * w_lin[2]).round() as u8,
            ];
            bl_samples.push((s_bl, paper, core_u8));
            let s_sr = [
                (paper[0] + t * (f32::from(core_u8[0]) - paper[0])).round() as u8,
                (paper[1] + t * (f32::from(core_u8[1]) - paper[1])).round() as u8,
                (paper[2] + t * (f32::from(core_u8[2]) - paper[2])).round() as u8,
            ];
            srgb_samples.push((s_sr, paper, core_u8));
        }
        assert!(should_use_beer_lambert_from_samples(&bl_samples));
        assert!(!should_use_beer_lambert_from_samples(&srgb_samples));
    }
}
