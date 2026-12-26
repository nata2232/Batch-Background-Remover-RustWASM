use super::*;

#[test]
fn detects_uniform_solid_and_textured_canvas_but_rejects_busy_photo() {
    let w = 64usize;
    let h = 64usize;

    let mut solid = vec![0u8; w * h * 4];
    for y in 0..h {
        for x in 0..w {
            let i = (y * w + x) * 4;
            if (16..48).contains(&x) && (16..48).contains(&y) {
                solid[i..i + 4].copy_from_slice(&[240, 120, 30, 255]);
            } else {
                solid[i..i + 4].copy_from_slice(&[39, 50, 66, 255]);
            }
        }
    }
    let prof_solid = analyze_border_background(&solid, w, h);
    assert!(prof_solid.is_uniform_bg);
    assert!((prof_solid.bg_rgb[0] - 39.0).abs() <= 1.0);

    let mut canvas = vec![0u8; w * h * 4];
    for y in 0..h {
        for x in 0..w {
            let i = (y * w + x) * 4;
            let weave: i16 = if (x + y) % 2 == 0 { 5 } else { -5 };
            let v = (235i16 + weave) as u8;
            canvas[i..i + 4].copy_from_slice(&[v, v, v, 255]);
        }
    }
    let prof_canvas = analyze_border_background(&canvas, w, h);
    assert!(prof_canvas.is_uniform_bg);

    let mut photo = vec![0u8; w * h * 4];
    for y in 0..h {
        for x in 0..w {
            let i = (y * w + x) * 4;
            photo[i..i + 4].copy_from_slice(&[
                ((x * 4) % 255) as u8,
                ((y * 4) % 255) as u8,
                (((x + y) * 3) % 255) as u8,
                255,
            ]);
        }
    }
    let prof_photo = analyze_border_background(&photo, w, h);
    assert!(!prof_photo.is_uniform_bg);
}

#[test]
fn preserves_sealed_white_subject_on_offwhite_canvas_and_cuts_outer_blob_plus_ai_letter_hole() {
    let w = 80usize;
    let h = 80usize;
    let mut rgba = vec![0u8; w * h * 4];
    let mut coarse_ai = vec![0u8; w * h];

    for y in 0..h {
        for x in 0..w {
            let i = (y * w + x) * 4;
            let n = if (x + y) % 2 == 0 { 238u8 } else { 232u8 };
            rgba[i..i + 4].copy_from_slice(&[n, n, n, 255]);
        }
    }

    for y in 10..70 {
        for x in 10..55 {
            coarse_ai[y * w + x] = 255;
        }
    }

    // Draw sealed white duck (x=20..44, y=20..60) with solid 3px pure-black outline
    for y in 20..60 {
        for x in 20..44 {
            let i = (y * w + x) * 4;
            let on_outline = !(23..41).contains(&x) || !(23..57).contains(&y);
            if on_outline {
                rgba[i..i + 4].copy_from_slice(&[4, 4, 4, 255]);
            } else {
                rgba[i..i + 4].copy_from_slice(&[236, 236, 236, 255]);
            }
        }
    }

    // Draw letter 'O' (x=60..74, y=20..36) with black stroke & canvas counter where AI says alpha=0
    for y in 20..36 {
        for x in 60..74 {
            let i = (y * w + x) * 4;
            let on_ring = !(63..71).contains(&x) || !(23..33).contains(&y);
            if on_ring {
                rgba[i..i + 4].copy_from_slice(&[4, 4, 4, 255]);
                coarse_ai[y * w + x] = 255;
            } else {
                coarse_ai[y * w + x] = 0;
            }
        }
    }

    let profile = analyze_border_background(&rgba, w, h);
    assert!(profile.is_uniform_bg);

    let (_out_rgba, out_alpha) = run_solid_graphic_matte(
        &rgba,
        &coarse_ai,
        w,
        h,
        profile,
        SolidBgConfig::default(),
    );

    assert_eq!(out_alpha[14 * w + 14], 0);
    assert_eq!(out_alpha[40 * w + 32], 255);
    assert!(out_alpha[21 * w + 67] >= 240);
    assert_eq!(out_alpha[28 * w + 67], 0);
}

#[test]
fn protects_cream_duck_wing_and_unoutlined_pastel_even_on_tight_with_ai_miss_and_inner_holes_on() {
    // Exact regression test for the straw-hat duck screenshot:
    // - Background: pure white [255, 255, 255]
    // - Sealed cream right wing: [236, 223, 204] inside black outline, where AI mistakenly gave alpha = 0!
    // - Trapped pure-white gap between hat & leaf: [253, 253, 252] inside black outline (AI = 255)
    // - Un-outlined thin pastel cream/yellow shape: [242, 230, 198] directly touching white BG (AI = 0)
    let w = 96usize;
    let h = 96usize;
    let mut rgba = vec![255u8; w * h * 4];
    let mut coarse_ai = vec![0u8; w * h];

    // 1. Sealed cream duck wing at x=12..34, y=20..50 (AI mistakenly says 0!)
    for y in 20..50 {
        for x in 12..34 {
            let i = (y * w + x) * 4;
            let outline = !(15..31).contains(&x) || !(23..47).contains(&y);
            if outline {
                rgba[i..i + 4].copy_from_slice(&[5, 5, 5, 255]);
            } else {
                rgba[i..i + 4].copy_from_slice(&[236, 223, 204, 255]);
            }
        }
    }

    // 2. Trapped pure-white gap at x=42..64, y=20..42 (AI mistakenly says 255!)
    for y in 20..42 {
        for x in 42..64 {
            let i = (y * w + x) * 4;
            coarse_ai[y * w + x] = 255;
            let outline = !(45..61).contains(&x) || !(23..39).contains(&y);
            if outline {
                rgba[i..i + 4].copy_from_slice(&[5, 5, 5, 255]);
            } else {
                rgba[i..i + 4].copy_from_slice(&[253, 253, 252, 255]);
            }
        }
    }

    // 3. Un-outlined thin pastel ribbon directly on white BG at x=70..84, y=20..50 (AI says 0!)
    for y in 20..50 {
        for x in 70..84 {
            let i = (y * w + x) * 4;
            rgba[i..i + 4].copy_from_slice(&[242, 230, 198, 255]);
        }
    }

    let profile = analyze_border_background(&rgba, w, h);
    assert!(profile.is_uniform_bg);

    // Run with MOST aggressive settings: Tight (`1.7`) + `remove_all_interior_holes = true`!
    let (out_rgba, out_alpha) = run_solid_graphic_matte(
        &rgba,
        &coarse_ai,
        w,
        h,
        profile,
        SolidBgConfig {
            tolerance: 1.7,
            remove_all_interior_holes: true,
        },
    );

    // 1. Cream duck wing MUST remain 100% solid opaque with exact original cream RGB!
    let wing_idx = 35 * w + 23;
    assert_eq!(out_alpha[wing_idx], 255, "cream wing must NEVER be erased!");
    assert_eq!(&out_rgba[wing_idx * 4..wing_idx * 4 + 3], &[236, 223, 204]);

    // 2. Trapped pure-white gap MUST be 100% erased when `remove_all_interior_holes = true`!
    assert_eq!(out_alpha[31 * w + 53], 0, "trapped white gap must be erased!");

    // 3. Un-outlined thin pastel shape center MUST remain 100% solid opaque!
    let pastel_idx = 35 * w + 77;
    assert_eq!(out_alpha[pastel_idx], 255, "un-outlined pastel fill must stay opaque!");
}

#[test]
fn two_color_projection_eliminates_forensic_s_edge_gray_rim_to_pure_black() {
    // Reproduces the exact forensic vertical slice captured on letter 'S':
    // BG [255,255,255] -> [190] -> [122] -> [45] -> [12] -> pure ink core [0,0,0]
    let w = 64usize;
    let h = 64usize;
    let mut rgba = vec![255u8; w * h * 4];
    let coarse_ai = vec![255u8; w * h];

    for y in 16..48 {
        rgba[(y * w + 20) * 4..(y * w + 20) * 4 + 4].copy_from_slice(&[190, 192, 195, 255]);
        rgba[(y * w + 21) * 4..(y * w + 21) * 4 + 4].copy_from_slice(&[118, 123, 127, 255]);
        rgba[(y * w + 22) * 4..(y * w + 22) * 4 + 4].copy_from_slice(&[41, 45, 48, 255]);
        rgba[(y * w + 23) * 4..(y * w + 23) * 4 + 4].copy_from_slice(&[11, 12, 14, 255]);
        for x in 24..44 {
            let i = (y * w + x) * 4;
            rgba[i..i + 4].copy_from_slice(&[0, 0, 0, 255]);
        }
    }

    let profile = analyze_border_background(&rgba, w, h);
    let (out_rgba, out_alpha) = run_solid_graphic_matte(
        &rgba,
        &coarse_ai,
        w,
        h,
        profile,
        SolidBgConfig {
            tolerance: 1.35, // Strong preset
            remove_all_interior_holes: false,
        },
    );

    for x in 20..24 {
        let idx = 32 * w + x;
        let px = &out_rgba[idx * 4..idx * 4 + 4];
        if out_alpha[idx] > 0 {
            assert!(
                px[0] <= 3 && px[1] <= 3 && px[2] <= 3,
                "x={x} still had gray RGB crust {:?} (alpha={})",
                px,
                out_alpha[idx]
            );
        }
    }
    assert_eq!(out_alpha[32 * w + 32], 255);
}

#[test]
fn rescues_thin_stars_and_ripples_on_pure_black_bg_while_preserving_sealed_black_eye() {
    let w = 64usize;
    let h = 64usize;
    let mut rgba = vec![0u8; w * h * 4];
    let mut coarse_ai = vec![0u8; w * h];

    let px_slice: &mut [[u8; 4]] = bytemuck::cast_slice_mut(&mut rgba);
    px_slice.fill([2, 2, 2, 255]);

    for y in 20..44 {
        for x in 20..44 {
            let i = (y * w + x) * 4;
            coarse_ai[y * w + x] = 255;
            if (30..34).contains(&x) && (28..32).contains(&y) {
                rgba[i..i + 4].copy_from_slice(&[2, 2, 2, 255]);
            } else {
                rgba[i..i + 4].copy_from_slice(&[250, 250, 250, 255]);
            }
        }
    }

    // Tiny 4-pixel white star at (10..12, 10..12) that AI completely missed (coarse_ai = 0)
    for y in 10..12 {
        for x in 10..12 {
            let i = (y * w + x) * 4;
            rgba[i..i + 4].copy_from_slice(&[245, 245, 245, 255]);
        }
    }

    let profile = analyze_border_background(&rgba, w, h);
    assert!(profile.is_uniform_bg);

    let (_out_rgba, out_alpha) = run_solid_graphic_matte(
        &rgba,
        &coarse_ai,
        w,
        h,
        profile,
        SolidBgConfig::default(),
    );

    assert!(out_alpha[10 * w + 10] > 200);
    assert_eq!(out_alpha[30 * w + 32], 255);
    assert_eq!(out_alpha[5 * w + 5], 0);
}

