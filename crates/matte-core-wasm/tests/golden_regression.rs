//! In-Repo Golden Regression & Auto-Classification Confusion Matrix Suite
//!
//! Runs automatically inside `cargo test` and GitHub Actions CI so every change to
//! `matte-core-wasm` is verified against all 8 real-world POD/Photo archetypes,
//! alpha/halo fidelity metrics, and adversarial edge-case inputs.

use matte_core_wasm::crop_export::{
    apply_export_preset, AspectRatioMode, CleanAlphaBBox, ExportPresetOptions, PrintAlphaMode,
};
use matte_core_wasm::pipeline::{open_brush_session_core, run_pipeline_in_place};
use matte_core_wasm::png_encode::{decode_straight_rgba_png, encode_straight_rgba_png};
use matte_core_wasm::run_optical_matte_pipeline_with_mode;
use matte_core_wasm::solid_bg::{AutoModeReason, MattingMode, SolidBgConfig};

fn default_auto_cfg() -> SolidBgConfig {
    SolidBgConfig {
        tolerance: 1.35,
        remove_all_interior_holes: false,
    }
}

fn fill_solid(w: usize, h: usize, rgb: [u8; 3]) -> Vec<u8> {
    let mut out = vec![0u8; w * h * 4];
    for px in out.as_chunks_mut::<4>().0 {
        px[0] = rgb[0];
        px[1] = rgb[1];
        px[2] = rgb[2];
        px[3] = 255;
    }
    out
}

fn set_px(rgba: &mut [u8], w: usize, x: usize, y: usize, rgb: [u8; 3]) {
    let i = (y * w + x) * 4;
    rgba[i] = rgb[0];
    rgba[i + 1] = rgb[1];
    rgba[i + 2] = rgb[2];
    rgba[i + 3] = 255;
}

fn run_auto_and_decode(
    rgba: &[u8],
    mask: &[f32],
    w: usize,
    h: usize,
    cfg: SolidBgConfig,
) -> (Vec<u8>, u8, u8) {
    let mut out = run_optical_matte_pipeline_with_mode(
        rgba,
        w as u32,
        h as u32,
        mask,
        w as u32,
        h as u32,
        128,
        MattingMode::Auto,
        cfg,
    )
    .expect("golden pipeline must succeed");
    let resolved = out.resolved_matting_mode();
    let reason = out.auto_reason_code();
    let png = out.take_base_png();
    let (decoded, dw, dh) = decode_straight_rgba_png(&png).expect("output PNG must decode");
    assert_eq!((dw as usize, dh as usize), (w, h));
    (decoded, resolved, reason)
}

