use crate::wire::*;
use qrcodegen::{QrCode, QrCodeEcc, QrSegment, Version};
use serde::Serialize;

#[derive(Clone, Serialize)]
pub struct Matrix {
    pub size: usize,
    #[serde(serialize_with = "crate::transfer::serialize_bytes")]
    pub modules: Vec<u8>,
}
pub fn encode(bytes: &[u8], t: usize) -> Result<Matrix> {
    let (v, ecc) = if bytes.get(5) != Some(&2) {
        (15, QrCodeEcc::Medium)
    } else {
        match t {
            512 => (20, QrCodeEcc::Medium),
            1024 => (27, QrCodeEcc::Low),
            2048 => (40, QrCodeEcc::Low),
            _ => return fail("QR_CAPACITY"),
        }
    };
    let qr = QrCode::encode_segments_advanced(
        &[QrSegment::make_bytes(bytes)],
        ecc,
        Version::new(v),
        Version::new(v),
        None,
        false,
    )
    .map_err(|_| "QR_CAPACITY")?;
    let size = qr.size() as usize;
    let modules = (0..size * size)
        .map(|i| u8::from(qr.get_module((i % size) as i32, (i / size) as i32)))
        .collect();
    Ok(Matrix { size, modules })
}
#[cfg(test)]
fn validate_image(rgba: &[u8], w: usize, h: usize) -> Result<()> {
    if w == 0
        || h == 0
        || w > 3840
        || h > 2160
        || w.checked_mul(h).and_then(|n| n.checked_mul(4)) != Some(rgba.len())
    {
        return fail("BAD_FRAME: image dimensions");
    }
    Ok(())
}

#[cfg(test)]
pub fn scan(scanner: &mut quircs::Quirc, rgba: &[u8], w: usize, h: usize) -> Result<Vec<Vec<u8>>> {
    validate_image(rgba, w, h)?;
    let luma: Vec<u8> = rgba
        .as_chunks::<4>()
        .0
        .iter()
        .map(|p| ((77 * p[0] as u32 + 150 * p[1] as u32 + 29 * p[2] as u32 + 128) >> 8) as u8)
        .collect();
    Ok(scanner
        .identify(w, h, &luma)
        .filter_map(|c| c.ok()?.decode().ok().map(|d| d.payload))
        .take(8)
        .collect())
}