#[test]
fn eliminates_dark_bg_gibbs_dots_and_vivid_beak_fringe_while_sealing_inner_groove() {
    // 1) Dark Navy BG (`[38,50,66]`): thin 5px cyan arc `[11,160,216]` with 1px dark-blue
    //    fringe `[0,58,92]` + bright cream block `[246,243,188]` with 1px JPEG Gibbs dark
    //    undershoot `[19,23,22]` -> fringe & Gibbs dots must vanish (`alpha == 0`) while vivid
    //    cyan arc & cream core remain solid (`255`).
    let w = 64usize;
    let h = 64usize;
    let mut navy = vec![0u8; w * h * 4];
    let coarse_ai = vec![255u8; w * h];
    for i in 0..w * h {
        navy[i * 4..i * 4 + 4].copy_from_slice(&[38, 50, 66, 255]);
    }
    // Thin 5px cyan bar (y = 14..19) with 1px dark-blue fringe at y = 13
    for x in 12..52 {
        let f = (13 * w + x) * 4;
        navy[f..f + 4].copy_from_slice(&[0, 58, 92, 255]);
        for y in 14..19 {
            let c = (y * w + x) * 4;
            navy[c..c + 4].copy_from_slice(&[11, 160, 216, 255]);
        }
    }
    // Cream letter block (y = 32..48) with 1px JPEG Gibbs dark undershoot `[19,23,22]` at y = 31
    for x in 16..48 {
        let g = (31 * w + x) * 4;
        navy[g..g + 4].copy_from_slice(&[19, 23, 22, 255]);
        for y in 32..48 {
            let c = (y * w + x) * 4;
            navy[c..c + 4].copy_from_slice(&[246, 243, 188, 255]);
        }
    }
    let prof_navy = analyze_border_background(&navy, w, h);
    assert!(prof_navy.is_uniform_bg);
    let (_out_n, alpha_n) = run_solid_graphic_matte(
        &navy,
        &coarse_ai,
        w,
        h,
        prof_navy,
        SolidBgConfig {
            tolerance: 1.35, // Strong
            remove_all_interior_holes: false,
        },
    );
    assert_eq!(alpha_n[13 * w + 30], 0, "dark-blue fringe on cyan arc must be erased");
    assert_eq!(alpha_n[16 * w + 30], 255, "vivid cyan arc core must stay solid");
    assert_eq!(alpha_n[31 * w + 30], 0, "1px JPEG Gibbs dark dot on cream edge must be erased");
    assert_eq!(alpha_n[40 * w + 30], 255, "cream letter core must stay solid");

    // 2) Pure Black BG (`[2,2,2]`): thin 3px orange lower beak `[225,125,45]` sealing a 2px
    //    interior black mouth groove `[0,0,0]` + outer dark-brown fringe `[49,17,0]` + 1px
    //    anti-aliased pinch `[17,0,0]` opening into an exterior black mouth gap `[7,0,0]`.
    let mut blk = vec![0u8; w * h * 4];
    for i in 0..w * h {
        blk[i * 4..i * 4 + 4].copy_from_slice(&[2, 2, 2, 255]);
    }
    // Closed orange box (x=14..50, y=14..34) with 3px orange walls enclosing black groove (x=17..47, y=17..31)
    for y in 14..34 {
        for x in 14..50 {
            let is_wall = !(17..47).contains(&x) || !(17..31).contains(&y);
            let px = if is_wall { [225, 125, 45, 255] } else { [0, 0, 0, 255] };
            let i = (y * w + x) * 4;
            blk[i..i + 4].copy_from_slice(&px);
        }
    }
    // Outer dark-brown fringe pixel right under orange lip (y=34)
    for x in 20..44 {
        let i = (34 * w + x) * 4;
        blk[i..i + 4].copy_from_slice(&[49, 17, 0, 255]);
    }
    // Separate open mouth pocket (x=24..36, y=46..52) with 1px `[17,0,0]` chroma pinch on its left wall
    for y in 45..53 {
        for x in 22..38 {
            let is_wall = y == 45 || y == 52 || x == 37 || x == 22;
            let px = if x == 22 && y == 48 {
                [17, 0, 0, 255] // 1px orange-on-black pinch (chroma=17)
            } else if is_wall {
                [225, 125, 45, 255]
            } else {
                [7, 0, 0, 255] // open black mouth cavity
            };
            let i = (y * w + x) * 4;
            blk[i..i + 4].copy_from_slice(&px);
        }
    }
    let prof_blk = analyze_border_background(&blk, w, h);
    assert!(prof_blk.is_uniform_bg);
    let (_out_b, alpha_b) = run_solid_graphic_matte(
        &blk,
        &coarse_ai,
        w,
        h,
        prof_blk,
        SolidBgConfig {
            tolerance: 1.35, // Strong
            remove_all_interior_holes: false,
        },
    );
    assert_eq!(alpha_b[24 * w + 30], 255, "3px orange beak must seal interior black mouth groove");
    assert!(alpha_b[34 * w + 30] <= 25, "dark-brown outer beak fringe must be suppressed, got {}", alpha_b[34 * w + 30]);
    assert_eq!(alpha_b[48 * w + 30], 0, "open black mouth behind [17,0,0] pinch must be erased");
}

#[test]
fn auto_classifier_routes_pod_graphics_to_solid_and_photos_with_shadows_or_vignette_to_photo_ai()
{
    let w = 128usize;
    let h = 128usize;

    // Case 1: Clean POD graphic with flat yellow/black typography even if AI missed ALL text (`coarse = 0`)
    let mut pod = vec![255u8; w * h * 4];
    for y in 20..108 {
        for x in 20..108 {
            let i = (y * w + x) * 4;
            let border = !(24..104).contains(&x) || !(24..104).contains(&y);
            let px = if border { [0, 0, 0, 255] } else { [255, 210, 0, 255] };
            pod[i..i + 4].copy_from_slice(&px);
        }
    }
    // Add a 1px dark accidental screenshot crop line on top and left edges to test inset resilience
    for x in 0..w {
        pod[x * 4..x * 4 + 4].copy_from_slice(&[40, 40, 40, 255]);
    }
    for y in 0..h {
        let i = y * w * 4;
        pod[i..i + 4].copy_from_slice(&[35, 35, 35, 255]);
    }
    let zero_ai = vec![0u8; w * h];
    let prof_pod = analyze_border_background(&pod, w, h);
    assert!(prof_pod.is_uniform_bg, "inset border must ignore 1px dirty crop frame");
    assert_eq!(prof_pod.sides_matching_bg, 4);
    let (mode_pod, reason_pod) =
        classify_auto_matting_mode(&pod, &zero_ai, w, h, prof_pod);
    assert_eq!(mode_pod, MattingMode::SolidGraphic);
    assert_eq!(reason_pod, AutoModeReason::AutoSolidGraphic);

    // Case 2: E-commerce studio product photo on pure #FFFFFF with soft gray cast shadow + photographic shading
    let mut studio = vec![255u8; w * h * 4];
    let mut ai_studio = vec![0u8; w * h];
    for y in 0..h {
        for x in 0..w {
            let i = (y * w + x) * 4;
            let dx = (x as f32 - 64.0) / 28.0;
            let dy = (y as f32 - 58.0) / 30.0;
            if dx * dx + dy * dy <= 1.0 {
                // Continuous photographic 3D shading + micro-texture (grad in 8..30)
                let wave = ((x * 7 + y * 13) % 19) as f32 - 9.0;
                let r = (140.0 + 40.0 * dx + wave).clamp(0.0, 255.0) as u8;
                let g = (105.0 + 35.0 * dy - wave * 0.8).clamp(0.0, 255.0) as u8;
                let b = (95.0 + 30.0 * (dx + dy) + wave * 0.6).clamp(0.0, 255.0) as u8;
                studio[i..i + 4].copy_from_slice(&[r, g, b, 255]);
                ai_studio[y * w + x] = 255;
            } else {
                // Smooth low-chroma floor drop shadow right beneath product (y=82..106)
                let sx = (x as f32 - 64.0) / 36.0;
                let sy = (y as f32 - 94.0) / 12.0;
                let sd = (sx * sx + sy * sy).sqrt();
                if sd < 1.0 {
                    let shade = (255.0 - (1.0 - sd) * 58.0).round() as u8;
                    studio[i..i + 4].copy_from_slice(&[shade, shade, shade, 255]);
                }
            }
        }
    }
    let prof_studio = analyze_border_background(&studio, w, h);
    assert!(prof_studio.is_uniform_bg);
    let (mode_studio, reason_studio) =
        classify_auto_matting_mode(&studio, &ai_studio, w, h, prof_studio);
    assert_eq!(mode_studio, MattingMode::PhotoAi);
    assert_eq!(reason_studio, AutoModeReason::AutoPhotoStudioShadow);

    // Case 3: Studio portrait on white paper with lighting vignette & torso touching bottom edge
    let mut portrait = vec![0u8; w * h * 4];
    let mut ai_port = vec![0u8; w * h];
    for y in 0..h {
        for x in 0..w {
            let i = (y * w + x) * 4;
            let vign = (248.0 - 32.0 * (y as f32 / h as f32)).round() as u8;
            portrait[i..i + 4].copy_from_slice(&[vign, vign.saturating_sub(2), vign.saturating_sub(4), 255]);
            let in_torso = y >= 72 && (24..104).contains(&x);
            let in_head = ((x as f32 - 64.0).powi(2) + (y as f32 - 48.0).powi(2)) <= 22.0 * 22.0;
            if in_torso || in_head {
                let wave = ((x * 11 + y * 5) % 21) as u8;
                portrait[i..i + 4].copy_from_slice(&[170 + wave, 125 + wave, 100 + wave, 255]);
                ai_port[y * w + x] = 255;
            }
        }
    }
    let prof_port = analyze_border_background(&portrait, w, h);
    let (mode_port, _reason_port) =
        classify_auto_matting_mode(&portrait, &ai_port, w, h, prof_port);
    assert_eq!(mode_port, MattingMode::PhotoAi);
}