#[test]
fn golden_auto_confusion_matrix_100_percent_across_8_archetypes() {
    let w = 128usize;
    let h = 128usize;

    // 1) POD dark-outlined yellow badge + white O counter + JPEG gray anti-aliasing crust on #FFFFFF
    let mut g1 = fill_solid(w, h, [255, 255, 255]);
    let mut m1 = vec![0.0f32; w * h];
    for y in 24..104 {
        for x in 24..104 {
            let hole = (52..76).contains(&x) && (52..76).contains(&y);
            let outline = !(30..98).contains(&x)
                || !(30..98).contains(&y)
                || ((46..82).contains(&x) && (46..82).contains(&y) && !hole);
            if hole {
                // pure white background inside letter O
            } else if outline {
                set_px(&mut g1, w, x, y, [0, 0, 0]);
                m1[y * w + x] = 1.0;
            } else {
                set_px(&mut g1, w, x, y, [255, 215, 0]);
                m1[y * w + x] = 1.0;
            }
        }
    }
    // Add 1px gray anti-aliasing halo around outer stroke (RGB 185)
    for x in 23..105 {
        set_px(&mut g1, w, x, 23, [185, 185, 185]);
        set_px(&mut g1, w, x, 104, [185, 185, 185]);
    }
    let (d1, r1, _) = run_auto_and_decode(&g1, &m1, w, h, default_auto_cfg());
    assert_eq!(r1, 1, "Archetype 1 (POD white BG) must route to SolidGraphic");
    assert_eq!(d1[(64 * w + 64) * 4 + 3], 0, "Archetype 1 O-hole must be cut");
    assert_eq!(d1[(38 * w + 38) * 4 + 3], 255, "Archetype 1 yellow fill must stay opaque");
    // Halo pixel on outer stroke must inherit pure black (zero white/gray crust!)
    let halo_i = (23 * w + 64) * 4;
    if d1[halo_i + 3] > 0 {
        assert!(
            d1[halo_i] <= 12 && d1[halo_i + 1] <= 12 && d1[halo_i + 2] <= 12,
            "Archetype 1 anti-aliased fringe must defringe to black, got {:?}",
            &d1[halo_i..halo_i + 4]
        );
    }

    // 2) Off-white linen canvas (#F6F4EE ± subtle weave) with warm-cream [236, 223, 204] wing + pastel fill
    let mut g2 = vec![0u8; w * h * 4];
    let mut m2 = vec![0.0f32; w * h];
    for y in 0..h {
        for x in 0..w {
            let weave = (((x * 3 + y * 5) % 5) as i32) - 2;
            set_px(
                &mut g2,
                w,
                x,
                y,
                [
                    (246 + weave) as u8,
                    (244 + weave) as u8,
                    (238 + weave) as u8,
                ],
            );
        }
    }
    for y in 24..104 {
        for x in 24..104 {
            let border = !(29..99).contains(&x) || !(29..99).contains(&y);
            if border {
                set_px(&mut g2, w, x, y, [12, 12, 12]);
            } else {
                set_px(&mut g2, w, x, y, [236, 223, 204]); // warm cream duck wing
            }
            // Simulate AI missing part of the wing (alpha=0) — Chroma Guard must still keep it!
            m2[y * w + x] = if x < 64 { 1.0 } else { 0.0 };
        }
    }
    let (d2, r2, _) = run_auto_and_decode(
        &g2,
        &m2,
        w,
        h,
        SolidBgConfig {
            tolerance: 1.65,
            remove_all_interior_holes: true,
        },
    );
    assert_eq!(r2, 1, "Archetype 2 (linen canvas POD) must route to SolidGraphic");
    assert_eq!(
        d2[(64 * w + 80) * 4 + 3],
        255,
        "Archetype 2 warm-cream wing must stay 100% opaque even with AI=0 and inner-holes=ON"
    );

    // 3) Dark navy POD (#263242) with bright cyan ring + JPEG DCT Gibbs dark speck [19,23,22]
    let mut g3 = fill_solid(w, h, [38, 50, 66]);
    let mut m3 = vec![0.0f32; w * h];
    for y in 20..108 {
        for x in 20..108 {
            let dx = x as f32 - 64.0;
            let dy = y as f32 - 64.0;
            let dist = (dx * dx + dy * dy).sqrt();
            if (34.0..=42.0).contains(&dist) {
                set_px(&mut g3, w, x, y, [0, 195, 240]);
                m3[y * w + x] = 1.0;
            } else if dist <= 20.0 {
                set_px(&mut g3, w, x, y, [255, 205, 40]);
                m3[y * w + x] = 1.0;
            }
        }
    }
    // Inject classic JPEG Gibbs dark undershoot pixel right outside yellow/cyan edge
    set_px(&mut g3, w, 64, 21, [19, 23, 22]);
    let (d3, r3, _) = run_auto_and_decode(&g3, &m3, w, h, default_auto_cfg());
    assert_eq!(r3, 1, "Archetype 3 (dark navy POD) must route to SolidGraphic");
    assert_eq!(d3[(21 * w + 64) * 4 + 3], 0, "Archetype 3 dark Gibbs speck must be removed");
    assert_eq!(d3[(26 * w + 64) * 4 + 3], 255, "Archetype 3 cyan ring must remain intact");

    // 4) Pure black POD (#000000) with 2px white sparkle + sealed black eye inside white duck head
    let mut g4 = fill_solid(w, h, [0, 0, 0]);
    let mut m4 = vec![0.0f32; w * h];
    for y in 26..102 {
        for x in 26..102 {
            let eye = (58..70).contains(&x) && (58..70).contains(&y);
            set_px(&mut g4, w, x, y, if eye { [0, 0, 0] } else { [252, 252, 252] });
            m4[y * w + x] = 1.0;
        }
    }
    // 2px sparkle outside AI mask (coarse = 0)
    for y in 12..14 {
        for x in 12..14 {
            set_px(&mut g4, w, x, y, [255, 255, 255]);
        }
    }
    let (d4, r4, _) = run_auto_and_decode(&g4, &m4, w, h, default_auto_cfg());
    assert_eq!(r4, 1, "Archetype 4 (pure black POD) must route to SolidGraphic");
    assert_eq!(d4[(64 * w + 64) * 4 + 3], 255, "Archetype 4 sealed black eye must stay opaque");
    assert_eq!(d4[(12 * w + 12) * 4 + 3], 255, "Archetype 4 thin sparkle must be rescued");

    // 5) POD with 1px dirty screenshot crop frame on all 4 edges + completely broken AI mask (all 0)
    let mut g5 = g1.clone();
    for x in 0..w {
        set_px(&mut g5, w, x, 0, [35, 35, 35]);
        set_px(&mut g5, w, x, h - 1, [190, 190, 190]);
    }
    for y in 0..h {
        set_px(&mut g5, w, 0, y, [30, 30, 30]);
        set_px(&mut g5, w, w - 1, y, [185, 185, 185]);
    }
    let broken_mask = vec![0.0f32; w * h];
    let (d5, r5, _) = run_auto_and_decode(&g5, &broken_mask, w, h, default_auto_cfg());
    assert_eq!(r5, 1, "Archetype 5 (1px dirty crop frame + broken AI) must route to SolidGraphic");
    assert_eq!(d5[(38 * w + 38) * 4 + 3], 255, "Archetype 5 yellow subject must be rescued");
    assert_eq!(d5[(10 * w + 10) * 4 + 3], 0, "Archetype 5 white BG inside crop frame must be cut");

    // 6) White shoe toe (mean_ai=24) + shaded cool-gray sock highlight (AI=1) vs true letter hole (AI=2)
    let mut g6 = fill_solid(w, h, [255, 255, 255]);
    let mut m6 = vec![0.0f32; w * h];
    // Left: letter O counter (AI=2 -> must cut)
    for y in 20..56 {
        for x in 14..50 {
            let hole = (24..40).contains(&x) && (30..46).contains(&y);
            if hole {
                m6[y * w + x] = 2.0 / 255.0;
            } else {
                set_px(&mut g6, w, x, y, [0, 0, 0]);
                m6[y * w + x] = 1.0;
            }
        }
    }
    // Right: white shoe toe (AI=24/255 -> must protect)
    for y in 20..56 {
        for x in 68..106 {
            let toe = (76..98).contains(&x) && (28..48).contains(&y);
            if toe {
                m6[y * w + x] = 24.0 / 255.0;
            } else {
                set_px(&mut g6, w, x, y, [0, 0, 0]);
                m6[y * w + x] = 1.0;
            }
        }
    }
    // Bottom: cool-gray shaded sock with small pure-white highlight (AI=1/255 -> must protect!)
    for y in 72..108 {
        for x in 42..86 {
            let ring = !(46..82).contains(&x) || !(76..104).contains(&y);
            let hl = (58..68).contains(&x) && (86..94).contains(&y);
            if ring {
                set_px(&mut g6, w, x, y, [0, 0, 0]);
                m6[y * w + x] = 1.0;
            } else if hl {
                m6[y * w + x] = 1.0 / 255.0;
            } else {
                set_px(&mut g6, w, x, y, [195, 200, 208]);
                m6[y * w + x] = 1.0;
            }
        }
    }
    let (d6, r6, _) = run_auto_and_decode(&g6, &m6, w, h, default_auto_cfg());
    assert_eq!(r6, 1, "Archetype 6 must route to SolidGraphic");
    assert_eq!(d6[(38 * w + 32) * 4 + 3], 0, "Archetype 6 true letter hole must be cut");
    assert_eq!(d6[(38 * w + 86) * 4 + 3], 255, "Archetype 6 white shoe toe must be protected");
    assert_eq!(d6[(90 * w + 62) * 4 + 3], 255, "Archetype 6 shaded white sock highlight must be protected");

    // 7) Studio e-commerce product on #FFFFFF with smooth gray drop shadow -> MUST pick PhotoAi & cut shadow
    let mut g7 = fill_solid(w, h, [255, 255, 255]);
    let mut m7 = vec![0.0f32; w * h];
    for y in 0..h {
        for x in 0..w {
            let dx = (x as f32 - 64.0) / 26.0;
            let dy = (y as f32 - 58.0) / 28.0;
            if dx * dx + dy * dy <= 1.0 {
                let r = (140.0 + 45.0 * (x as f32 / 8.0).cos() + ((x * 7 + y * 13) % 15) as f32) as u8;
                let g = (105.0 + 35.0 * (y as f32 / 7.0).sin() + ((x * 11 + y * 5) % 15) as f32) as u8;
                let b = (95.0 + 30.0 * ((x + y) as f32 / 9.0).cos()) as u8;
                set_px(&mut g7, w, x, y, [r, g, b]);
                m7[y * w + x] = 1.0;
            } else {
                let sdx = (x as f32 - 64.0) / 36.0;
                let sdy = (y as f32 - 96.0) / 10.0;
                let sd = (sdx * sdx + sdy * sdy).sqrt();
                if sd < 1.0 {
                    let shade = (255.0 - (1.0 - sd).powf(1.5) * 60.0) as u8;
                    set_px(&mut g7, w, x, y, [shade, shade, shade]);
                }
            }
        }
    }
    let (d7, r7, reason7) = run_auto_and_decode(&g7, &m7, w, h, default_auto_cfg());
    assert_eq!(r7, 0, "Archetype 7 (studio drop shadow) must route to PhotoAi");
    assert_eq!(reason7, AutoModeReason::AutoPhotoStudioShadow.to_code());
    assert!(
        d7[(96 * w + 64) * 4 + 3] <= 15,
        "Archetype 7 studio drop shadow must be removed by PhotoAi"
    );
    // Verify Archetype 7 studio subject interior RGB stays faithful (no dark crush!)
    let subj_i = (58 * w + 64) * 4;
    assert_eq!(d7[subj_i + 3], 255);
    assert!(
        (i32::from(d7[subj_i]) - i32::from(g7[subj_i])).abs() <= 5
            && (i32::from(d7[subj_i + 1]) - i32::from(g7[subj_i + 1])).abs() <= 5
            && (i32::from(d7[subj_i + 2]) - i32::from(g7[subj_i + 2])).abs() <= 5,
        "Archetype 7 studio subject RGB must stay faithful"
    );

    // 8) Outdoor photo (blue sky gradient top + green grass bottom) -> MUST pick PhotoAi
    let mut g8 = vec![0u8; w * h * 4];
    let mut m8 = vec![0.0f32; w * h];
    for y in 0..h {
        for x in 0..w {
            if y < 90 {
                set_px(&mut g8, w, x, y, [110 + (y / 3) as u8, 175, 235 - (y / 5) as u8]);
            } else {
                set_px(&mut g8, w, x, y, [75, 135 + ((x * 7 + y * 3) % 20) as u8, 60]);
            }
            let dx = (x as f32 - 64.0) / 22.0;
            let dy = (y as f32 - 70.0) / 36.0;
            if dx * dx + dy * dy <= 1.0 {
                set_px(&mut g8, w, x, y, [180, 95, 70]);
                m8[y * w + x] = 1.0;
            }
        }
    }
    let (_d8, r8, reason8) = run_auto_and_decode(&g8, &m8, w, h, default_auto_cfg());
    assert_eq!(r8, 0, "Archetype 8 (outdoor sky/grass photo) must route to PhotoAi");
    assert_eq!(reason8, AutoModeReason::AutoPhotoNonUniformBorder.to_code());
}

