use crate::{
    object, qr,
    transfer::{Receiver, Sender},
    wire::*,
};

#[test]
fn supplied_wire_vectors() {
    let v: serde_json::Value =
        serde_json::from_str(include_str!("../fixtures/OQTP1_wire_vectors.json")).unwrap();
    let psk = hex::decode(v["common"]["psk_hex"].as_str().unwrap()).unwrap();
    assert_eq!(crc32c(b"123456789"), 0xe3069283);
    for case in v["valid_frames"].as_array().unwrap() {
        let mut bytes = hex::decode(case["frame_hex"].as_str().unwrap()).unwrap();
        if let Some(length) = case["pad_to"].as_u64() {
            bytes.resize(length as usize, 0);
        }
        let frame = Frame::decode(&bytes, Some(&psk)).unwrap();
        assert_eq!(
            frame
                .encode(Some(&Keys::derive(&psk, &frame.sid).unwrap()))
                .unwrap(),
            bytes,
            "{}",
            case["name"]
        );
        if frame.kind == 1 {
            let m = Manifest::parse(&frame.body).unwrap();
            assert_eq!(hash(&m.bytes), frame.mid);
        }
    }
    for case in v["invalid_frames"].as_array().unwrap() {
        assert!(
            Frame::decode(
                &hex::decode(case["frame_hex"].as_str().unwrap()).unwrap(),
                Some(&psk)
            )
            .is_err()
        );
    }
    let sid = hex::decode(v["common"]["sid_hex"].as_str().unwrap()).unwrap();
    let keys = Keys::derive(&psk, &sid).unwrap();
    assert_eq!(
        hex::encode(keys.object),
        v["common"]["hkdf_keys_hex"]["OQTP/1/object"]
    );
    let m =
        Manifest::parse(&hex::decode(v["manifests"]["1"]["body_hex"].as_str().unwrap()).unwrap())
            .unwrap();
    let r = object::restore(
        &m,
        &hex::decode(v["object"]["secure_object_hex"].as_str().unwrap()).unwrap(),
        &sid,
        Some(&psk),
    )
    .unwrap();
    assert_eq!(r.file, b"");
    assert_eq!(r.name, "a.bin");
}

fn run_transfer(data: &[u8], t: usize, secure: bool, compress: bool, repair_only: bool) {
    let psk = [17; 32];
    let key = if secure { Some(psk.as_slice()) } else { None };
    let mut tx = Sender::new(
        data,
        "日本語.bin",
        "application/octet-stream",
        t,
        key,
        compress,
    )
    .unwrap();
    let mut rx = Receiver::new();
    for tick in 0..20000 {
        let bytes = tx.next(tick as f64 * 34.).unwrap();
        let f = Frame::decode(&bytes, key).unwrap();
        if f.kind == 2 {
            let block = u32be(&f.body, 0);
            let esi = u32::from_be_bytes([0, f.body[5], f.body[6], f.body[7]]);
            if repair_only && esi < (tx.manifest.block_len(block).div_ceil(t)) as u32 {
                continue;
            }
            // Deterministic frame loss, with repair-only delivery also exercising missing sources.
            if tick % 3 == 0 {
                continue;
            }
        }
        rx.inspect(f, &bytes, key).unwrap();
        if rx.snapshot(None).phase == "OFFERED" {
            rx.accept().unwrap();
        }
        rx.writes.clear();
        if let Some(r) = &rx.result {
            assert_eq!(r.file, data);
            return;
        }
    }
    panic!("transfer did not complete");
}
#[test]
fn lossy_fec_multiple_blocks_and_profiles() {
    let data: Vec<u8> = (0..600_013u32)
        .map(|v| ((v.wrapping_mul(12347) ^ v.rotate_left(13)) % 251) as u8)
        .collect();
    for t in [512, 1024, 2048] {
        run_transfer(&data, t, true, false, true);
    }
    run_transfer(b"", 1024, true, true, false);
    run_transfer(b"x", 512, false, true, false);
    run_transfer(&vec![65; 1_048_576], 1024, true, true, false);
}
#[test]
fn qr_capacity_and_raw_binary_roundtrip() {
    for (t, size) in [(512, 608), (1024, 1120), (2048, 2144), (1024, 216)] {
        let mut bytes: Vec<u8> = (0..size).map(|i| (i % 256) as u8).collect();
        bytes[5] = if size == 216 { 1 } else { 2 };
        let matrix = qr::encode(&bytes, t).unwrap();
        let w = (matrix.size + 8) * 4;
        let mut image = vec![255; w * w * 4];
        for y in 0..matrix.size {
            for x in 0..matrix.size {
                if matrix.modules[y * matrix.size + x] != 0 {
                    for dy in 0..4 {
                        for dx in 0..4 {
                            let p = (((y + 4) * 4 + dy) * w + (x + 4) * 4 + dx) * 4;
                            image[p..p + 3].fill(0);
                        }
                    }
                }
            }
        }
        let decoded = qr::scan(&mut quircs::Quirc::default(), &image, w, w).unwrap();
        assert_eq!(decoded, vec![bytes]);
    }
}
#[test]
fn rejects_wrong_key_mutation_and_hostile_lengths() {
    let psk = [7; 32];
    let mut tx = Sender::new(b"test", "test.bin", "", 512, Some(&psk), false).unwrap();
    let bytes = tx.next(0.).unwrap();
    assert!(Frame::decode(&bytes, Some(&[8; 32])).is_err());
    for i in 0..bytes.len() {
        let mut b = bytes.clone();
        b[i] ^= 1;
        assert!(Frame::decode(&b, Some(&psk)).is_err());
    }
    for n in 0..bytes.len() {
        assert!(Frame::decode(&bytes[..n], Some(&psk)).is_err());
    }
    let mut extra = bytes.clone();
    extra.push(0);
    assert!(Frame::decode(&extra, Some(&psk)).is_err());
    let mut m = tx.manifest.bytes.clone();
    put64(&mut m, 16, u64::MAX);
    assert!(Manifest::parse(&m).is_err());
}
#[test]
fn gzip_rejects_appended_member_and_bounded_output() {
    let (mut m, mut bytes) = object::prepare(
        &vec![42; 10000],
        "a.bin",
        "",
        512,
        None,
        &[0; 16],
        [0; 12],
        true,
    )
    .unwrap();
    assert!(m.compressed);
    let extra = bytes.clone();
    bytes.extend(extra);
    m.w = bytes.len();
    m.bytes[56..88].copy_from_slice(&hash(&bytes));
    assert!(object::restore(&m, &bytes, &[0; 16], None).is_err());
}