#[test]
fn protects_ai_uncertain_white_shoe_toe_and_shaded_sock_while_cutting_letter_counter() {
    let w = 96usize;
    let h = 96usize;
    let mut rgba = vec![255u8; w * h * 4];
    let mut coarse_ai = vec![255u8; w * h];

    // 1) Letter O (x=10..34, y=10..34): black ring enclosing white counter (x=16..28, y=16..28)
    //    with confident AI background (`mean_ai = 3`) -> MUST BE CUT (`0`).
    for y in 10..34 {
        for x in 10..34 {
            let inside = (16..28).contains(&x) && (16..28).contains(&y);
            let i = (y * w + x) * 4;
            if inside {
                coarse_ai[y * w + x] = 3;
            } else {
                rgba[i..i + 4].copy_from_slice(&[0, 0, 0, 255]);
            }
        }
    }

    // 2) White shoe toe cap (x=48..84, y=10..38): black outline enclosing white toe (x=54..78, y=16..32)
    //    where BiRefNet is uncertain (`mean_ai = 20`) -> MUST STAY OPAQUE (`255`).
    for y in 10..38 {
        for x in 48..84 {
            let inside = (54..78).contains(&x) && (16..32).contains(&y);
            let i = (y * w + x) * 4;
            if inside {
                coarse_ai[y * w + x] = 20;
            } else {
                rgba[i..i + 4].copy_from_slice(&[0, 0, 0, 255]);
            }
        }
    }

    // 3) Shaded white sock highlight (x=48..84, y=50..82): cool-gray shaded sock `[195,200,208]`
    //    with small pure-white specular highlight (x=60..70, y=60..66) even if AI says `1` -> MUST STAY OPAQUE (`255`).
    for y in 50..82 {
        for x in 48..84 {
            let i = (y * w + x) * 4;
            let outer_ring = !(52..80).contains(&x) || !(54..78).contains(&y);
            let highlight = (60..70).contains(&x) && (60..66).contains(&y);
            if outer_ring {
                rgba[i..i + 4].copy_from_slice(&[0, 0, 0, 255]);
            } else if highlight {
                rgba[i..i + 4].copy_from_slice(&[255, 255, 255, 255]);
                coarse_ai[y * w + x] = 1;
            } else {
                rgba[i..i + 4].copy_from_slice(&[195, 200, 208, 255]);
            }
        }
    }

    let profile = analyze_border_background(&rgba, w, h);
    let (_out_rgba, out_alpha) = run_solid_graphic_matte(
        &rgba,
        &coarse_ai,
        w,
        h,
        profile,
        SolidBgConfig {
            tolerance: 1.35,
            remove_all_interior_holes: false,
        },
    );
    assert_eq!(out_alpha[22 * w + 22], 0, "confident AI letter O counter must be cut");
    assert_eq!(out_alpha[24 * w + 66], 255, "uncertain AI white shoe toe cap must be preserved");
    assert_eq!(out_alpha[63 * w + 65], 255, "shaded white sock highlight must be preserved");
}

#[test]
fn nan_tolerance_defaults_to_balanced_and_dense_band_core_map_handles_intricate_grid() {
    // 1) Non-finite tolerance must fall back to Balanced (choke_steps == 0), NEVER Tight!
    let p_nan = super::preset_params(f32::NAN, 4.0);
    assert_eq!(p_nan.choke_steps, 0);
    assert!((p_nan.low_clip - 0.08).abs() < 1e-6);

    let p_inf = super::preset_params(f32::INFINITY, 4.0);
    assert_eq!(p_inf.choke_steps, 0);

    // 2) High-frequency pastel line grid covering >50% of pixels triggers BandCoreMap::Dense cleanly
    let w = 128usize;
    let h = 128usize;
    let mut rgba = vec![255u8; w * h * 4];
    let coarse_ai = vec![255u8; w * h];
    for y in 8..h - 8 {
        for x in 8..w - 8 {
            if (y % 8 < 2) || (x % 8 < 2) {
                let i = (y * w + x) * 4;
                rgba[i..i + 4].copy_from_slice(&[210, 170, 130, 255]);
            }
        }
    }
    let profile = analyze_border_background(&rgba, w, h);
    assert!(profile.is_uniform_bg);
    let (_out_rgba, out_alpha) = run_solid_graphic_matte(
        &rgba,
        &coarse_ai,
        w,
        h,
        profile,
        SolidBgConfig {
            tolerance: 1.35,
            remove_all_interior_holes: true,
        },
    );
    // Exterior white background & enclosed grid squares cut to 0; grid lines preserved opaque!
    assert_eq!(out_alpha[2 * w + 2], 0);
    assert_eq!(out_alpha[20 * w + 20], 0);
    assert!(out_alpha[16 * w + 20] >= 200, "intricate grid line must remain visible");
}

#[test]
fn ai_tone_shield_protects_dark_crow_on_black_bg_and_white_garment_on_white_bg_without_false_positives(
) {
    // Case 1: Black crow with charcoal feathers [48,48,48] & pure-black #000000 feather grooves
    // touching a #000000 background, plus high-contrast beige "A" text with inner counter outside AI.
    let w = 160usize;
    let h = 160usize;
    let mut rgba = vec![0u8; w * h * 4];
    for px in rgba.as_chunks_mut::<4>().0 {
        px[3] = 255;
    }
    let mut coarse_ai = vec![0u8; w * h];

    // Crow body (x=24..88, y=40..136): charcoal feathers with pure-black grooves touching outer BG
    for y in 40..136 {
        for x in 24..88 {
            coarse_ai[y * w + x] = 254;
            let i = (y * w + x) * 4;
            // Pure-black outer rim (x=24..27) & horizontal feather grooves every 12px + black beak block
            let is_black_groove = x < 28 || (y % 12 < 3) || (x > 74 && y < 60);
            if is_black_groove {
                rgba[i..i + 4].copy_from_slice(&[0, 0, 0, 255]);
            } else {
                rgba[i..i + 4].copy_from_slice(&[48, 48, 48, 255]);
            }
        }
    }
    // High-contrast beige ring ("O" letter) outside AI mask (x=110..146, y=30..66)
    for y in 30..66 {
        for x in 110..146 {
            let inside_hole = (118..138).contains(&x) && (38..58).contains(&y);
            if !inside_hole {
                let i = (y * w + x) * 4;
                rgba[i..i + 4].copy_from_slice(&[188, 176, 145, 255]);
            }
        }
    }

    let profile = analyze_border_background(&rgba, w, h);
    assert!(profile.is_uniform_bg);
    // Test under the harshest setting: Tight (1.8) + Remove all enclosed BG holes = true
    let (out_rgba, out_alpha) = run_solid_graphic_matte(
        &rgba,
        &coarse_ai,
        w,
        h,
        profile,
        SolidBgConfig {
            tolerance: 1.8,
            remove_all_interior_holes: true,
        },
    );
    assert_eq!(out_alpha[5 * w + 5], 0, "exterior black BG must be removed");
    assert_eq!(
        out_alpha[48 * w + 128],
        0,
        "enclosed letter counter outside AI must be cut when remove_all_interior_holes=true"
    );
    assert_eq!(
        out_alpha[33 * w + 128],
        255,
        "beige letter stroke outside AI must stay opaque"
    );
    assert_eq!(
        out_alpha[50 * w + 80],
        255,
        "pure-black crow beak touching black BG must be protected by AiToneShield"
    );
    assert_eq!(
        out_alpha[72 * w + 50],
        255,
        "pure-black internal feather groove must be protected even with remove_all_interior_holes=true"
    );
    assert_eq!(
        out_alpha[78 * w + 50],
        255,
        "dark charcoal feather must stay opaque (never erased by Color-to-Alpha)"
    );
    assert_eq!(
        &out_rgba[(78 * w + 50) * 4..(78 * w + 50) * 4 + 3],
        &[48, 48, 48],
        "dark charcoal feather RGB must stay untouched"
    );

    // Case 2: White shirt with soft shaded folds [210,212,216] touching pure #FFFFFF BG directly
    let mut w_rgba = vec![255u8; w * h * 4];
    let mut w_ai = vec![0u8; w * h];
    for y in 36..132 {
        for x in 36..124 {
            w_ai[y * w + x] = 254;
            let i = (y * w + x) * 4;
            // Pure-white outer shoulder touching #FFFFFF BG + soft shaded interior folds
            if (44..116).contains(&x) && (44..124).contains(&y) && (x % 16 < 10) {
                w_rgba[i..i + 4].copy_from_slice(&[210, 212, 216, 255]);
            }
        }
    }
    let w_profile = analyze_border_background(&w_rgba, w, h);
    let (_w_out_rgba, w_out_alpha) = run_solid_graphic_matte(
        &w_rgba,
        &w_ai,
        w,
        h,
        w_profile,
        SolidBgConfig {
            tolerance: 1.8,
            remove_all_interior_holes: true,
        },
    );
    assert_eq!(w_out_alpha[4 * w + 4], 0, "exterior white BG must be removed");
    assert_eq!(
        w_out_alpha[80 * w + 40],
        255,
        "pure-white shirt shoulder touching white BG must be protected by AiToneShield"
    );
    assert_eq!(
        w_out_alpha[80 * w + 80],
        255,
        "shaded white shirt interior must stay opaque"
    );

    // Case 3: Zero false positives on high-contrast black-outlined art with false-positive AI blob
    // in an open exterior white void (mirrors OOPS! duck head gap).
    let mut o_rgba = vec![235u8; w * h * 4];
    for px in o_rgba.as_chunks_mut::<4>().0 {
        px[3] = 255;
    }
    let mut o_ai = vec![0u8; w * h];
    for y in 24..136 {
        for x in 24..136 {
            o_ai[y * w + x] = 254; // AI falsely covers an open exterior white void too
        }
    }
    // Crisp black outline box only on the right half (x=80..124, y=40..120), leaving x=24..79 open white void
    for y in 40..120 {
        for x in 80..124 {
            let border = !(84..120).contains(&x) || !(44..116).contains(&y);
            let i = (y * w + x) * 4;
            if border {
                o_rgba[i..i + 4].copy_from_slice(&[0, 0, 0, 255]);
            } else {
                o_rgba[i..i + 4].copy_from_slice(&[92, 160, 74, 255]);
            }
        }
    }
    let o_profile = analyze_border_background(&o_rgba, w, h);
    let (_o_out_rgba, o_out_alpha) = run_solid_graphic_matte(
        &o_rgba,
        &o_ai,
        w,
        h,
        o_profile,
        SolidBgConfig {
            tolerance: 1.35,
            remove_all_interior_holes: false,
        },
    );
    assert_eq!(
        o_out_alpha[70 * w + 50],
        0,
        "open exterior white void with false-positive AI must still be cut to 0"
    );
    assert_eq!(o_out_alpha[70 * w + 100], 255, "subject interior must stay opaque");

    // Case 4: Neutral shaded-gray body touching a black-outlined green leaf containing a trapped
    // white hole (all under coarse_ai=254) -> AiToneShield must NOT cross the black outline/green
    // leaf into the trapped white hole when remove_all_interior_holes=true!
    let mut g_rgba = vec![255u8; w * h * 4];
    let mut g_ai = vec![0u8; w * h];
    for y in 20..140 {
        for x in 20..140 {
            g_ai[y * w + x] = 254;
        }
    }
    // Left half (x=24..72, y=30..130): neutral shaded-gray body [205,205,205] triggering AiToneShield
    for y in 30..130 {
        for x in 24..72 {
            let i = (y * w + x) * 4;
            g_rgba[i..i + 4].copy_from_slice(&[205, 205, 205, 255]);
        }
    }
    // Right half (x=76..136, y=30..130): black-outlined green leaf enclosing a trapped white hole (x=96..116, y=60..100)
    for y in 30..130 {
        for x in 76..136 {
            let i = (y * w + x) * 4;
            let outer_border = !(82..130).contains(&x) || !(36..124).contains(&y);
            let hole_border = (90..122).contains(&x) && (54..106).contains(&y);
            let in_hole = (96..116).contains(&x) && (60..100).contains(&y);
            if outer_border || (hole_border && !in_hole) {
                g_rgba[i..i + 4].copy_from_slice(&[0, 0, 0, 255]);
            } else if !in_hole {
                g_rgba[i..i + 4].copy_from_slice(&[92, 155, 78, 255]);
            }
        }
    }
    let g_profile = analyze_border_background(&g_rgba, w, h);
    let (_g_out_rgba, g_out_alpha) = run_solid_graphic_matte(
        &g_rgba,
        &g_ai,
        w,
        h,
        g_profile,
        SolidBgConfig {
            tolerance: 1.7,
            remove_all_interior_holes: true,
        },
    );
    assert_eq!(
        g_out_alpha[80 * w + 48],
        255,
        "neutral shaded-gray body must remain opaque"
    );
    assert_eq!(
        g_out_alpha[80 * w + 106],
        0,
        "trapped white hole inside black-outlined green leaf must still be cut when remove_all_interior_holes=true"
    );
}