#[test]
fn adversarial_edge_cases_never_panic_on_tiny_odd_nan_or_corrupt_png() {
    // Tiny, odd, and NaN/Inf mask inputs across all 3 modes
    for &(w, h) in &[(1usize, 1usize), (3, 5), (7, 7), (31, 33), (65, 63)] {
        let rgba = fill_solid(w, h, [240, 240, 240]);
        let mut mask = vec![0.5f32; w * h];
        if !mask.is_empty() {
            mask[0] = f32::NAN;
        }
        if mask.len() > 1 {
            mask[1] = f32::INFINITY;
        }
        for mode in [MattingMode::PhotoAi, MattingMode::SolidGraphic, MattingMode::Auto] {
            let out = run_optical_matte_pipeline_with_mode(
                &rgba,
                w as u32,
                h as u32,
                &mask,
                w as u32,
                h as u32,
                64,
                mode,
                default_auto_cfg(),
            )
            .expect("edge-case dimensions and NaN mask must succeed without panicking");
            assert!(out.thumb_w() >= 1 && out.thumb_h() >= 1);
        }
    }

    // Corrupt / truncated PNG must return Err cleanly (never panic or OOM)
    assert!(decode_straight_rgba_png(&[]).is_err());
    assert!(decode_straight_rgba_png(b"not a png file").is_err());
    // Oversized fake IHDR (20000 x 20000 = 400 MP > 64 MP cap) must fail before allocating
    let fake_ihdr: [u8; 33] = [
        0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, // signature
        0x00, 0x00, 0x00, 0x0D, b'I', b'H', b'D', b'R', // length=13, IHDR
        0x00, 0x00, 0x4E, 0x20, // width = 20000
        0x00, 0x00, 0x4E, 0x20, // height = 20000
        0x08, 0x06, 0x00, 0x00, 0x00, // 8-bit RGBA
        0x00, 0x00, 0x00, 0x00, // dummy CRC
    ];
    assert!(decode_straight_rgba_png(&fake_ihdr).is_err());

    // Oversized input pixel ceiling in run_pipeline_in_place (> 64 MP) must reject cleanly before work
    assert!(run_pipeline_in_place(
        Vec::new(),
        10_000,
        10_000,
        &[1.0],
        1,
        1,
        64,
        MattingMode::PhotoAi,
        default_auto_cfg()
    )
    .is_err());
}

#[test]
fn studio_photo_ai_single_pass_hair_rgb_fidelity_and_lz4_bomb_fallback() {
    let w = 128usize;
    let h = 128usize;

    // 1) Brown hair F=[120,80,50] at alpha=0.30 over pure white studio backdrop [255,255,255]
    let mut white_img = fill_solid(w, h, [255, 255, 255]);
    let mut white_mask = vec![0.0f32; w * h];
    let fg = [120u8, 80, 50];
    let a = 0.30f32;
    let i_edge = [
        (f32::from(fg[0]) * a + 255.0 * (1.0 - a)).round() as u8,
        (f32::from(fg[1]) * a + 255.0 * (1.0 - a)).round() as u8,
        (f32::from(fg[2]) * a + 255.0 * (1.0 - a)).round() as u8,
    ];
    for y in 20..108 {
        for x in 20..70 {
            set_px(&mut white_img, w, x, y, fg);
            white_mask[y * w + x] = 1.0;
        }
        if (24..104).contains(&y) {
            for x in 70..78 {
                set_px(&mut white_img, w, x, y, i_edge);
                white_mask[y * w + x] = a;
            }
        }
    }

    let mut out_w = run_optical_matte_pipeline_with_mode(
        &white_img,
        w as u32,
        h as u32,
        &white_mask,
        w as u32,
        h as u32,
        64,
        MattingMode::PhotoAi,
        SolidBgConfig::default(),
    )
    .expect("white studio PhotoAi pipeline must succeed");
    assert!(out_w.solid_bg_detected());
    let base_png = out_w.take_base_png();
    let (dec_w, _, _) = decode_straight_rgba_png(&base_png).expect("decode white studio PNG");
    let pi = (64 * w + 74) * 4;
    assert!(
        (100..=140).contains(&dec_w[pi])
            && (60..=100).contains(&dec_w[pi + 1])
            && (35..=70).contains(&dec_w[pi + 2])
            && (40..=120).contains(&dec_w[pi + 3]),
        "White studio brown hair must avoid double-unmix crush ([68,45,28]), got {:?}",
        &dec_w[pi..pi + 4]
    );

    // 2) Blonde hair F=[220,190,130] at alpha=0.30 over pure black studio backdrop [0,0,0]
    let mut black_img = fill_solid(w, h, [0, 0, 0]);
    let mut black_mask = vec![0.0f32; w * h];
    let fg_b = [220u8, 190, 130];
    let i_black = [
        (f32::from(fg_b[0]) * a).round() as u8,
        (f32::from(fg_b[1]) * a).round() as u8,
        (f32::from(fg_b[2]) * a).round() as u8,
    ];
    for y in 20..108 {
        for x in 20..70 {
            set_px(&mut black_img, w, x, y, fg_b);
            black_mask[y * w + x] = 1.0;
        }
        if (24..104).contains(&y) {
            for x in 70..78 {
                set_px(&mut black_img, w, x, y, i_black);
                black_mask[y * w + x] = a;
            }
        }
    }
    let mut out_b = run_optical_matte_pipeline_with_mode(
        &black_img,
        w as u32,
        h as u32,
        &black_mask,
        w as u32,
        h as u32,
        64,
        MattingMode::PhotoAi,
        SolidBgConfig::default(),
    )
    .expect("black studio PhotoAi pipeline must succeed");
    assert!(out_b.solid_bg_detected());
    let (dec_b, _, _) =
        decode_straight_rgba_png(&out_b.take_base_png()).expect("decode black studio PNG");
    assert!(
        (195..=240).contains(&dec_b[pi])
            && (165..=215).contains(&dec_b[pi + 1])
            && (105..=155).contains(&dec_b[pi + 2]),
        "Black studio blonde hair must stay near [220,190,130], got {:?}",
        &dec_b[pi..pi + 4]
    );

    // 3) open_brush_session_core rejects 4-byte 3.5 GiB LZ4 bomb without allocating and falls back to .base.png
    let bomb = [0x00u8, 0x00, 0x00, 0xE0];
    let session = open_brush_session_core(white_img, &base_png, &bomb)
        .expect("4-byte LZ4 bomb must cleanly fall back to .base.png alpha");
    assert_eq!(session.alpha()[64 * w + 45], 255);
    assert_eq!(session.alpha()[4 * w + 4], 0);

    // 4) Portrait 4:5 JPG preset end-to-end check
    let small_png = encode_straight_rgba_png(&dec_w, w as u32, h as u32).expect("re-encode");
    let (small_rgba, sw, sh) = decode_straight_rgba_png(&small_png).expect("decode");
    let jpg = apply_export_preset(
        &small_rgba,
        sw as usize,
        sh as usize,
        CleanAlphaBBox {
            x: 20,
            y: 20,
            width: 58,
            height: 88,
        },
        ExportPresetOptions {
            auto_trim: true,
            padding_percent: 10,
            aspect_mode: AspectRatioMode::Portrait4x5,
            bg_solid: true,
            bg_rgb: [255, 255, 255],
            output_jpg: true,
            jpg_quality: 90,
            print_alpha_mode: PrintAlphaMode::Standard,
            halftone_dot_px: 3,
        },
    )
    .expect("Portrait4x5 JPG export must succeed");
    assert!(jpg.starts_with(&[0xFF, 0xD8, 0xFF]));
    assert!(jpg.ends_with(&[0xFF, 0xD9]));
}

