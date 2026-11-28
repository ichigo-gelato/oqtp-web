use crate::{qr, scanner::Scanner};
fn payload(n: u8) -> Vec<u8> {
    let mut b: Vec<u8> = (0..608).map(|v| (v % 256) as u8).collect();
    b[5] = 2;
    b[6] = n;
    b
}
fn scene(items: &[(u8, usize, usize)]) -> Vec<u8> {
    let mut rgba = vec![255; 1280 * 720 * 4];
    for &(n, ox, oy) in items {
        let matrix = qr::encode(&payload(n), 512).unwrap();
        for y in 0..matrix.size {
            for x in 0..matrix.size {
                if matrix.modules[y * matrix.size + x] != 0 {
                    for dy in 0..3 {
                        for dx in 0..3 {
                            let p = ((oy + (y + 4) * 3 + dy) * 1280 + ox + (x + 4) * 3 + dx) * 4;
                            rgba[p..p + 3].fill(0);
                        }
                    }
                }
            }
        }
    }
    rgba
}
fn crop(image: &[u8], r: crate::scanner::Rect) -> Vec<u8> {
    let mut out = Vec::new();
    for y in r.y..r.y + r.h {
        out.extend_from_slice(&image[(y * 1280 + r.x) * 4..(y * 1280 + r.x + r.w) * 4]);
    }
    out
}
#[test]
fn crop_grid_tracking_preserves_binary_and_recovers_after_movement() {
    let mut scanner = Scanner::default();
    let initial = scanner
        .scan(&scene(&[(1, 50, 70)]), 1280, 720, 0, 0, 1280, 720, 0., true)
        .unwrap();
    assert_eq!(initial.payloads, vec![payload(1)]);
    assert!(!initial.plan.full);
    let r = initial.plan.regions[0];
    let next = scene(&[(2, 50, 70)]);
    let result = scanner
        .scan(&crop(&next, r), r.w, r.h, r.x, r.y, 1280, 720, 34., false)
        .unwrap();
    assert_eq!(result.payloads, vec![payload(2)]);
    assert_eq!(result.metrics.tracked_hits, 1);
    let moved = scene(&[(3, 800, 300)]);
    let missed = scanner
        .scan(&crop(&moved, r), r.w, r.h, r.x, r.y, 1280, 720, 68., false)
        .unwrap();
    assert!(missed.plan.full);
    let acquired = scanner
        .scan(&moved, 1280, 720, 0, 0, 1280, 720, 102., true)
        .unwrap();
    assert_eq!(acquired.payloads, vec![payload(3)]);
    assert!(
        scanner
            .scan(&moved, 1280, 720, 1, 0, 1280, 720, 136., true)
            .is_err()
    );
}
#[test]
fn multiple_codes_rotation_resize_and_blank_frame_are_safe() {
    let mut scanner = Scanner::default();
    let image = scene(&[(1, 50, 70), (2, 800, 300)]);
    let first = scanner
        .scan(&image, 1280, 720, 0, 0, 1280, 720, 0., true)
        .unwrap();
    assert_eq!(first.payloads.len(), 2);
    assert_eq!(first.plan.tracks.len(), 2);
    let next = scene(&[(3, 50, 70), (4, 800, 300)]);
    for (i, r) in first.plan.regions.iter().enumerate() {
        let result = scanner
            .scan(
                &crop(&next, *r),
                r.w,
                r.h,
                r.x,
                r.y,
                1280,
                720,
                34. + i as f64 * 34.,
                false,
            )
            .unwrap();
        assert_eq!(result.payloads.len(), 1);
    }
    let mut rotated = vec![255; image.len()];
    for y in 0..720 {
        for x in 0..1280 {
            let from = (y * 1280 + x) * 4;
            let to = (x * 720 + 719 - y) * 4;
            rotated[to..to + 4].copy_from_slice(&image[from..from + 4]);
        }
    }
    let rotated = scanner
        .scan(&rotated, 720, 1280, 0, 0, 720, 1280, 1000., true)
        .unwrap();
    assert_eq!(rotated.payloads.len(), 2);
    let blank = scanner
        .scan(
            &vec![255; 320 * 240 * 4],
            320,
            240,
            0,
            0,
            320,
            240,
            2000.,
            true,
        )
        .unwrap();
    assert!(blank.plan.full);
    assert_eq!(blank.next_scan_ms, 100.);
}
#[test]
fn qr_mask_cost_comparison() {
    use qrcodegen::{Mask, QrCode, QrCodeEcc, QrSegment, Version};
    let bytes = payload(7);
    let segments = [QrSegment::make_bytes(&bytes)];
    for mask in [None, Some(Mask::new(0))] {
        let at = std::time::Instant::now();
        for _ in 0..20 {
            let q = QrCode::encode_segments_advanced(
                &segments,
                QrCodeEcc::Medium,
                Version::new(20),
                Version::new(20),
                mask,
                false,
            )
            .unwrap();
            std::hint::black_box(q);
        }
        eprintln!("QR v20 mask {mask:?}: {:?} / 20", at.elapsed());
    }
}