#[test]
fn preserves_thin_botanical_stems_ray_overshoot_and_dark_bg_ink_crevices() {
    let w = 160usize;
    let h = 160usize;
    let mut rgba = vec![0u8; w * h * 4];
    for px in rgba.as_chunks_mut::<4>().0 {
        px[3] = 255;
    }
    let ai_zero = vec![0u8; w * h];

    // 1. Bright white daisy petal [250,250,250] directly touching a thin 3px-wide olive stem [68,58,50]
    for y in 20..50 {
        for x in 20..44 {
            let i = (y * w + x) * 4;
            rgba[i..i + 4].copy_from_slice(&[250, 250, 250, 255]);
        }
    }
    for y in 50..85 {
        for x in 30..33 {
            let i = (y * w + x) * 4;
            rgba[i..i + 4].copy_from_slice(&[68, 58, 50, 255]);
        }
    }

    // 2. Bright leaf body [144,135,126] adjacent to a darker leaf vein [63,53,44] (ray overshoot `t > 1.0`)
    for y in 20..44 {
        for x in 65..82 {
            let i = (y * w + x) * 4;
            if x >= 76 {
                rgba[i..i + 4].copy_from_slice(&[63, 53, 44, 255]);
            } else {
                rgba[i..i + 4].copy_from_slice(&[144, 135, 126, 255]);
            }
        }
    }

    // 3. Enclosed narrow 2px-wide black ink groove inside a brown flower / claw (`thick_norm < 0.77`)
    //    vs wide enclosed 20x20 black letter counter (`thick_norm >= 1.5`)
    for y in 95..125 {
        for x in 20..56 {
            let i = (y * w + x) * 4;
            let in_narrow_groove = (109..111).contains(&y) && (26..50).contains(&x);
            if !in_narrow_groove {
                rgba[i..i + 4].copy_from_slice(&[120, 68, 54, 255]);
            }
        }
    }
    for y in 90..136 {
        for x in 86..132 {
            let i = (y * w + x) * 4;
            let in_wide_counter = (100..126).contains(&y) && (96..122).contains(&x);
            if !in_wide_counter {
                rgba[i..i + 4].copy_from_slice(&[175, 165, 135, 255]);
            }
        }
    }

    let profile = analyze_border_background(&rgba, w, h);
    let (out_rgba_h0, out_alpha_h0) = run_solid_graphic_matte(
        &rgba,
        &ai_zero,
        w,
        h,
        profile,
        SolidBgConfig {
            tolerance: 1.35,
            remove_all_interior_holes: false,
        },
    );

    assert!(
        out_alpha_h0[70 * w + 31] >= 220,
        "thin 3px olive stem attached to white daisy must stay solid, got alpha={}",
        out_alpha_h0[70 * w + 31]
    );
    let leaf_i = (32 * w + 70) * 4;
    assert_eq!(
        out_alpha_h0[32 * w + 70],
        255,
        "bright leaf body next to darker vein must stay opaque (unclamped ray overshoot)"
    );
    assert!(
        out_rgba_h0[leaf_i] < 200,
        "bright leaf body must keep its olive RGB, not blow out to [255,255,255]: {:?}",
        &out_rgba_h0[leaf_i..leaf_i + 4]
    );
    assert_eq!(
        out_alpha_h0[110 * w + 38],
        255,
        "narrow enclosed black ink groove (holes=false, ai=0) must be preserved as ink"
    );
    assert_eq!(
        out_alpha_h0[113 * w + 109],
        0,
        "wide enclosed black letter counter must still be cut cleanly when holes=false"
    );

    // When user explicitly enables `remove_all_interior_holes`, even narrow enclosed grooves are cut
    let (_out_rgba_h1, out_alpha_h1) = run_solid_graphic_matte(
        &rgba,
        &ai_zero,
        w,
        h,
        profile,
        SolidBgConfig {
            tolerance: 1.35,
            remove_all_interior_holes: true,
        },
    );
    assert_eq!(
        out_alpha_h1[110 * w + 38],
        0,
        "explicit remove_all_interior_holes=true must still remove narrow enclosed black pockets"
    );
}

#[test]
fn hardens_ray_overshoot_wall_ramp_ai_shield_barrier_and_scale_invariant_crevices() {
    // 1) Faint 11.8% gray fringe [225,225,225] around [234,234,234] on #FFF under Strong
    //    must NOT be locked to alpha=255 by step-1 ray overshoot.
    {
        let w = 128usize;
        let h = 128usize;
        let mut rgba = vec![255u8; w * h * 4];
        let coarse_ai = vec![0u8; w * h];
        for y in 32..96 {
            for x in 32..96 {
                let rim = x == 32 || x == 95 || y == 32 || y == 95;
                let c = if rim { 225u8 } else { 234u8 };
                let i = (y * w + x) * 4;
                rgba[i..i + 4].copy_from_slice(&[c, c, c, 255]);
            }
        }
        let profile = analyze_border_background(&rgba, w, h);
        let (_out_rgba, out_alpha) = run_solid_graphic_matte(
            &rgba,
            &coarse_ai,
            w,
            h,
            profile,
            SolidBgConfig {
                tolerance: 1.35,
                remove_all_interior_holes: false,
            },
        );
        assert_eq!(
            out_alpha[64 * w + 32],
            0,
            "11.8% gray fringe [225] on #FFF under Strong must be erased, got {}",
            out_alpha[64 * w + 32]
        );
    }

    // 2) Saturated red 5px anti-aliased ramp on #FFF must unmix smoothly (never stall at nd=2)
    {
        let w = 128usize;
        let h = 128usize;
        let mut rgba = vec![255u8; w * h * 4];
        let mut coarse_ai = vec![0u8; w * h];
        let ramp = [204u8, 153, 102, 51, 0];
        for y in 24..104 {
            for x in 24..104 {
                let dist = (x - 24).min(103 - x).min(y - 24).min(103 - y);
                let gb = if dist < ramp.len() { ramp[dist] } else { 0 };
                let i = (y * w + x) * 4;
                rgba[i..i + 4].copy_from_slice(&[255, gb, gb, 255]);
                coarse_ai[y * w + x] = 255;
            }
        }
        let profile = analyze_border_background(&rgba, w, h);
        let (out_rgba, out_alpha) = run_solid_graphic_matte(
            &rgba,
            &coarse_ai,
            w,
            h,
            profile,
            SolidBgConfig {
                tolerance: 1.35,
                remove_all_interior_holes: false,
            },
        );
        // nd=3 (`[255,102,102]`, 60% red) must be unmixed to pure red `[255,0,0]` with alpha < 200
        let nd3 = 64 * w + 26;
        assert!(
            out_alpha[nd3] < 200,
            "60% saturated red ramp at nd=3 must NOT lock to opaque 255, got {}",
            out_alpha[nd3]
        );
        assert!(
            out_rgba[nd3 * 4 + 1] <= 8 && out_rgba[nd3 * 4 + 2] <= 8,
            "nd=3 ramp pixel must defringe to pure red, got {:?}",
            &out_rgba[nd3 * 4..nd3 * 4 + 4]
        );
    }

    // 3) AiToneShield protects same-hue colored subject on colored BG & never jumps black outline
    {
        let w = 256usize;
        let h = 256usize;
        let mut rgba = vec![0u8; w * h * 4];
        let mut coarse_ai = vec![0u8; w * h];
        for y in 0..h {
            for x in 0..w {
                let i = (y * w + x) * 4;
                rgba[i..i + 4].copy_from_slice(&[25, 85, 195, 255]);
                if (64..192).contains(&x) && (64..192).contains(&y) {
                    coarse_ai[y * w + x] = 255;
                    if x < 128 {
                        rgba[i..i + 4].copy_from_slice(&[27, 88, 198, 255]);
                    } else {
                        rgba[i..i + 4].copy_from_slice(&[60, 125, 230, 255]);
                    }
                }
            }
        }
        let profile = analyze_border_background(&rgba, w, h);
        let (_out_rgba, out_alpha) = run_solid_graphic_matte(
            &rgba,
            &coarse_ai,
            w,
            h,
            profile,
            SolidBgConfig {
                tolerance: 1.35,
                remove_all_interior_holes: false,
            },
        );
        assert_eq!(out_alpha[10 * w + 10], 0, "colored exterior BG must be removed");
        assert_eq!(
            out_alpha[128 * w + 96],
            255,
            "same-hue blue subject close to blue BG must be protected by AiToneShield"
        );
    }

    // 4) AiToneShield barrier dilation NEVER jumps a 10px black outline at 2K into trapped white hole
    {
        let w = 1024usize;
        let h = 1024usize;
        let mut rgba = vec![255u8; w * h * 4];
        let mut coarse_ai = vec![0u8; w * h];
        for y in 200..800 {
            for x in 200..800 {
                coarse_ai[y * w + x] = 255;
            }
        }
        for y in 250..750 {
            for x in 225..450 {
                let i = (y * w + x) * 4;
                rgba[i..i + 4].copy_from_slice(&[205, 205, 205, 255]);
            }
            for x in 452..700 {
                let i = (y * w + x) * 4;
                let in_hole = (467..500).contains(&x) && (400..600).contains(&y);
                let on_border = !(460..692).contains(&x)
                    || !(258..742).contains(&y)
                    || ((462..505).contains(&x) && (395..605).contains(&y) && !in_hole);
                if on_border {
                    rgba[i..i + 4].copy_from_slice(&[0, 0, 0, 255]);
                } else if !in_hole {
                    rgba[i..i + 4].copy_from_slice(&[92, 155, 78, 255]);
                }
            }
        }
        let profile = analyze_border_background(&rgba, w, h);
        let (_out_rgba, out_alpha) = run_solid_graphic_matte(
            &rgba,
            &coarse_ai,
            w,
            h,
            profile,
            SolidBgConfig {
                tolerance: 1.7,
                remove_all_interior_holes: true,
            },
        );
        assert_eq!(out_alpha[500 * w + 350], 255, "gray body must stay protected");
        assert_eq!(
            out_alpha[500 * w + 480],
            0,
            "trapped white hole across black outline must be cut when holes=ON"
        );
    }

    // 5) Scale-invariant dark-BG counter vs ink-groove guard across 1x (1024x256, scale=1) and 2x (2048x512, scale=2)
    for &(w, h, s) in &[(1024usize, 256usize, 1usize), (2048usize, 512usize, 2usize)] {
        let mut rgba = vec![0u8; w * h * 4];
        for px in rgba.as_chunks_mut::<4>().0 {
            px[3] = 255;
        }
        let coarse_ai = vec![0u8; w * h];
        // Compact 4*s x 4*s letter counter (must CUT at both 1x and 2x)
        let pad = 12 * s;
        let sq = 4 * s;
        for y in (40 * s)..(40 * s + sq + pad * 2) {
            for x in (40 * s)..(40 * s + sq + pad * 2) {
                let in_hole = (40 * s + pad..40 * s + pad + sq).contains(&x)
                    && (40 * s + pad..40 * s + pad + sq).contains(&y);
                if !in_hole {
                    let i = (y * w + x) * 4;
                    rgba[i..i + 4].copy_from_slice(&[190, 180, 150, 255]);
                }
            }
        }
        // Elongated 2*s x 24*s ink groove (must KEEP at both 1x and 2x)
        for y in (120 * s)..(150 * s) {
            for x in (40 * s)..(100 * s) {
                let in_groove =
                    (134 * s..136 * s).contains(&y) && (50 * s..74 * s).contains(&x);
                if !in_groove {
                    let i = (y * w + x) * 4;
                    rgba[i..i + 4].copy_from_slice(&[140, 80, 60, 255]);
                }
            }
        }
        let profile = analyze_border_background(&rgba, w, h);
        let (_out_rgba, out_alpha) = run_solid_graphic_matte(
            &rgba,
            &coarse_ai,
            w,
            h,
            profile,
            SolidBgConfig {
                tolerance: 1.35,
                remove_all_interior_holes: false,
            },
        );
        let cx = 40 * s + pad + sq / 2;
        let cy = 40 * s + pad + sq / 2;
        assert_eq!(
            out_alpha[cy * w + cx],
            0,
            "compact 4x4*scale letter counter must cut at scale={s}"
        );
        assert_eq!(
            out_alpha[(135 * s) * w + (62 * s)],
            255,
            "narrow 2x24*scale ink groove must stay sealed at scale={s}"
        );
    }
}