#[test]
fn transparent_input_png_never_resurrects_hidden_rgb_or_erases_black_logo() {
    let w = 64usize;
    let h = 64usize;
    // Black logo [0,0,0,255] over transparent canvas with hidden neon-magenta RGB [255,0,255,0]
    let mut rgba = vec![0u8; w * h * 4];
    let mut mask = vec![0.0f32; w * h];
    for y in 0..h {
        for x in 0..w {
            let i = (y * w + x) * 4;
            if (20..44).contains(&x) && (20..44).contains(&y) {
                rgba[i..i + 4].copy_from_slice(&[0, 0, 0, 255]);
                mask[y * w + x] = 1.0;
            } else {
                // Hidden garbage RGB under alpha == 0, with AI falsely predicting 1.0 near border
                rgba[i..i + 4].copy_from_slice(&[255, 0, 255, 0]);
                if (16..48).contains(&x) && (16..48).contains(&y) {
                    mask[y * w + x] = 1.0;
                }
            }
        }
    }

    for mode in [MattingMode::SolidGraphic, MattingMode::PhotoAi, MattingMode::Auto] {
        let mut out = run_optical_matte_pipeline_with_mode(
            &rgba,
            w as u32,
            h as u32,
            &mask,
            w as u32,
            h as u32,
            64,
            mode,
            default_auto_cfg(),
        )
        .expect("transparent PNG pipeline must succeed");
        let (dec, _, _) =
            decode_straight_rgba_png(&out.take_base_png()).expect("output PNG must decode");
        // Hidden RGB under alpha==0 (even where AI predicted 1.0 at (18,32)) MUST stay alpha==0
        let hidden_i = (32 * w + 18) * 4;
        assert_eq!(
            &dec[hidden_i..hidden_i + 4],
            &[0, 0, 0, 0],
            "mode={mode:?} must never resurrect hidden RGB under input alpha==0"
        );
        // Black logo interior at (32,32) MUST stay opaque black
        let logo_i = (32 * w + 32) * 4;
        assert_eq!(
            dec[logo_i + 3],
            255,
            "mode={mode:?} must preserve opaque black logo on transparent PNG"
        );
    }
}

/// Verified Rhemann et al. (CVPR 2009) continuous alpha matting metrics +
/// straight-alpha RGB halo & worst-case backdrop composite error metrics.
mod matting_metrics {
    pub const RHEMANN_GRAD_SIGMA: f64 = 1.4;

    #[derive(Debug, Clone, Copy)]
    pub struct MattingMetrics {
        /// Rhemann CVPR 2009 SAD: sum(|alpha_p - alpha_gt|) / 1000.0
        pub sad_1000: f64,
        /// Resolution-invariant mean absolute alpha difference in [0, 1]
        pub mad: f64,
        /// Rhemann CVPR 2009 MSE * 1000
        pub mse_1000: f64,
        /// Rhemann CVPR 2009 Grad (sigma=1.4, L1-normalized separable derivative): sum((||grad_p|| - ||grad_gt||)^2) / 1000.0
        pub grad_1000: f64,
        /// Resolution-invariant mean squared gradient error
        pub grad_mse: f64,
        /// Mean straight-alpha RGB L1 error (0..255) over semi-transparent GT band (10..=245, alpha_p >= 5)
        pub halo_rgb_l1_mean: f64,
        /// 95th-percentile straight-alpha RGB L1 error (0..255) over the semi-transparent GT band
        pub halo_rgb_l1_p95: f64,
        /// Worst-case mean composite L1 error (0..255) across black (#000), gray (#808080), and white (#FFF) backdrops
        pub composite_l1_max: f64,
    }

    pub fn build_gaussian_deriv_kernels(sigma: f64, l1_norm: bool) -> (Vec<f64>, Vec<f64>) {
        let radius = (4.0 * sigma).ceil().max(1.0) as isize;
        let len = (2 * radius + 1) as usize;
        let mut g = vec![0.0f64; len];
        let mut h = vec![0.0f64; len];
        let inv_2s2 = 0.5 / (sigma * sigma);
        let inv_s2 = 1.0 / (sigma * sigma);

        let mut g_sum = 0.0f64;
        for (idx, k_val) in (-radius..=radius).enumerate() {
            let kf = k_val as f64;
            let gv = (-kf * kf * inv_2s2).exp();
            g[idx] = gv;
            g_sum += gv;
        }
        for gv in &mut g {
            *gv /= g_sum;
        }

        // Correlation sign (+k / sigma^2 * g[k]) yields +df/dx on linear ramp f(x) = x.
        let mut norm = 0.0f64;
        for (idx, k_val) in (-radius..=radius).enumerate() {
            let kf = k_val as f64;
            let hv = kf * inv_s2 * g[idx];
            h[idx] = hv;
            norm += if l1_norm { hv.abs() } else { kf * hv };
        }
        if norm > 0.0 {
            for hv in &mut h {
                *hv /= norm;
            }
        }
        (g, h)
    }

    fn convolve_x_replicate(src: &[f64], w: usize, h: usize, kernel: &[f64]) -> Vec<f64> {
        let r = (kernel.len() / 2) as isize;
        let mut dst = vec![0.0f64; w * h];
        let w_max = (w as isize) - 1;
        for y in 0..h {
            let row = y * w;
            for x in 0..w {
                let xi = x as isize;
                let mut acc = 0.0f64;
                for (ki, &kv) in kernel.iter().enumerate() {
                    let sx = (xi + ki as isize - r).clamp(0, w_max) as usize;
                    acc += src[row + sx] * kv;
                }
                dst[row + x] = acc;
            }
        }
        dst
    }

    fn convolve_y_replicate(src: &[f64], w: usize, h: usize, kernel: &[f64]) -> Vec<f64> {
        let r = (kernel.len() / 2) as isize;
        let mut dst = vec![0.0f64; w * h];
        let h_max = (h as isize) - 1;
        for y in 0..h {
            let yi = y as isize;
            let row = y * w;
            for (ki, &kv) in kernel.iter().enumerate() {
                let sy = (yi + ki as isize - r).clamp(0, h_max) as usize;
                let srow = sy * w;
                for x in 0..w {
                    dst[row + x] += src[srow + x] * kv;
                }
            }
        }
        dst
    }

