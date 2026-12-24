//! In-Repo Golden Regression & Auto-Classification Confusion Matrix Suite
//!
//! Runs automatically inside `cargo test` and GitHub Actions CI so every change to
//! `matte-core-wasm` is verified against all 8 real-world POD/Photo archetypes,
//! alpha/halo fidelity metrics, and adversarial edge-case inputs.

use matte_core_wasm::crop_export::{
    apply_export_preset, AspectRatioMode, CleanAlphaBBox, ExportPresetOptions,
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