#[test]
fn u4_symmetric_radial_vignette_removes_outer_ring_and_enclosed_hole_end_to_end() {
    use crate::pipeline::run_pipeline_in_place;
    use crate::trimap_band::decompress_mask_lz4_bounded;

    let w = 256usize;
    let h = 256usize;
    let mut rgba = vec![255u8; w * h * 4];
    let mut coarse = vec![0.0f32; w * h];
    for y in 0..h {
        let yn = 2.0 * y as f32 / (h - 1) as f32 - 1.0;
        for x in 0..w {
            let xn = 2.0 * x as f32 / (w - 1) as f32 - 1.0;
            // Radially symmetric softbox vignette: [250 center -> 200 corners]
            // All 4 perimeter sides have identical median -> tests variance-reduction upgrade!
            let bg_v = (250.0 - 25.0 * (xn * xn + yn * yn)).round().clamp(0.0, 255.0) as u8;
            let i = (y * w + x) * 4;
            rgba[i..i + 4].copy_from_slice(&[bg_v, bg_v, bg_v, 255]);

            let dx = x as f32 - 128.0;
            let dy = y as f32 - 128.0;
            let d = (dx * dx + dy * dy).sqrt();
            if (36.0..=74.0).contains(&d) {
                let c = if d >= 66.0 || d <= 42.0 {
                    [12, 16, 24, 255]
                } else {
                    [245, 165, 20, 255]
                };
                rgba[i..i + 4].copy_from_slice(&c);
            }
            if d <= 70.0 && d > 36.0 {
                coarse[y * w + x] = 1.0;
            }
            // Small blue diamond outside AI mask
            if (x as f32 - 204.0).abs() + (y as f32 - 52.0).abs() <= 12.0 {
                rgba[i..i + 4].copy_from_slice(&[20, 140, 235, 255]);
            }
        }
    }

    let res = run_pipeline_in_place(
        rgba,
        w as u32,
        h as u32,
        &coarse,
        w as u32,
        h as u32,
        128,
        MattingMode::SolidGraphic,
        SolidBgConfig {
            tolerance: 1.0,
            remove_all_interior_holes: false,
        },
    )
    .expect("vignette pipeline must succeed");
    let alpha = decompress_mask_lz4_bounded(&res.mask_lz4, w * h).expect("lz4 mask");

    assert_eq!(
        res.resolved_matting_mode,
        MattingMode::SolidGraphic.to_resolved_code()
    );
    // Bright studio center just outside the ring (d = 80, bg ~ 240) must be cleanly cut (no white ring!)
    assert_eq!(
        alpha[128 * w + 208],
        0,
        "bright vignette ring right outside subject must be removed by StudioBgField"
    );
    // Enclosed center hole (bg = 250, coarse_alpha = 0) must ALSO be cut using StudioBgField!
    assert_eq!(
        alpha[128 * w + 128],
        0,
        "enclosed center hole on vignetted studio backdrop must be removed by StudioBgField"
    );
    // Orange ring body & AI-missed blue diamond must remain solid!
    assert_eq!(alpha[128 * w + 182], 255, "orange ring must remain opaque");
    assert_eq!(
        alpha[52 * w + 204],
        255,
        "AI-missed blue diamond must remain opaque"
    );
}

#[test]
fn m1_three_color_simplex_eliminates_vivid_orange_cyan_halo_and_guards_collinearity() {
    // 1. Direct Wolfram-verified exact identity check:
    //    B=[255,255,255], F1=[255,220,0], F2=[10,10,10], a1=0.35, a2=0.35 -> a_tot=0.70, F=[132.5,115,5]
    let b = [255.0f32, 255.0, 255.0];
    let f1 = [255.0f32, 220.0, 0.0];
    let f2 = [10.0f32, 10.0, 10.0];
    let s = [
        0.35 * f1[0] + 0.35 * f2[0] + 0.30 * b[0],
        0.35 * f1[1] + 0.35 * f2[1] + 0.30 * b[1],
        0.35 * f1[2] + 0.35 * f2[2] + 0.30 * b[2],
    ];
    let (a_tot, f_mix, res_sq) =
        narrow_band::solve_three_color_simplex(s, b, f1, f2).expect("non-collinear triple junction");
    assert!((a_tot - 0.70).abs() < 1e-4, "expected a_tot=0.70, got {a_tot}");
    assert!(res_sq < 1e-4, "expected near-zero residual, got {res_sq}");
    assert!(
        (i32::from(f_mix[0]) - 133).abs() <= 1
            && (i32::from(f_mix[1]) - 115).abs() <= 1
            && (i32::from(f_mix[2]) - 5).abs() <= 1,
        "expected F_mix near [133,115,5], got {f_mix:?}"
    );

    // 2. Collinearity guard: F2 lies on segment B -> F1 => det(G) == 0 => None (no NaN/Inf!)
    let f_col = [127.5f32, 127.5, 127.5];
    assert!(
        narrow_band::solve_three_color_simplex([180.0, 180.0, 180.0], b, f2, f_col).is_none(),
        "collinear 3-color triple must return None instead of dividing by zero"
    );

    // 3. Full end-to-end Anh[00] vivid-orange POD triple junction (B=[248,159,42], tan=[150,128,92],
    //    dark outline=[38,34,28]): anti-aliased triple-junction rim MUST NOT explode into cyan!
    let w = 96usize;
    let h = 96usize;
    let bg = [248u8, 159, 42];
    let tan = [150u8, 128, 92];
    let dark = [38u8, 34, 28];
    let mut rgba = vec![0u8; w * h * 4];
    for px in rgba.as_chunks_mut::<4>().0 {
        px[0] = bg[0];
        px[1] = bg[1];
        px[2] = bg[2];
        px[3] = 255;
    }
    let mut coarse_ai = vec![0u8; w * h];

    // Upper half of letter block: tan fill [150,128,92]; lower half: dark outline [38,34,28]
    // Right edge x=64..66: 2px triple-junction blend of 35% tan + 35% dark + 30% orange BG!
    for y in 20..76 {
        for x in 24..64 {
            let i = (y * w + x) * 4;
            let c = if y < 48 { tan } else { dark };
            rgba[i..i + 4].copy_from_slice(&[c[0], c[1], c[2], 255]);
            coarse_ai[y * w + x] = 255;
        }
        // Triple junction column right outside the tan/dark join (x=64)
        let tri = [
            (0.35 * f32::from(tan[0]) + 0.35 * f32::from(dark[0]) + 0.30 * f32::from(bg[0])).round()
                as u8,
            (0.35 * f32::from(tan[1]) + 0.35 * f32::from(dark[1]) + 0.30 * f32::from(bg[1])).round()
                as u8,
            (0.35 * f32::from(tan[2]) + 0.35 * f32::from(dark[2]) + 0.30 * f32::from(bg[2])).round()
                as u8,
        ];
        for x in 64..66 {
            let i = (y * w + x) * 4;
            rgba[i..i + 4].copy_from_slice(&[tri[0], tri[1], tri[2], 255]);
            coarse_ai[y * w + x] = 180;
        }
    }

    let profile = analyze_border_background(&rgba, w, h);
    assert!(profile.is_uniform_bg);
    let (out_rgba, out_alpha) = run_solid_graphic_matte(
        &rgba,
        &coarse_ai,
        w,
        h,
        profile,
        SolidBgConfig {
            tolerance: 1.35,
            remove_all_interior_holes: false,
        },
    );

    // Check junction pixels around y=46..50, x=64..66: zero cyan crust (`B <= R + 10`, `B <= 110`)!
    for y in 46..50 {
        for x in 64..66 {
            let idx = y * w + x;
            let a = out_alpha[idx];
            if a > 0 {
                let px = &out_rgba[idx * 4..idx * 4 + 4];
                assert!(
                    px[2] <= px[0].saturating_add(10) && px[2] <= 115,
                    "Vivid orange triple junction at ({x},{y}) produced cyan halo crust: {px:?}"
                );
            }
        }
    }
    assert_eq!(out_alpha[4 * w + 4], 0);
    assert_eq!(out_alpha[34 * w + 40], 255);
    assert_eq!(out_alpha[60 * w + 40], 255);
}