    pub fn gaussian_gradient_magnitude(
        alpha: &[f64],
        w: usize,
        h: usize,
        sigma: f64,
        l1_norm: bool,
    ) -> Vec<f64> {
        if w == 0 || h == 0 {
            return Vec::new();
        }
        let (g, d) = build_gaussian_deriv_kernels(sigma, l1_norm);
        let gx_tmp = convolve_x_replicate(alpha, w, h, &d);
        let gx = convolve_y_replicate(&gx_tmp, w, h, &g);
        let gy_tmp = convolve_y_replicate(alpha, w, h, &d);
        let gy = convolve_x_replicate(&gy_tmp, w, h, &g);
        gx.iter()
            .zip(gy.iter())
            .map(|(&dx, &dy)| dx.hypot(dy))
            .collect()
    }

    pub fn evaluate_straight_rgba(
        pred_rgba: &[u8],
        gt_rgba: &[u8],
        w: usize,
        h: usize,
    ) -> MattingMetrics {
        let n = w * h;
        assert_eq!(pred_rgba.len(), n * 4);
        assert_eq!(gt_rgba.len(), n * 4);
        assert!(n > 0);

        let mut a_pred = Vec::with_capacity(n);
        let mut a_gt = Vec::with_capacity(n);
        let mut sad_raw = 0.0f64;
        let mut mse_raw = 0.0f64;
        let mut band_rgb_errs: Vec<f64> = Vec::new();
        let mut comp_errs = [0.0f64; 3];
        let backdrops = [0.0f64, 128.0f64, 255.0f64];

        for i in 0..n {
            let p = &pred_rgba[i * 4..i * 4 + 4];
            let g = &gt_rgba[i * 4..i * 4 + 4];
            let ap = f64::from(p[3]) / 255.0;
            let ag = f64::from(g[3]) / 255.0;
            a_pred.push(ap);
            a_gt.push(ag);

            let da = (ap - ag).abs();
            sad_raw += da;
            mse_raw += da * da;

            if (10..=245).contains(&g[3]) && p[3] >= 5 {
                let rgb_l1 = (f64::from(p[0]) - f64::from(g[0])).abs()
                    + (f64::from(p[1]) - f64::from(g[1])).abs()
                    + (f64::from(p[2]) - f64::from(g[2])).abs();
                band_rgb_errs.push(rgb_l1 / 3.0);
            }

            for (bi, &bg) in backdrops.iter().enumerate() {
                let mut c_err = 0.0f64;
                for ch in 0..3 {
                    let cp = ap * f64::from(p[ch]) + (1.0 - ap) * bg;
                    let cg = ag * f64::from(g[ch]) + (1.0 - ag) * bg;
                    c_err += (cp - cg).abs();
                }
                comp_errs[bi] += c_err / 3.0;
            }
        }

        let grad_p = gaussian_gradient_magnitude(&a_pred, w, h, RHEMANN_GRAD_SIGMA, true);
        let grad_g = gaussian_gradient_magnitude(&a_gt, w, h, RHEMANN_GRAD_SIGMA, true);
        let grad_raw: f64 = grad_p
            .iter()
            .zip(grad_g.iter())
            .map(|(&gp, &gg)| {
                let d = gp - gg;
                d * d
            })
            .sum();

        let (halo_rgb_l1_mean, halo_rgb_l1_p95) = if band_rgb_errs.is_empty() {
            (0.0, 0.0)
        } else {
            band_rgb_errs.sort_by(|a, b| a.total_cmp(b));
            let mean = band_rgb_errs.iter().sum::<f64>() / band_rgb_errs.len() as f64;
            let p95_idx = ((band_rgb_errs.len() - 1) * 95) / 100;
            (mean, band_rgb_errs[p95_idx])
        };

        let nf = n as f64;
        let composite_l1_max = comp_errs
            .iter()
            .copied()
            .fold(0.0f64, f64::max)
            / nf;

        MattingMetrics {
            sad_1000: sad_raw / 1000.0,
            mad: sad_raw / nf,
            mse_1000: (mse_raw / nf) * 1000.0,
            grad_1000: grad_raw / 1000.0,
            grad_mse: grad_raw / nf,
            halo_rgb_l1_mean,
            halo_rgb_l1_p95,
            composite_l1_max,
        }
    }
}

/// Deterministic BT.601 RGB -> YCbCr 4:2:0 (2x2 chroma subsample + bilinear chroma upsample)
/// to reproduce real-world JPEG 4:2:0 chroma bleed on sharp POD strokes.
fn simulate_jpeg_420_chroma_bleed(rgba: &mut [u8], w: usize, h: usize) {
    let cw = w.div_ceil(2);
    let ch = h.div_ceil(2);
    let mut y_plane = vec![0.0f32; w * h];
    let mut cb_sub = vec![0.0f32; cw * ch];
    let mut cr_sub = vec![0.0f32; cw * ch];
    let mut counts = vec![0u32; cw * ch];

    for y in 0..h {
        for x in 0..w {
            let i = (y * w + x) * 4;
            let r = f32::from(rgba[i]);
            let g = f32::from(rgba[i + 1]);
            let b = f32::from(rgba[i + 2]);
            let luma = 0.299 * r + 0.587 * g + 0.114 * b;
            let cb = -0.168736 * r - 0.331264 * g + 0.5 * b + 128.0;
            let cr = 0.5 * r - 0.418688 * g - 0.081312 * b + 128.0;
            y_plane[y * w + x] = luma;
            let ci = (y / 2) * cw + (x / 2);
            cb_sub[ci] += cb;
            cr_sub[ci] += cr;
            counts[ci] += 1;
        }
    }
    for ci in 0..cw * ch {
        let c = counts[ci].max(1) as f32;
        cb_sub[ci] /= c;
        cr_sub[ci] /= c;
    }

    for y in 0..h {
        let fy = ((y as f32 + 0.5) * 0.5 - 0.5).clamp(0.0, (ch - 1) as f32);
        let y0 = fy.floor() as usize;
        let y1 = (y0 + 1).min(ch - 1);
        let ty = fy - y0 as f32;
        for x in 0..w {
            let fx = ((x as f32 + 0.5) * 0.5 - 0.5).clamp(0.0, (cw - 1) as f32);
            let x0 = fx.floor() as usize;
            let x1 = (x0 + 1).min(cw - 1);
            let tx = fx - x0 as f32;

            let sample = |plane: &[f32]| -> f32 {
                let v00 = plane[y0 * cw + x0];
                let v01 = plane[y0 * cw + x1];
                let v10 = plane[y1 * cw + x0];
                let v11 = plane[y1 * cw + x1];
                (v00 * (1.0 - tx) + v01 * tx) * (1.0 - ty)
                    + (v10 * (1.0 - tx) + v11 * tx) * ty
            };

            let luma = y_plane[y * w + x];
            let cb = sample(&cb_sub) - 128.0;
            let cr = sample(&cr_sub) - 128.0;
            let r = (luma + 1.402 * cr).round().clamp(0.0, 255.0) as u8;
            let g = (luma - 0.344136 * cb - 0.714136 * cr)
                .round()
                .clamp(0.0, 255.0) as u8;
            let b = (luma + 1.772 * cb).round().clamp(0.0, 255.0) as u8;
            let i = (y * w + x) * 4;
            rgba[i] = r;
            rgba[i + 1] = g;
            rgba[i + 2] = b;
        }
    }
}