#[test]
fn partial_progress_moves_before_block_recovery() {
    let input = vec![42; 12_000];
    let mut tx = Sender::new(&input, "progress.bin", "", 512, None, false).unwrap();
    let mut rx = Receiver::new();
    for tick in 0..4 {
        let bytes = tx.next(tick as f64 * 34.).unwrap();
        rx.inspect(Frame::decode(&bytes, None).unwrap(), &bytes, None)
            .unwrap();
        if tick == 0 {
            rx.accept().unwrap();
        }
    }
    let s = rx.snapshot(Some(&tx));
    assert_eq!(s.unique, 1);
    assert_eq!(s.complete, 0);
    assert!(s.collection_percent > 0.0 && s.collection_percent < 100.0);
    assert_eq!(s.collected_symbols, 1);
    assert_eq!(s.sender_source_shown, 1);
    assert!(s.sender_source_total > 1);
}

#[test]
fn tracked_scanner_preserves_payloads_and_reduces_pixel_work() {
    let (w, h) = (1280, 720);
    let mut frames = Vec::new();
    let mut expected = Vec::new();
    for n in 0..20 {
        let mut payload: Vec<u8> = (0..608).map(|v| (v % 256) as u8).collect();
        payload[5] = 2;
        payload[6] = n;
        let m = qr::encode(&payload, 512).unwrap();
        let mut rgba = vec![255; w * h * 4];
        for y in 0..m.size {
            for x in 0..m.size {
                if m.modules[y * m.size + x] != 0 {
                    for dy in 0..4 {
                        for dx in 0..4 {
                            let p = ((150 + (y + 4) * 4 + dy) * w + 430 + (x + 4) * 4 + dx) * 4;
                            rgba[p..p + 3].fill(0);
                        }
                    }
                }
            }
        }
        frames.push(rgba);
        expected.push(payload);
    }
    let mut baseline = quircs::Quirc::default();
    let start = std::time::Instant::now();
    for (image, payload) in frames.iter().zip(&expected) {
        assert_eq!(
            qr::scan(&mut baseline, image, w, h).unwrap(),
            vec![payload.clone()]
        );
    }
    let baseline_time = start.elapsed();
    let mut tracked = qr::Scanner::default();
    let start = std::time::Instant::now();
    let mut pixels = 0;
    for (i, (image, payload)) in frames.iter().zip(&expected).enumerate() {
        let result = tracked.scan(image, w, h, i as f64 * 34.).unwrap();
        assert_eq!(result.payloads, vec![payload.clone()]);
        pixels = result.metrics.pixels;
    }
    let tracked_time = start.elapsed();
    assert!(
        pixels < frames.len() * w * h * 65 / 100,
        "ROI must reduce the amount of grayscale/identify work"
    );
    let repeat = tracked.scan(&frames[19], w, h, 19. * 34. + 10.).unwrap();
    assert!(repeat.payloads.is_empty());
    assert!(repeat.metrics.duplicate_decodes_avoided > 0);
    // Expiring the track and changing dimensions must reacquire rather than trusting an old ROI.
    assert_eq!(
        tracked.scan(&frames[0], w, h, 3000.).unwrap().payloads,
        vec![expected[0].clone()]
    );
    eprintln!(
        "scanner comparison: full={baseline_time:?}, tracked={tracked_time:?}, pixels={pixels}/{}",
        frames.len() * w * h
    );
}