#[test]
fn m2_topological_partial_ai_hole_rescue_cuts_blurred_pocket_while_protecting_hair_and_toe() {
    // Reproduces Anh[02] LAVISH SALON dark-teal backdrop [35,43,45]:
    // 1) Frame pocket with blurred 1024px AI rim (`mean_ai ~ 140`, `zero_ai_ratio ~ 0.45`, thin wall=6px) -> CUT
    // 2) Interior dark-teal hair shadow (`mean_ai = 254`, `zero_ai_ratio = 0.0`) -> KEEP
    // 3) Uncertain toe/highlight (`mean_ai = 24`, `zero_ai_ratio = 0.0`) -> KEEP
    let w = 128usize;
    let h = 128usize;
    let bg = [35u8, 43, 45];
    let mut rgba = vec![0u8; w * h * 4];
    for px in rgba.as_chunks_mut::<4>().0 {
        px[0] = bg[0];
        px[1] = bg[1];
        px[2] = bg[2];
        px[3] = 255;
    }
    let mut coarse_ai = vec![0u8; w * h];

    // 1) Left gold frame (x=12..54, y=20..76) enclosing dark-teal pocket (x=18..48, y=26..70)
    //    Outer 4px rim of pocket has blurred AI = 240, inner core has AI = 0 (mean_ai ~ 135, z10 ~ 0.43!)
    for y in 20..76 {
        for x in 12..54 {
            let in_pocket = (18..48).contains(&x) && (26..70).contains(&y);
            let in_zero_core = (23..43).contains(&x) && (32..64).contains(&y);
            let i = (y * w + x) * 4;
            if in_pocket {
                coarse_ai[y * w + x] = if in_zero_core { 0 } else { 240 };
            } else {
                rgba[i..i + 4].copy_from_slice(&[218, 195, 130, 255]);
                coarse_ai[y * w + x] = 255;
            }
        }
    }

    // 2) Right portrait block (x=66..118, y=16..112) with sealed dark hair shadow (x=82..102, y=28..56, AI=254)
    //    and uncertain AI pocket (x=82..102, y=72..96, AI=24 everywhere -> zero_ai_ratio = 0.0)
    for y in 16..112 {
        for x in 66..118 {
            let in_hair = (82..102).contains(&x) && (28..56).contains(&y);
            let in_uncertain = (82..102).contains(&x) && (72..96).contains(&y);
            let i = (y * w + x) * 4;
            if in_hair {
                coarse_ai[y * w + x] = 254;
            } else if in_uncertain {
                coarse_ai[y * w + x] = 24;
            } else {
                rgba[i..i + 4].copy_from_slice(&[190, 120, 105, 255]);
                coarse_ai[y * w + x] = 255;
            }
        }
    }

    let profile = analyze_border_background(&rgba, w, h);
    let (_out_rgba, out_alpha) = run_solid_graphic_matte(
        &rgba,
        &coarse_ai,
        w,
        h,
        profile,
        SolidBgConfig {
            tolerance: 1.35,
            remove_all_interior_holes: false,
        },
    );

    assert_eq!(
        out_alpha[48 * w + 33],
        0,
        "Blurred-rim partial-AI frame pocket must be rescued and cut by M2 topological classifier"
    );
    assert_eq!(
        out_alpha[42 * w + 92],
        255,
        "Deep interior hair shadow (AI=254, zero_ai=0) must stay opaque"
    );
    assert_eq!(
        out_alpha[84 * w + 92],
        255,
        "Uncertain AI=24 pocket (zero_ai=0) must stay opaque"
    );
}

#[test]
fn m4_auto_classifier_routes_digital_watercolor_and_smooth_vignette_patch_but_keeps_vignette_portrait_in_photo_ai(
) {
    let w = 128usize;
    let h = 128usize;

    // 1. Soft-shaded illustration / watercolor on pure digital #FFFFFF (fg_flat ~ 0.35, zero drop shadow)
    let mut wc = vec![255u8; w * h * 4];
    let mut wc_ai = vec![0u8; w * h];
    for y in 24..104 {
        for x in 24..104 {
            let dx = (x as f32 - 64.0) / 36.0;
            let dy = (y as f32 - 64.0) / 36.0;
            if dx * dx + dy * dy <= 1.0 {
                // Continuous soft gradient shading (grad ~ 10..18, fails flat_ratio >= 0.56!)
                let r = (155.0 + 45.0 * (x as f32 * 0.25).sin() + 18.0 * dx).clamp(0.0, 255.0) as u8;
                let g = (110.0 + 40.0 * (y as f32 * 0.23).cos() + 15.0 * dy).clamp(0.0, 255.0) as u8;
                let b = (90.0 + 35.0 * ((x + y) as f32 * 0.2).sin()).clamp(0.0, 255.0) as u8;
                let i = (y * w + x) * 4;
                wc[i..i + 4].copy_from_slice(&[r, g, b, 255]);
                wc_ai[y * w + x] = 255;
            }
        }
    }
    let wc_prof = analyze_border_background(&wc, w, h);
    let (wc_mode, _) = classify_auto_matting_mode_with_field(&wc, &wc_ai, w, h, wc_prof, None);
    assert_eq!(
        wc_mode,
        MattingMode::SolidGraphic,
        "Soft-shaded illustration/watercolor on pure digital #FFFFFF must route to SolidGraphic"
    );

    // 2. Embroidered badge/patch on smooth vignette studio paper (sdiff > 14, flat graphic interior)
    let mut patch = vec![0u8; w * h * 4];
    let mut patch_ai = vec![0u8; w * h];
    for y in 0..h {
        let yn = 2.0 * y as f32 / (h - 1) as f32 - 1.0;
        for x in 0..w {
            let xn = 2.0 * x as f32 / (w - 1) as f32 - 1.0;
            // Smooth studio lighting falloff (top=246, bottom=220 -> sdiff=26 > 14!)
            let bg_v = (234.0 - 12.0 * yn - 8.0 * (xn * xn + yn * yn)).clamp(0.0, 255.0) as u8;
            let i = (y * w + x) * 4;
            if (32..96).contains(&x) && (32..96).contains(&y) {
                let border = !(38..90).contains(&x) || !(38..90).contains(&y);
                let c = if border { [22, 42, 78] } else { [215, 165, 45] };
                patch[i..i + 4].copy_from_slice(&[c[0], c[1], c[2], 255]);
                patch_ai[y * w + x] = 255;
            } else {
                patch[i..i + 4].copy_from_slice(&[bg_v, bg_v, bg_v, 255]);
            }
        }
    }
    let patch_prof = analyze_border_background(&patch, w, h);
    let patch_fit = fit_smooth_studio_bg_field(&patch, &patch_ai, w, h, patch_prof);
    assert!(patch_fit.is_some(), "smooth vignette patch backdrop must fit StudioBgField");
    let (patch_mode, _) =
        classify_auto_matting_mode_with_field(&patch, &patch_ai, w, h, patch_prof, patch_fit.as_ref());
    assert_eq!(
        patch_mode,
        MattingMode::SolidGraphic,
        "Sharp graphic badge on smooth vignette studio backdrop must route to SolidGraphic"
    );

    // 3. Soft-shaded studio portrait on the SAME vignette paper MUST stay in PhotoAi!
    let mut port = vec![0u8; w * h * 4];
    let mut port_ai = vec![0u8; w * h];
    for y in 0..h {
        let yn = 2.0 * y as f32 / (h - 1) as f32 - 1.0;
        for x in 0..w {
            let xn = 2.0 * x as f32 / (w - 1) as f32 - 1.0;
            let bg_v = (234.0 - 12.0 * yn - 8.0 * (xn * xn + yn * yn)).clamp(0.0, 255.0) as u8;
            let i = (y * w + x) * 4;
            if (32..96).contains(&x) && (32..96).contains(&y) {
                let wave = ((x * 7 + y * 11) % 21) as u8;
                port[i..i + 4].copy_from_slice(&[170 + wave, 125 + wave, 100 + wave, 255]);
                port_ai[y * w + x] = 255;
            } else {
                port[i..i + 4].copy_from_slice(&[bg_v, bg_v, bg_v, 255]);
            }
        }
    }
    let port_prof = analyze_border_background(&port, w, h);
    let port_fit = fit_smooth_studio_bg_field(&port, &port_ai, w, h, port_prof);
    let (port_mode, _) =
        classify_auto_matting_mode_with_field(&port, &port_ai, w, h, port_prof, port_fit.as_ref());
    assert_eq!(
        port_mode,
        MattingMode::PhotoAi,
        "Soft-shaded studio portrait on vignette paper must stay in PhotoAi"
    );

    // 4. Physical patch/product on vignette paper WITH a dark 3D contact shadow ring MUST stay in PhotoAi!
    let mut patch_sh = patch.clone();
    for y in 0..h {
        for x in 0..w {
            let outside_patch = !(32..96).contains(&x) || !(32..96).contains(&y);
            let in_contact_ring = (27..101).contains(&x) && (27..101).contains(&y) && outside_patch;
            if in_contact_ring {
                let i = (y * w + x) * 4;
                patch_sh[i] = patch_sh[i].saturating_sub(28);
                patch_sh[i + 1] = patch_sh[i + 1].saturating_sub(28);
                patch_sh[i + 2] = patch_sh[i + 2].saturating_sub(28);
            }
        }
    }
    let patch_sh_prof = analyze_border_background(&patch_sh, w, h);
    let patch_sh_fit = fit_smooth_studio_bg_field(&patch_sh, &patch_ai, w, h, patch_sh_prof);
    let (patch_sh_mode, _) = classify_auto_matting_mode_with_field(
        &patch_sh,
        &patch_ai,
        w,
        h,
        patch_sh_prof,
        patch_sh_fit.as_ref(),
    );
    assert_eq!(
        patch_sh_mode,
        MattingMode::PhotoAi,
        "Physical studio patch with dark 3D contact shadow ring must stay in PhotoAi"
    );
}