#[test]
fn matting_metrics_invariants_match_math_verify() {
    use matting_metrics::{
        evaluate_straight_rgba, gaussian_gradient_magnitude, RHEMANN_GRAD_SIGMA,
    };

    // 1. Exact linear ramp f(x, y) = 0.003*x + 0.004*y -> ||grad|| == 0.005 inside border margin
    let w = 64usize;
    let h = 64usize;
    let mut ramp = vec![0.0f64; w * h];
    for y in 0..h {
        for x in 0..w {
            ramp[y * w + x] = 0.003 * x as f64 + 0.004 * y as f64;
        }
    }
    let mag_ramp = gaussian_gradient_magnitude(&ramp, w, h, RHEMANN_GRAD_SIGMA, false);
    for y in 8..(h - 8) {
        for x in 8..(w - 8) {
            let err = (mag_ramp[y * w + x] - 0.005).abs();
            assert!(
                err < 1e-12,
                "unit-ramp gradient norm bias at ({x},{y}): err={err}"
            );
        }
    }

    // 2. Constant alpha field has zero gradient everywhere including all 4 image borders
    let constant = vec![0.73f64; w * h];
    let mag_const = gaussian_gradient_magnitude(&constant, w, h, RHEMANN_GRAD_SIGMA, true);
    assert!(
        mag_const.iter().all(|&v| v < 1e-12),
        "constant field must have zero border gradient"
    );

    // 3. Identity & Halo sensitivity + Flip/Transpose invariance
    let mut gt = vec![0u8; w * h * 4];
    let mut pred = vec![0u8; w * h * 4];
    let mut halo_only = vec![0u8; w * h * 4];
    for y in 0..h {
        for x in 0..w {
            let dx = x as f64 - 31.3;
            let dy = y as f64 - 30.7;
            let a_f = (0.5 - (dx.hypot(dy) - 16.0) / 4.0).clamp(0.0, 1.0);
            let a_u8 = (a_f * 255.0).round() as u8;
            let noise = (((x * 17 + y * 31) % 19) as i32 - 9) * 2;
            let p_u8 = (i32::from(a_u8) + noise).clamp(0, 255) as u8;
            let i = (y * w + x) * 4;
            gt[i..i + 4].copy_from_slice(&[30, 20, 15, a_u8]);
            pred[i..i + 4].copy_from_slice(&[30, 20, 15, p_u8]);
            // Exact alpha, corrupted bright-white halo RGB on semi-transparent band
            let h_rgb = if (10..=245).contains(&a_u8) {
                [255, 255, 255]
            } else {
                [30, 20, 15]
            };
            halo_only[i..i + 4].copy_from_slice(&[h_rgb[0], h_rgb[1], h_rgb[2], a_u8]);
        }
    }

    let id = evaluate_straight_rgba(&gt, &gt, w, h);
    assert_eq!(id.sad_1000, 0.0);
    assert_eq!(id.mse_1000, 0.0);
    assert_eq!(id.grad_1000, 0.0);
    assert_eq!(id.grad_mse, 0.0);
    assert_eq!(id.halo_rgb_l1_mean, 0.0);
    assert_eq!(id.halo_rgb_l1_p95, 0.0);
    assert_eq!(id.composite_l1_max, 0.0);

    let halo_m = evaluate_straight_rgba(&halo_only, &gt, w, h);
    assert_eq!(halo_m.sad_1000, 0.0);
    assert!(
        halo_m.halo_rgb_l1_mean > 220.0
            && halo_m.halo_rgb_l1_p95 > 220.0
            && halo_m.composite_l1_max > 1.0,
        "halo detector must expose RGB fringe even when alpha is identical: {halo_m:?}"
    );

    let base_m = evaluate_straight_rgba(&pred, &gt, w, h);
    let mut pred_fliplr = vec![0u8; w * h * 4];
    let mut gt_fliplr = vec![0u8; w * h * 4];
    let mut pred_t = vec![0u8; w * h * 4];
    let mut gt_t = vec![0u8; w * h * 4];
    for y in 0..h {
        for x in 0..w {
            let src = (y * w + x) * 4;
            let dst_lr = (y * w + (w - 1 - x)) * 4;
            let dst_t = (x * h + y) * 4;
            pred_fliplr[dst_lr..dst_lr + 4].copy_from_slice(&pred[src..src + 4]);
            gt_fliplr[dst_lr..dst_lr + 4].copy_from_slice(&gt[src..src + 4]);
            pred_t[dst_t..dst_t + 4].copy_from_slice(&pred[src..src + 4]);
            gt_t[dst_t..dst_t + 4].copy_from_slice(&gt[src..src + 4]);
        }
    }
    let lr_m = evaluate_straight_rgba(&pred_fliplr, &gt_fliplr, w, h);
    let t_m = evaluate_straight_rgba(&pred_t, &gt_t, h, w);
    assert!((base_m.grad_1000 - lr_m.grad_1000).abs() < 1e-12);
    assert!((base_m.grad_1000 - t_m.grad_1000).abs() < 1e-12);

    // 4. Tiny 1x1 edge-case safety
    let one = [10u8, 20, 30, 128];
    let tiny = evaluate_straight_rgba(&one, &one, 1, 1);
    assert!(tiny.grad_1000.is_finite() && tiny.grad_1000 == 0.0);
}