#[cfg(test)]
pub use legacy::Scanner;
#[cfg(test)]
mod legacy {
    use super::*;
    #[derive(Clone, Copy)]
    struct Rect {
        x: usize,
        y: usize,
        w: usize,
        h: usize,
    }
    #[derive(Default, Serialize, Clone)]
    pub struct ScanMetrics {
        pub full_scans: usize,
        pub roi_scans: usize,
        pub pixels: usize,
        pub duplicate_decodes_avoided: usize,
    }
    #[derive(Serialize)]
    pub struct ScanResult {
        pub payloads: Vec<Vec<u8>>,
        pub detected: usize,
        pub next_scan_ms: f64,
        pub metrics: ScanMetrics,
    }
    pub struct Scanner {
        full: quircs::Quirc,
        roi: quircs::Quirc,
        luma: Vec<u8>,
        tracks: Vec<Rect>,
        seen: std::collections::VecDeque<(Vec<u8>, f64)>,
        dimensions: (usize, usize),
        last_full: f64,
        last_seen: f64,
        metrics: ScanMetrics,
    }
    impl Default for Scanner {
        fn default() -> Self {
            Self {
                full: quircs::Quirc::default(),
                roi: quircs::Quirc::default(),
                luma: Vec::new(),
                tracks: Vec::new(),
                seen: std::collections::VecDeque::new(),
                dimensions: (0, 0),
                last_full: -1000.0,
                last_seen: -1000.0,
                metrics: ScanMetrics::default(),
            }
        }
    }
    impl Scanner {
        pub fn scan(&mut self, rgba: &[u8], w: usize, h: usize, now: f64) -> Result<ScanResult> {
            validate_image(rgba, w, h)?;
            if !now.is_finite() || now < 0.0 {
                return fail("BAD_FRAME: scan time");
            }
            if self.dimensions != (w, h) || now - self.last_seen > 1000.0 {
                self.tracks.clear();
                self.seen.clear();
            }
            self.dimensions = (w, h);
            let area: usize = self.tracks.iter().map(|r| r.w * r.h).sum();
            let full =
                self.tracks.is_empty() || now - self.last_full >= 500.0 || area > w * h * 3 / 4;
            let regions = if full {
                vec![Rect { x: 0, y: 0, w, h }]
            } else {
                self.tracks.clone()
            };
            if full {
                self.last_full = now;
                self.metrics.full_scans += 1;
            }
            let mut payloads = Vec::new();
            let mut tracks = Vec::new();
            let mut detected = 0;
            while self.seen.front().is_some_and(|v| now - v.1 > 250.0) {
                self.seen.pop_front();
            }
            for r in regions {
                if !full {
                    self.metrics.roi_scans += 1;
                }
                self.metrics.pixels += r.w * r.h;
                self.luma.resize(r.w * r.h, 0);
                for y in 0..r.h {
                    let row = &rgba[((r.y + y) * w + r.x) * 4..((r.y + y) * w + r.x + r.w) * 4];
                    for (x, p) in row.as_chunks::<4>().0.iter().enumerate() {
                        self.luma[y * r.w + x] =
                            ((77 * p[0] as u32 + 150 * p[1] as u32 + 29 * p[2] as u32 + 128) >> 8)
                                as u8;
                    }
                }
                let scanner = if full { &mut self.full } else { &mut self.roi };
                for code in scanner
                    .identify(r.w, r.h, &self.luma)
                    .filter_map(|v| v.ok())
                    .take(8)
                {
                    detected += 1;
                    let mut bitmap =
                        Vec::with_capacity(1 + (code.size as usize).pow(2).div_ceil(8));
                    bitmap.push(code.size as u8);
                    bitmap.extend_from_slice(
                        &code.cell_bitmap[..(code.size as usize).pow(2).div_ceil(8)],
                    );
                    let duplicate = self.seen.iter().any(|v| v.0 == bitmap);
                    if duplicate {
                        self.metrics.duplicate_decodes_avoided += 1;
                    } else {
                        let Ok(data) = code.decode() else {
                            continue;
                        };
                        if payloads.len() < 8 {
                            payloads.push(data.payload);
                        }
                        self.seen.push_back((bitmap, now));
                        if self.seen.len() > 16 {
                            self.seen.pop_front();
                        }
                    }
                    let min_x = code
                        .corners
                        .iter()
                        .map(|p| p.x.max(0) as usize)
                        .min()
                        .unwrap_or(0)
                        + r.x;
                    let min_y = code
                        .corners
                        .iter()
                        .map(|p| p.y.max(0) as usize)
                        .min()
                        .unwrap_or(0)
                        + r.y;
                    let max_x = (code
                        .corners
                        .iter()
                        .map(|p| p.x.max(0) as usize)
                        .max()
                        .unwrap_or(0)
                        + r.x)
                        .min(w);
                    let max_y = (code
                        .corners
                        .iter()
                        .map(|p| p.y.max(0) as usize)
                        .max()
                        .unwrap_or(0)
                        + r.y)
                        .min(h);
                    let pad_x = (max_x.saturating_sub(min_x) / 5).max(8);
                    let pad_y = (max_y.saturating_sub(min_y) / 5).max(8);
                    let x = min_x.saturating_sub(pad_x);
                    let y = min_y.saturating_sub(pad_y);
                    let rect = Rect {
                        x,
                        y,
                        w: (max_x + pad_x).min(w).saturating_sub(x),
                        h: (max_y + pad_y).min(h).saturating_sub(y),
                    };
                    if rect.w > 0 && rect.h > 0 && tracks.len() < 4 {
                        tracks.push(rect);
                    }
                }
            }
            if !tracks.is_empty() {
                self.tracks = tracks;
                self.last_seen = now;
            }
            Ok(ScanResult {
                payloads,
                detected,
                next_scan_ms: if self.tracks.is_empty() { 100.0 } else { 0.0 },
                metrics: self.metrics.clone(),
            })
        }
    }
}