#[test]
fn m3_checkerboard_strips_non_integer_period_cuts_enclosed_holes_keeps_solid_white_and_rejects_stripes() {
    let w = 256usize;
    let h = 256usize;
    let period = 40.98f64; // non-integer period (tile = 20.49 px, matching real Anh[15] NURSE)
    let half_p = 0.5 * period;
    let phi_x = 7.3f64;
    let phi_y = 13.7f64;
    let b1 = [204u8, 204, 204];
    let b2 = [254u8, 254, 254];

    let mut rgba = vec![0u8; w * h * 4];
    let mut coarse_ai = vec![0u8; w * h];

    for y in 0..h {
        let uy = ((y as f64 - phi_y) / half_p).rem_euclid(2.0);
        for x in 0..w {
            let ux = ((x as f64 - phi_x) / half_p).rem_euclid(2.0);
            let is_b1 = (ux >= 1.0) ^ (uy >= 1.0);
            let c = if is_b1 { b1 } else { b2 };
            let i = (y * w + x) * 4;
            rgba[i..i + 4].copy_from_slice(&[c[0], c[1], c[2], 255]);
        }
    }

    // Occlude 35% of left border with pink artwork to verify masked autocorrelation resilience
    for y in 40..130 {
        for x in 0..18 {
            let i = (y * w + x) * 4;
            rgba[i..i + 4].copy_from_slice(&[225, 95, 145, 255]);
            coarse_ai[y * w + x] = 255;
        }
    }

    // Draw dark-outlined ring (x=50..130, y=50..130) enclosing a REAL checkerboard pocket (64..116)
    // Even if AI wrongly marks the enclosed pocket as alpha=255, M3 dual-phase must cut it!
    for y in 50..130 {
        for x in 50..130 {
            let inside_hole = (64..116).contains(&x) && (64..116).contains(&y);
            coarse_ai[y * w + x] = 255;
            if !inside_hole {
                let i = (y * w + x) * 4;
                rgba[i..i + 4].copy_from_slice(&[25, 28, 35, 255]);
            }
        }
    }

    // Draw dark-outlined badge (x=150..220, y=140..210) enclosing SOLID WHITE artwork [254,254,254]
    // Single-tone white interior MUST stay 100% opaque (not cut as a checkerboard hole!)
    for y in 140..210 {
        for x in 150..220 {
            let inside_white = (162..208).contains(&x) && (152..198).contains(&y);
            coarse_ai[y * w + x] = 255;
            let i = (y * w + x) * 4;
            if inside_white {
                rgba[i..i + 4].copy_from_slice(&[254, 254, 254, 255]);
            } else {
                rgba[i..i + 4].copy_from_slice(&[195, 45, 85, 255]);
            }
        }
    }

    let profile = analyze_border_background(&rgba, w, h);
    assert!(!profile.is_uniform_bg, "checkerboard border must not trigger flat uniform_bg");
    let fit = fit_checkerboard_bg_field(&rgba, w, h, profile)
        .expect("M3 must detect 40.98px fake PNG checkerboard even with 35% occluded left border");
    assert!(fit.field.is_checkerboard());

    // Auto-classifier must immediately route detected checkerboard to SolidGraphic
    let (auto_mode, _) =
        classify_auto_matting_mode_with_field(&rgba, &coarse_ai, w, h, profile, Some(&fit));
    assert_eq!(auto_mode, MattingMode::SolidGraphic);

    let mut work = rgba.clone();
    let alpha = run_solid_graphic_matte_with_field_in_place(
        &mut work,
        &coarse_ai,
        w,
        h,
        profile,
        Some(&fit.field),
        SolidBgConfig {
            tolerance: 1.35,
            remove_all_interior_holes: false,
        },
    );

    // Exterior checkerboard tiles (both dark and light) must be 100% removed
    assert_eq!(alpha[10 * w + 10], 0, "exterior checkerboard corner must be cut");
    assert_eq!(alpha[10 * w + 32], 0, "adjacent exterior checkerboard tile must be cut");
    // Enclosed dual-phase checkerboard pocket must be cut even though coarse_ai == 255!
    assert_eq!(
        alpha[90 * w + 90],
        0,
        "enclosed dual-phase checkerboard pocket must be cut despite coarse_ai=255"
    );
    // Dark outline and pink badge must remain opaque
    assert_eq!(alpha[56 * w + 90], 255, "ring outline must stay opaque");
    assert_eq!(alpha[146 * w + 185], 255, "pink badge outline must stay opaque");
    // Single-tone solid white interior inside pink badge MUST stay 100% opaque!
    assert_eq!(
        alpha[175 * w + 185],
        255,
        "solid single-tone white artwork interior must NOT be cut by checkerboard hole detector"
    );

    // Negative test 1: 1D vertical stripes (no Y periodicity) MUST be rejected by M3!
    let mut stripes = vec![0u8; w * h * 4];
    for y in 0..h {
        for x in 0..w {
            let c = if (x / 16) % 2 == 0 { b1 } else { b2 };
            let i = (y * w + x) * 4;
            stripes[i..i + 4].copy_from_slice(&[c[0], c[1], c[2], 255]);
        }
    }
    let stripe_prof = analyze_border_background(&stripes, w, h);
    assert!(
        fit_checkerboard_bg_field(&stripes, w, h, stripe_prof).is_none(),
        "1D stripes must never trigger M3 checkerboard"
    );

    // Negative test 2: pure solid white MUST be rejected by M3!
    let solid_white = vec![255u8; w * h * 4];
    let solid_prof = analyze_border_background(&solid_white, w, h);
    assert!(
        fit_checkerboard_bg_field(&solid_white, w, h, solid_prof).is_none(),
        "pure solid white must never trigger M3 checkerboard"
    );

    // Phase-slipped AI-generated checkerboard (180-deg Y parity flip at y=120 + 4-way corner ringing)
    let mut slipped = vec![0u8; w * h * 4];
    let mut slipped_ai = vec![0u8; w * h];
    let sb1 = [178u8, 178, 178];
    let sb2 = [225u8, 225, 225];
    let st = 12usize;
    for y in 0..h {
        let row_tile = if y < 120 { y / st } else { (y / st) + 1 }; // true double-tile AI phase slip!
        for x in 0..w {
            let is_b1 = ((x / st) ^ row_tile) & 1 == 0;
            let mut c = if is_b1 { sb1 } else { sb2 };
            // Inject 4-way corner bicubic overshoot (+10 luma -> [235,235,235])
            if x % st == st - 1 && y % st == st - 1 && !is_b1 {
                c = [235, 235, 235];
            }
            let i = (y * w + x) * 4;
            slipped[i..i + 4].copy_from_slice(&[c[0], c[1], c[2], 255]);
        }
    }
    // Enclose a dual-phase checkerboard pocket (60..140, 60..140) inside dark outline with AI=255
    for y in 52..148 {
        for x in 52..148 {
            slipped_ai[y * w + x] = 255;
            if !(60..140).contains(&x) || !(60..140).contains(&y) {
                let i = (y * w + x) * 4;
                slipped[i..i + 4].copy_from_slice(&[28, 30, 34, 255]);
            }
        }
    }
    let sl_prof = analyze_border_background(&slipped, w, h);
    let sl_fit = fit_checkerboard_bg_field(&slipped, w, h, sl_prof)
        .expect("M3 must detect AI phase-slipped checkerboard via 2D orth/diag autocorrelation");
    assert!(sl_fit.field.is_unphased_checkerboard());
    let sl_eff_prof = BorderBgProfile {
        is_uniform_bg: true,
        bg_rgb: sl_fit.field.mean_rgb(),
        p90_inlier: sl_fit.residual_p90,
        p95_inlier: sl_fit.residual_p99,
        p99_inlier: sl_fit.residual_p99,
        ch_noise_p99: sl_fit.ch_noise_p99,
        border_chroma_p99: sl_fit.border_chroma_p99,
        ..sl_prof
    };
    let mut sl_work = slipped.clone();
    let sl_alpha = run_solid_graphic_matte_with_field_in_place(
        &mut sl_work,
        &slipped_ai,
        w,
        h,
        sl_eff_prof,
        Some(&sl_fit.field),
        SolidBgConfig {
            tolerance: 1.35,
            remove_all_interior_holes: false,
        },
    );
    // Exterior corner overshoot pixel [235,235,235] at (23, 11) MUST be cleanly cut!
    assert_eq!(sl_alpha[11 * w + 23], 0, "checkerboard corner ringing pixel must be cut");
    // Enclosed dual-tile pocket inside dark outline MUST be cut despite AI=255 and phase slip!
    assert_eq!(sl_alpha[100 * w + 100], 0, "enclosed phase-slipped checkerboard pocket must be cut");
    assert_eq!(sl_alpha[56 * w + 100], 255, "dark enclosing outline must stay opaque");
}

#[test]
fn m7_beer_lambert_watercolor_wash_on_cream_paper_preserves_pigment_and_skips_white_highlights() {
    let w = 128usize;
    let h = 128usize;
    let paper = [250u8, 242, 222]; // vintage cream paper (Anh[05] archetype)
    let w_lin = [
        color_space::srgb_u8_to_linear(paper[0]),
        color_space::srgb_u8_to_linear(paper[1]),
        color_space::srgb_u8_to_linear(paper[2]),
    ];
    let k = [0.15f32, 0.90, 2.40]; // golden ochre watercolor wash

    let mut rgba = vec![0u8; w * h * 4];
    let mut coarse_ai = vec![0u8; w * h];
    for y in 0..h {
        for x in 0..w {
            let i = (y * w + x) * 4;
            let dx = x as f32 - 64.0;
            let dy = y as f32 - 64.0;
            let r = (dx * dx + dy * dy).sqrt();
            if r <= 28.0 {
                // Solid deep ochre watercolor core (t = 1.0)
                let c = [
                    color_space::linear_to_srgb_255((-k[0]).exp() * w_lin[0]).round() as u8,
                    color_space::linear_to_srgb_255((-k[1]).exp() * w_lin[1]).round() as u8,
                    color_space::linear_to_srgb_255((-k[2]).exp() * w_lin[2]).round() as u8,
                ];
                rgba[i..i + 4].copy_from_slice(&[c[0], c[1], c[2], 255]);
                coarse_ai[y * w + x] = 255;
            } else if r <= 34.0 {
                // Continuous 6px Beer-Lambert translucent wash edge (`t` from 1.0 down to 0.1)
                let t = ((34.0 - r) / 6.0).clamp(0.1, 1.0);
                let c = [
                    color_space::linear_to_srgb_255((-k[0] * t).exp() * w_lin[0]).round() as u8,
                    color_space::linear_to_srgb_255((-k[1] * t).exp() * w_lin[1]).round() as u8,
                    color_space::linear_to_srgb_255((-k[2] * t).exp() * w_lin[2]).round() as u8,
                ];
                rgba[i..i + 4].copy_from_slice(&[c[0], c[1], c[2], 255]);
                coarse_ai[y * w + x] = (t * 255.0).round() as u8;
            } else {
                rgba[i..i + 4].copy_from_slice(&[paper[0], paper[1], paper[2], 255]);
            }
        }
    }

    let profile = analyze_border_background(&rgba, w, h);
    assert!(profile.is_uniform_bg);
    let (out_rgba, out_alpha) = run_solid_graphic_matte(
        &rgba,
        &coarse_ai,
        w,
        h,
        profile,
        SolidBgConfig {
            tolerance: 1.0, // Balanced
            remove_all_interior_holes: false,
        },
    );

    assert_eq!(out_alpha[8 * w + 8], 0, "cream paper corner must be cut");
    assert_eq!(out_alpha[64 * w + 64], 255, "core must remain opaque");
    // Mid-wash pixel at r = 31 (x = 95, y = 64 -> 3px from BG, t = 0.50 -> Beer-Lambert alpha ~ 0.699
    // & vivid golden pigment [243, 184, 0] vs chalky sRGB fallback alpha~107 / G~137!)
    let mi = 64 * w + 95;
    assert!(
        (140..=210).contains(&out_alpha[mi]),
        "Beer-Lambert mid-wash alpha should be translucent & rich (140..=210), got {}",
        out_alpha[mi]
    );
    let mp = &out_rgba[mi * 4..mi * 4 + 4];
    assert!(
        mp[0] >= 220 && mp[1] >= 165 && mp[2] <= 40,
        "Beer-Lambert mid-wash pigment must stay luminous golden ochre, got {mp:?}"
    );
}