#[test]
fn golden_quantitative_matting_baselines_tier1_synthetic() {
    use matting_metrics::evaluate_straight_rgba;

    let w = 256usize;
    let h = 256usize;

    // -------------------------------------------------------------------------
    // Fixture A: Backlit 1-2px curved wispy hair strands over bright studio sky
    // -------------------------------------------------------------------------
    let bg_a = [242.0f32, 246.0, 252.0];
    let fg_a = [95.0f32, 62.0, 42.0];
    let mut comp_a = vec![0u8; w * h * 4];
    let mut gt_a = vec![0u8; w * h * 4];
    let mut alpha_full_a = vec![0.0f32; w * h];

    for y in 0..h {
        for x in 0..w {
            let fx = x as f32;
            let fy = y as f32;
            // Solid head core on left-center
            let d_core = ((fx - 104.0) / 48.0).hypot((fy - 128.0) / 62.0);
            let mut a = ((1.02 - d_core) * 14.0).clamp(0.0, 1.0);

            // 8 curved 1.2-2.0px wispy strands fanning into bright backdrop on right
            for s in 0..8 {
                let sf = s as f32;
                let y0 = 76.0 + sf * 14.5;
                let phase = sf * 0.65;
                let curve_y = y0 + (fx - 135.0) * (0.12 - sf * 0.032) + ((fx - 135.0) * 0.09 + phase).sin() * 5.0;
                if (132.0..=214.0).contains(&fx) {
                    let taper = (1.0 - (fx - 132.0) / 86.0).clamp(0.0, 1.0);
                    let dist = (fy - curve_y).abs();
                    let strand_a = (1.0 - dist / 1.45).clamp(0.0, 1.0) * (0.28 + 0.58 * taper);
                    a = a.max(strand_a);
                }
            }
            alpha_full_a[y * w + x] = a;
            let i = (y * w + x) * 4;
            let r = (fg_a[0] * a + bg_a[0] * (1.0 - a)).round().clamp(0.0, 255.0) as u8;
            let g = (fg_a[1] * a + bg_a[1] * (1.0 - a)).round().clamp(0.0, 255.0) as u8;
            let b = (fg_a[2] * a + bg_a[2] * (1.0 - a)).round().clamp(0.0, 255.0) as u8;
            comp_a[i..i + 4].copy_from_slice(&[r, g, b, 255]);
            gt_a[i..i + 4].copy_from_slice(&[
                fg_a[0] as u8,
                fg_a[1] as u8,
                fg_a[2] as u8,
                (a * 255.0).round() as u8,
            ]);
        }
    }
    // Simulate realistic 4x downsampled coarse AI mask (64x64)
    let mw = 64usize;
    let mh = 64usize;
    let mut coarse_a = vec![0.0f32; mw * mh];
    for my in 0..mh {
        for mx in 0..mw {
            let mut sum = 0.0f32;
            for dy in 0..4 {
                for dx in 0..4 {
                    sum += alpha_full_a[(my * 4 + dy) * w + (mx * 4 + dx)];
                }
            }
            coarse_a[my * mw + mx] = sum / 16.0;
        }
    }
    let mut out_a = run_optical_matte_pipeline_with_mode(
        &comp_a,
        w as u32,
        h as u32,
        &coarse_a,
        mw as u32,
        mh as u32,
        64,
        MattingMode::PhotoAi,
        SolidBgConfig::default(),
    )
    .expect("Fixture A hair pipeline must succeed");
    let (dec_a, _, _) =
        decode_straight_rgba_png(&out_a.take_base_png()).expect("decode Fixture A PNG");
    let m_a = evaluate_straight_rgba(&dec_a, &gt_a, w, h);
    eprintln!("[tier1-baseline][FixtureA_BacklitHair] {m_a:?}");
    assert!(
        m_a.mad <= 0.014
            && m_a.mse_1000 <= 1.85
            && m_a.grad_mse <= 0.00055
            && m_a.halo_rgb_l1_mean <= 4.8
            && m_a.halo_rgb_l1_p95 <= 14.0
            && m_a.composite_l1_max <= 2.4,
        "Fixture A (Backlit 1-2px Hair) regressed beyond post-Dot-2 ceiling: {m_a:?}"
    );

    // -------------------------------------------------------------------------
    // Fixture B: JPEG 4:2:0 Chroma-Subsampled Small-Text POD on #FFFFFF
    // -------------------------------------------------------------------------
    let mut comp_b = fill_solid(w, h, [255, 255, 255]);
    let mut gt_b = vec![0u8; w * h * 4];
    let mut mask_b = vec![0.0f32; w * h];
    for y in 0..h {
        for x in 0..w {
            let i = (y * w + x) * 4;
            // Left: crimson-filled badge with 3px black outline and white O-counter
            let in_badge = (28..128).contains(&x) && (56..200).contains(&y);
            let in_hole = (58..98).contains(&x) && (92..164).contains(&y);
            let on_outline = in_badge
                && !in_hole
                && (!(32..124).contains(&x)
                    || !(60..196).contains(&y)
                    || ((54..102).contains(&x) && (88..168).contains(&y)));
            // Right: thin 3px crisp bright-crimson glyph ("T") directly against #FFFFFF
            // (exposes genuine JPEG 4:2:0 pink chroma bleed across the 2x2 subsampled border!)
            let on_t = ((151..227).contains(&x) && (65..70).contains(&y))
                || ((185..190).contains(&x) && (65..195).contains(&y));
            if on_outline {
                comp_b[i..i + 4].copy_from_slice(&[0, 0, 0, 255]);
                gt_b[i..i + 4].copy_from_slice(&[0, 0, 0, 255]);
                mask_b[y * w + x] = 1.0;
            } else if in_badge && !in_hole {
                comp_b[i..i + 4].copy_from_slice(&[212, 28, 36, 255]);
                gt_b[i..i + 4].copy_from_slice(&[212, 28, 36, 255]);
                mask_b[y * w + x] = 1.0;
            } else if on_t {
                comp_b[i..i + 4].copy_from_slice(&[215, 22, 32, 255]);
                gt_b[i..i + 4].copy_from_slice(&[215, 22, 32, 255]);
                mask_b[y * w + x] = 1.0;
            }
        }
    }
    simulate_jpeg_420_chroma_bleed(&mut comp_b, w, h);
    let (dec_b, res_b, _) = run_auto_and_decode(&comp_b, &mask_b, w, h, default_auto_cfg());
    assert_eq!(res_b, 1, "Fixture B (JPEG 4:2:0 POD) must route to SolidGraphic");
    assert_eq!(dec_b[(128 * w + 78) * 4 + 3], 0, "Fixture B O-counter must be cut");
    assert_eq!(dec_b[(128 * w + 188) * 4 + 3], 255, "Fixture B thin T stem must stay intact");
    let m_b = evaluate_straight_rgba(&dec_b, &gt_b, w, h);
    eprintln!("[tier1-baseline][FixtureB_Jpeg420Pod] {m_b:?}");
    assert!(
        m_b.mad <= 0.0012
            && m_b.mse_1000 <= 0.12
            && m_b.grad_mse <= 0.00002
            && m_b.composite_l1_max <= 0.8,
        "Fixture B (JPEG 4:2:0 POD) regressed beyond baseline ceiling: {m_b:?}"
    );

    // -------------------------------------------------------------------------
    // Fixture C: White Garment on #FAFAFA Studio Cyclorama + Soft Contact Shadow
    // -------------------------------------------------------------------------
    let mut comp_c = fill_solid(w, h, [250, 250, 250]);
    let mut gt_c = vec![0u8; w * h * 4];
    let mut mask_c = vec![0.0f32; w * h];
    for y in 0..h {
        for x in 0..w {
            let fx = x as f32;
            let fy = y as f32;
            let i = (y * w + x) * 4;
            let dx = (fx - 128.0) / 54.0;
            let dy = (fy - 116.0) / 58.0;
            let d = dx.hypot(dy);
            if d <= 1.0 {
                // Softly shaded white garment [236..252] with subtle fabric texture
                let shade = (242.0 - 12.0 * dx + 6.0 * ((x * 5 + y * 7) % 5) as f32 / 4.0)
                    .clamp(224.0, 253.0) as u8;
                let a = ((1.02 - d) * 24.0).clamp(0.0, 1.0);
                let px_rgb = [
                    (f32::from(shade) * a + 250.0 * (1.0 - a)).round() as u8,
                    (f32::from(shade.saturating_sub(2)) * a + 250.0 * (1.0 - a)).round() as u8,
                    (f32::from(shade.saturating_sub(4)) * a + 250.0 * (1.0 - a)).round() as u8,
                ];
                comp_c[i..i + 4].copy_from_slice(&[px_rgb[0], px_rgb[1], px_rgb[2], 255]);
                gt_c[i..i + 4].copy_from_slice(&[
                    shade,
                    shade.saturating_sub(2),
                    shade.saturating_sub(4),
                    (a * 255.0).round() as u8,
                ]);
                mask_c[y * w + x] = a;
            } else {
                // Soft contact shadow directly under white garment
                let sdx = (fx - 128.0) / 70.0;
                let sdy = (fy - 186.0) / 18.0;
                let sd = sdx.hypot(sdy);
                if sd < 1.0 {
                    let sh = (250.0 - (1.0 - sd).powf(1.5) * 65.0).round() as u8;
                    comp_c[i..i + 4].copy_from_slice(&[sh, sh, sh, 255]);
                }
            }
        }
    }
    let (dec_c, res_c, reason_c) = run_auto_and_decode(&comp_c, &mask_c, w, h, default_auto_cfg());
    assert_eq!(res_c, 0, "Fixture C (white garment + studio shadow) must route to PhotoAi");
    assert!(
        reason_c == AutoModeReason::AutoPhotoStudioShadow.to_code()
            || reason_c == AutoModeReason::AutoPhotoPhotographic.to_code(),
        "Fixture C expected studio shadow or photo fallback reason, got {reason_c}"
    );
    assert_eq!(dec_c[(116 * w + 128) * 4 + 3], 255, "Fixture C white garment core must stay opaque");
    assert!(dec_c[(186 * w + 128) * 4 + 3] <= 15, "Fixture C contact shadow must be cut in default mode");
    let m_c = evaluate_straight_rgba(&dec_c, &gt_c, w, h);
    eprintln!("[tier1-baseline][FixtureC_WhiteStudioShadow] {m_c:?}");
    assert!(
        m_c.mad <= 0.0085
            && m_c.mse_1000 <= 1.9
            && m_c.grad_mse <= 0.00075
            && m_c.composite_l1_max <= 2.0,
        "Fixture C (White Garment + Studio Shadow) regressed beyond post-Dot-2 ceiling: {m_c:?}"
    );
}

#[test]
fn u4_smooth_vignette_studio_bg_jpeg_420_balanced_and_thin_stroke_ridge_protection() {
    let w = 128usize;
    let h = 128usize;

    // 1. Smooth softbox/vignette studio backdrop [250 center -> 208 corners] (flat Uniform rejects!)
    //    SolidGraphic mode MUST use StudioBgField::QuadraticPoly and cut all 4 corners cleanly to 0!
    let mut vig_rgba = vec![0u8; w * h * 4];
    let mut vig_mask = vec![0.0f32; w * h];
    for y in 0..h {
        let yn = 2.0 * y as f32 / (h - 1) as f32 - 1.0;
        for x in 0..w {
            let xn = 2.0 * x as f32 / (w - 1) as f32 - 1.0;
            let bg_v = (250.0 - 21.0 * (xn * xn + yn * yn)).clamp(0.0, 255.0).round() as u8;
            let i = (y * w + x) * 4;
            if (40..88).contains(&x) && (36..92).contains(&y) {
                vig_rgba[i..i + 4].copy_from_slice(&[20, 120, 215, 255]);
                vig_mask[y * w + x] = 1.0;
            } else {
                vig_rgba[i..i + 4].copy_from_slice(&[bg_v, bg_v, bg_v, 255]);
            }
        }
    }
    let mut out_vig = run_optical_matte_pipeline_with_mode(
        &vig_rgba,
        w as u32,
        h as u32,
        &vig_mask,
        w as u32,
        h as u32,
        64,
        MattingMode::SolidGraphic,
        SolidBgConfig::default(),
    )
    .expect("vignette SolidGraphic pipeline must succeed");
    assert_eq!(
        out_vig.resolved_matting_mode(),
        1,
        "Smooth vignette studio backdrop must resolve to SolidGraphic via StudioBgField"
    );
    assert!(out_vig.solid_bg_detected());
    let (dec_vig, _, _) =
        decode_straight_rgba_png(&out_vig.take_base_png()).expect("decode vignette PNG");
    // Corners (darkest vignette [208]) AND near-subject center-bg ([245]) MUST both be alpha=0!
    assert_eq!(dec_vig[(4 * w + 4) * 4 + 3], 0, "top-left vignette corner must cut to 0");
    assert_eq!(dec_vig[(123 * w + 123) * 4 + 3], 0, "bottom-right vignette corner must cut to 0");
    assert_eq!(dec_vig[(30 * w + 64) * 4 + 3], 0, "bright central studio bg above subject must cut to 0");
    assert_eq!(dec_vig[(64 * w + 64) * 4 + 3], 255, "blue subject interior must stay opaque");

    // 2. JPEG 4:2:0 pink chroma bleed right outside bright crimson text on Balanced (choke=0)
    let mut j_rgba = fill_solid(w, h, [255, 255, 255]);
    let mut j_mask = vec![0.0f32; w * h];
    for y in 25..103 {
        for x in 41..87 {
            let i = (y * w + x) * 4;
            j_rgba[i..i + 4].copy_from_slice(&[215, 22, 32, 255]);
            j_mask[y * w + x] = 1.0;
        }
    }
    simulate_jpeg_420_chroma_bleed(&mut j_rgba, w, h);
    // Confirm the 4:2:0 simulation genuinely injected pink bleed on x=40 (outside crimson)
    let bleed_i = (64 * w + 40) * 4;
    assert!(
        j_rgba[bleed_i] == 255 && j_rgba[bleed_i + 1] < 240,
        "4:2:0 simulation must create pink bleed on white neighbor, got {:?}",
        &j_rgba[bleed_i..bleed_i + 4]
    );
    let mut out_j = run_optical_matte_pipeline_with_mode(
        &j_rgba,
        w as u32,
        h as u32,
        &j_mask,
        w as u32,
        h as u32,
        64,
        MattingMode::SolidGraphic,
        SolidBgConfig {
            tolerance: 1.0, // Balanced (choke_steps = 0)
            remove_all_interior_holes: false,
        },
    )
    .expect("Balanced 4:2:0 pipeline must succeed");
    let (dec_j, _, _) = decode_straight_rgba_png(&out_j.take_base_png()).expect("decode 4:2:0 PNG");
    assert!(
        dec_j[bleed_i + 3] <= 10,
        "Luma-guided 4:2:0 chroma re-snapping must remove pink bleed even on Balanced (choke=0), got {:?}",
        &dec_j[bleed_i..bleed_i + 4]
    );
    assert_eq!(dec_j[(64 * w + 64) * 4 + 3], 255, "crimson fill must stay 100% opaque");

    // 3. 1px continuous thin medium-gray stroke on Tight preset (choke_steps >= 1) MUST survive
    //    via 4-axis medial-ridge exemption while isolated 1x1 noise specks are still removed!
    let mut r_rgba = fill_solid(w, h, [255, 255, 255]);
    let mut r_mask = vec![0.0f32; w * h];
    // Continuous 1px horizontal line at y=64, x=24..104 with RGB [145,145,145] (raw_alpha ~ 0.43 < 0.68!)
    for x in 24..104 {
        set_px(&mut r_rgba, w, x, 64, [145, 145, 145]);
        r_mask[64 * w + x] = 1.0;
    }
    // Isolated 1x1 faint noise speck at (20, 20)
    set_px(&mut r_rgba, w, 20, 20, [190, 190, 190]);
    let mut out_r = run_optical_matte_pipeline_with_mode(
        &r_rgba,
        w as u32,
        h as u32,
        &r_mask,
        w as u32,
        h as u32,
        64,
        MattingMode::SolidGraphic,
        SolidBgConfig {
            tolerance: 1.65, // Tight (choke_steps >= 1)
            remove_all_interior_holes: false,
        },
    )
    .expect("Tight thin-stroke ridge pipeline must succeed");
    let (dec_r, _, _) =
        decode_straight_rgba_png(&out_r.take_base_png()).expect("decode ridge PNG");
    let line_a = dec_r[(64 * w + 64) * 4 + 3];
    let speck_a = dec_r[(20 * w + 20) * 4 + 3];
    assert!(
        line_a >= 15,
        "1px continuous stroke ridge must survive Tight choke via 4-axis ridge exemption, got alpha={line_a}"
    );
    assert_eq!(
        speck_a, 0,
        "isolated 1x1 faint noise speck must NOT be protected by ridge guard, got alpha={speck_a}"
    );
}