#[test]
fn m8_rouy_tourin_shock_filter_sharpens_blurred_upscaler_ramp_obeys_max_principle_and_preserves_1px_edges() {
    let w = 64usize;
    let h = 64usize;
    let n = w * h;
    let state = vec![4u8; n]; // all band pixels (no ridge bit)
    let coarse_ai = vec![128u8; n];
    let shield = AiToneShield::empty();

    // 1. Wide 5px blurred diagonal upscaler ramp across x + y == 63
    let mut alpha = vec![0u8; n];
    let mut px = vec![[20u8, 20, 20, 0]; n];
    let mut nodes = Vec::new();
    for y in 0..h {
        for x in 0..w {
            let d = (x as f32 + y as f32 - 63.0) * std::f32::consts::FRAC_1_SQRT_2;
            let a_f = (0.5 + d / 5.0).clamp(0.0, 1.0);
            let a_u8 = (a_f * 255.0).round() as u8;
            let idx = y * w + x;
            alpha[idx] = a_u8;
            px[idx] = [20, 20, 20, a_u8];
            if a_u8 > 0 && a_u8 < 255 {
                nodes.push(idx as u32);
            }
        }
    }
    let semi_before = alpha.iter().filter(|&&a| (15..=240).contains(&a)).count();
    let alpha_before = alpha.clone();
    narrow_band::apply_narrow_band_shock_filter_in_place(
        &nodes,
        w,
        h,
        &state,
        &coarse_ai,
        &shield,
        &mut alpha,
        &mut px,
        2,
    );
    let semi_after = alpha.iter().filter(|&&a| (15..=240).contains(&a)).count();
    assert!(
        semi_after * 100 <= semi_before * 75,
        "Shock filter must tighten blurred 5px ramp by >= 25%: {semi_before} -> {semi_after}"
    );
    // Verify Discrete Maximum Principle: every updated pixel stays strictly within [0, 255]
    // and never creates new extrema outside its original 3x3 neighborhood
    for y in 2..(h - 2) {
        for x in 2..(w - 2) {
            let mut mn = 255u8;
            let mut mx = 0u8;
            for ny in (y - 2)..=(y + 2) {
                for nx in (x - 2)..=(x + 2) {
                    let v = alpha_before[ny * w + nx];
                    mn = mn.min(v);
                    mx = mx.max(v);
                }
            }
            let cur = alpha[y * w + x];
            assert!(
                cur >= mn && cur <= mx,
                "Shock filter violated Discrete Maximum Principle at ({x},{y}): {cur} not in [{mn},{mx}]"
            );
        }
    }

    // 2. Already-crisp 1px anti-aliased edge (touches BOTH 0 and 255) MUST stay 100% untouched!
    let mut crisp_a = vec![0u8; n];
    let mut crisp_px = vec![[0u8, 0, 0, 0]; n];
    let mut crisp_nodes = Vec::new();
    for y in 0..h {
        for x in 0..w {
            let idx = y * w + x;
            let a = if x < 31 {
                0
            } else if x == 31 {
                120
            } else {
                255
            };
            crisp_a[idx] = a;
            crisp_px[idx] = [10, 10, 10, a];
            if a == 120 {
                crisp_nodes.push(idx as u32);
            }
        }
    }
    narrow_band::apply_narrow_band_shock_filter_in_place(
        &crisp_nodes,
        w,
        h,
        &state,
        &coarse_ai,
        &shield,
        &mut crisp_a,
        &mut crisp_px,
        2,
    );
    assert_eq!(
        crisp_a[32 * w + 31],
        120,
        "Already-crisp 1px anti-aliased edge must stay 100% untouched by shock filter"
    );
}

#[test]
fn m5_adaptive_gamma_recovers_linear_light_orange_teal_edge_accurately() {
    let w = 128usize;
    let h = 128usize;
    let bg = [248u8, 159, 42]; // vivid orange backdrop
    let fg = [0u8, 180, 180]; // vivid teal square
    let bg_lin = [
        color_space::srgb_u8_to_linear(bg[0]),
        color_space::srgb_u8_to_linear(bg[1]),
        color_space::srgb_u8_to_linear(bg[2]),
    ];
    let fg_lin = [
        color_space::srgb_u8_to_linear(fg[0]),
        color_space::srgb_u8_to_linear(fg[1]),
        color_space::srgb_u8_to_linear(fg[2]),
    ];

    // Linear-light composited graphic with 2px smooth anti-aliased edge ramp around (32..96, 32..96)
    let mut lin_rgba = vec![0u8; w * h * 4];
    let mut coarse_ai = vec![0u8; w * h];
    for y in 0..h {
        for x in 0..w {
            let dx = if x < 32 {
                32 - x
            } else if x >= 96 {
                x - 95
            } else {
                0
            };
            let dy = if y < 32 {
                32 - y
            } else if y >= 96 {
                y - 95
            } else {
                0
            };
            let dist = dx.max(dy);
            let a = match dist {
                0 => 1.0f32,
                1 => 0.65f32,
                2 => 0.35f32,
                _ => 0.0f32,
            };
            let i = (y * w + x) * 4;
            if a == 0.0 {
                lin_rgba[i..i + 4].copy_from_slice(&[bg[0], bg[1], bg[2], 255]);
            } else if a == 1.0 {
                lin_rgba[i..i + 4].copy_from_slice(&[fg[0], fg[1], fg[2], 255]);
                coarse_ai[y * w + x] = 255;
            } else {
                let r = color_space::linear_to_srgb_255(a * fg_lin[0] + (1.0 - a) * bg_lin[0])
                    .round() as u8;
                let g = color_space::linear_to_srgb_255(a * fg_lin[1] + (1.0 - a) * bg_lin[1])
                    .round() as u8;
                let b = color_space::linear_to_srgb_255(a * fg_lin[2] + (1.0 - a) * bg_lin[2])
                    .round() as u8;
                lin_rgba[i..i + 4].copy_from_slice(&[r, g, b, 255]);
                coarse_ai[y * w + x] = (a * 255.0).round() as u8;
            }
        }
    }

    let profile = analyze_border_background(&lin_rgba, w, h);
    assert!(profile.is_uniform_bg);
    let (out_rgba, out_alpha) = run_solid_graphic_matte(
        &lin_rgba,
        &coarse_ai,
        w,
        h,
        profile,
        SolidBgConfig {
            tolerance: 1.0,
            remove_all_interior_holes: false,
        },
    );

    // Verify outer BG is 0, interior teal is 255, and the 0.65 linear edge pixel stays crisp teal
    // with alpha near 0.65*255 (~166) rather than dark sRGB bias!
    assert_eq!(out_alpha[8 * w + 8], 0);
    assert_eq!(out_alpha[64 * w + 64], 255);
    let e_idx = 64 * w + 31; // dist == 1 -> true linear alpha = 0.65 (166)
    let a_est = out_alpha[e_idx];
    assert!(
        (115..=210).contains(&a_est),
        "Linear-light edge pixel at a=0.65 should recover alpha near ~166, got {a_est}"
    );
    let ep = &out_rgba[e_idx * 4..e_idx * 4 + 4];
    assert!(
        ep[0] <= 45 && ep[1] >= 145 && ep[2] >= 145,
        "Linear-light edge pixel must defringe cleanly to teal [0,180,180], got {ep:?}"
    );
}

#[test]
#[ignore = "Release benchmark: run with cargo test --release -- --ignored --nocapture"]
fn bench_4k_3840x4352_zero_halo_solid_bg_under_80ms() {
    let w = 3840usize;
    let h = 4352usize;
    let mut rgba = vec![255u8; w * h * 4];
    let coarse_ai = vec![255u8; w * h];

    for y in 600..3750 {
        let row = y * w;
        for x in 500..3340 {
            let i = (row + x) * 4;
            let border_dist = (x - 500).min(3339 - x).min(y - 600).min(3749 - y);
            if border_dist < 6 {
                let g = (230 - border_dist * 30) as u8;
                rgba[i..i + 4].copy_from_slice(&[g, g, g, 255]);
            } else if border_dist < 30 {
                rgba[i..i + 4].copy_from_slice(&[0, 0, 0, 255]);
            } else {
                rgba[i..i + 4].copy_from_slice(&[92, 155, 78, 255]);
            }
        }
    }

    let cfg = SolidBgConfig {
        tolerance: 1.35, // Strong
        remove_all_interior_holes: false,
    };
    let mut work_cold = rgba.clone();
    let t_cold = std::time::Instant::now();
    let profile = analyze_border_background(&work_cold, w, h);
    let _warmup = run_solid_graphic_matte_in_place(&mut work_cold, &coarse_ai, w, h, profile, cfg);
    let cold_ms = t_cold.elapsed().as_secs_f64() * 1000.0;
    drop(work_cold);

    let mut out_rgba = rgba;
    let t_warm = std::time::Instant::now();
    let profile = analyze_border_background(&out_rgba, w, h);
    let out_alpha = run_solid_graphic_matte_in_place(&mut out_rgba, &coarse_ai, w, h, profile, cfg);
    let elapsed = t_warm.elapsed();
    println!(
        "[4K Zero-Halo v4 Bench] 3840x4352 (16.7 MP) Strong preset: warm={:.2} ms (cold={:.2} ms) | bg_alpha={}, crust_rgb={:?}, core_alpha={}",
        elapsed.as_secs_f64() * 1000.0,
        cold_ms,
        out_alpha[100 * w + 100],
        &out_rgba[(2000 * w + 503) * 4..(2000 * w + 503) * 4 + 4],
        out_alpha[2000 * w + 515],
    );
    assert_eq!(out_alpha[100 * w + 100], 0);
    assert_eq!(out_alpha[2000 * w + 515], 255);
    let ci = (2000 * w + 503) * 4;
    if out_alpha[2000 * w + 503] > 0 {
        assert!(out_rgba[ci] <= 3 && out_rgba[ci + 1] <= 3 && out_rgba[ci + 2] <= 3);
    }
    assert!(
        elapsed.as_secs_f64() * 1000.0 < 80.0,
        "3840x4352 Zero-Halo v4 solid_bg took {:?}, exceeding 80ms target",
        elapsed
    );
}
