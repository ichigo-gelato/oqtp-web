//! Binary QR decoding with capture-side crop plans and opportunistic grid sampling.
use crate::{clock, wire::*};
use quircs::{Code, Point};
use serde::Serialize;

#[derive(Clone, Copy, Serialize, Debug)]
pub struct Rect {
    pub x: usize,
    pub y: usize,
    pub w: usize,
    pub h: usize,
}
#[derive(Clone, Serialize)]
pub struct Track {
    pub rect: Rect,
    pub corners: [(f64, f64); 4],
    pub modules: usize,
    pub seen_at: f64,
}
#[derive(Serialize)]
pub struct Plan {
    pub full: bool,
    pub regions: Vec<Rect>,
    pub tracks: Vec<Track>,
}
#[derive(Default, Clone, Serialize)]
pub struct Metrics {
    pub full_scans: usize,
    pub roi_scans: usize,
    pub pixels: usize,
    pub detected: usize,
    pub decoded: usize,
    pub tracked_attempts: usize,
    pub tracked_hits: usize,
    pub duplicate_decodes_avoided: usize,
    pub identify_ms: f64,
    pub decode_ms: f64,
}
#[derive(Serialize)]
pub struct ScanResult {
    pub payloads: Vec<Vec<u8>>,
    pub detected: usize,
    pub next_scan_ms: f64,
    pub metrics: Metrics,
    pub plan: Plan,
}
pub struct Scanner {
    detector: quircs::Quirc,
    luma: Vec<u8>,
    rotated: Vec<u8>,
    tracks: Vec<Track>,
    seen: std::collections::VecDeque<(Vec<u8>, f64)>,
    dimensions: (usize, usize),
    last_full: f64,
    force_full: bool,
    metrics: Metrics,
}
impl Default for Scanner {
    fn default() -> Self {
        Self {
            detector: quircs::Quirc::default(),
            luma: Vec::new(),
            rotated: Vec::new(),
            tracks: Vec::new(),
            seen: std::collections::VecDeque::new(),
            dimensions: (0, 0),
            last_full: -1000.0,
            force_full: true,
            metrics: Metrics::default(),
        }
    }
}
impl Scanner {
    #[allow(clippy::too_many_arguments)]
    pub fn scan(
        &mut self,
        rgba: &[u8],
        w: usize,
        h: usize,
        ox: usize,
        oy: usize,
        fw: usize,
        fh: usize,
        now: f64,
        full: bool,
    ) -> Result<ScanResult> {
        if w == 0
            || h == 0
            || fw > 3840
            || fh > 2160
            || !now.is_finite()
            || now < 0.0
            || ox.checked_add(w).is_none_or(|v| v > fw)
            || oy.checked_add(h).is_none_or(|v| v > fh)
            || w.checked_mul(h).and_then(|v| v.checked_mul(4)) != Some(rgba.len())
            || (full && (ox != 0 || oy != 0 || w != fw || h != fh))
        {
            return fail("BAD_FRAME: image region");
        }
        if self.dimensions != (fw, fh) {
            self.tracks.clear();
            self.seen.clear();
            self.force_full = true;
            self.dimensions = (fw, fh);
        }
        self.tracks.retain(|t| now - t.seen_at <= 1000.0);
        while self.seen.front().is_some_and(|v| now - v.1 > 250.0) {
            self.seen.pop_front();
        }
        self.luma.resize(w * h, 0);
        let mut histogram = [0usize; 256];
        for (i, p) in rgba.as_chunks::<4>().0.iter().enumerate() {
            let v = ((77 * p[0] as u32 + 150 * p[1] as u32 + 29 * p[2] as u32 + 128) >> 8) as u8;
            self.luma[i] = v;
            histogram[v as usize] += 1;
        }
        self.metrics.pixels += w * h;
        let threshold = otsu(&histogram, w * h);
        let mut codes = Vec::new();
        if full {
            self.metrics.full_scans += 1;
            self.last_full = now;
            self.force_full = false;
        } else {
            self.metrics.roi_scans += 1;
            for t in &self.tracks {
                if !t.corners.iter().all(|&(x, y)| {
                    x >= ox as f64 && y >= oy as f64 && x < (ox + w) as f64 && y < (oy + h) as f64
                }) {
                    continue;
                }
                self.metrics.tracked_attempts += 1;
                let at = clock::now();
                if let Some(code) = sample(t, ox, oy, w, h, &self.luma, threshold) {
                    let mut key = vec![code.size as u8];
                    key.extend_from_slice(
                        &code.cell_bitmap[..(code.size as usize).pow(2).div_ceil(8)],
                    );
                    // Checksum/ECC remains authoritative. A miss always falls back to identify.
                    if self.seen.iter().any(|v| v.0 == key) {
                        codes.push((code, Some(Vec::new())));
                        self.metrics.tracked_hits += 1;
                    } else if let Ok(data) = code.decode() {
                        codes.push((code, Some(data.payload)));
                        self.metrics.tracked_hits += 1;
                    }
                }
                self.metrics.decode_ms += clock::now() - at;
            }
        }
        if codes.is_empty() {
            let at = clock::now();
            codes = self
                .detector
                .identify(w, h, &self.luma)
                .filter_map(|v| v.ok().map(|c| (c, None)))
                .take(8)
                .collect();
            self.metrics.identify_ms += clock::now() - at;
        }
        let mut detected = codes.len();
        self.metrics.detected += detected;
        let mut payloads = Vec::new();
        let mut updated = Vec::new();
        for (code, already_decoded) in codes {
            let mut bitmap = Vec::with_capacity(1 + (code.size as usize).pow(2).div_ceil(8));
            bitmap.push(code.size as u8);
            bitmap.extend_from_slice(&code.cell_bitmap[..(code.size as usize).pow(2).div_ceil(8)]);
            let duplicate = self.seen.iter().any(|v| v.0 == bitmap);
            if duplicate {
                self.metrics.duplicate_decodes_avoided += 1;
            } else {
                let at = clock::now();
                let payload = already_decoded.or_else(|| code.decode().ok().map(|v| v.payload));
                self.metrics.decode_ms += clock::now() - at;
                let Some(payload) = payload else {
                    continue;
                };
                self.metrics.decoded += 1;
                payloads.push(payload);
                self.seen.push_back((bitmap, now));
                if self.seen.len() > 16 {
                    self.seen.pop_front();
                }
            }
            let corners = code.corners.map(|p| {
                (
                    (p.x as f64 + ox as f64).clamp(0.0, fw as f64),
                    (p.y as f64 + oy as f64).clamp(0.0, fh as f64),
                )
            });
            updated.push(Track {
                rect: bounds(&corners, fw, fh),
                corners,
                modules: code.size as usize,
                seen_at: now,
            });
        }
        // A single alternate orientation is a fallback for finder-pattern confusion in multi-QR scenes.
        // It is never charged to the normal tracked path or a blank frame.
        if full && payloads.is_empty() && updated.is_empty() && detected > 0 {
            self.rotated.resize(w * h, 0);
            for y in 0..h {
                for x in 0..w {
                    self.rotated[(w - 1 - x) * h + y] = self.luma[y * w + x];
                }
            }
            let at = clock::now();
            let alternatives: Vec<_> = self
                .detector
                .identify(h, w, &self.rotated)
                .filter_map(|v| v.ok())
                .take(8)
                .collect();
            self.metrics.identify_ms += clock::now() - at;
            for code in alternatives {
                let at = clock::now();
                let data = code.decode();
                self.metrics.decode_ms += clock::now() - at;
                if let Ok(data) = data {
                    let corners = code.corners.map(|p| {
                        (
                            (w as i32 - 1 - p.y) as f64 + ox as f64,
                            p.x as f64 + oy as f64,
                        )
                    });
                    updated.push(Track {
                        rect: bounds(&corners, fw, fh),
                        corners,
                        modules: code.size as usize,
                        seen_at: now,
                    });
                    payloads.push(data.payload);
                    detected += 1;
                    self.metrics.detected += 1;
                    self.metrics.decoded += 1;
                }
            }
        }
        if full {
            self.tracks = updated;
        } else if updated.is_empty() {
            self.force_full = true;
        } else {
            for t in updated {
                let center = |r: Rect| (r.x + r.w / 2, r.y + r.h / 2);
                let (x, y) = center(t.rect);
                self.tracks.retain(|old| {
                    let (a, b) = center(old.rect);
                    a.abs_diff(x) > t.rect.w / 2 || b.abs_diff(y) > t.rect.h / 2
                });
                self.tracks.push(t);
            }
            self.tracks.truncate(4);
        }
        let need_full = self.force_full || self.tracks.is_empty() || now - self.last_full >= 450.0;
        let regions = if need_full {
            vec![Rect {
                x: 0,
                y: 0,
                w: fw,
                h: fh,
            }]
        } else {
            self.tracks.iter().map(|v| v.rect).collect()
        };
        Ok(ScanResult {
            payloads,
            detected,
            next_scan_ms: if self.tracks.is_empty() { 100.0 } else { 0.0 },
            metrics: self.metrics.clone(),
            plan: Plan {
                full: need_full,
                regions,
                tracks: self.tracks.clone(),
            },
        })
    }
}
fn bounds(c: &[(f64, f64); 4], w: usize, h: usize) -> Rect {
    let minx = c.iter().map(|v| v.0).fold(f64::INFINITY, f64::min);
    let miny = c.iter().map(|v| v.1).fold(f64::INFINITY, f64::min);
    let maxx = c.iter().map(|v| v.0).fold(0.0, f64::max);
    let maxy = c.iter().map(|v| v.1).fold(0.0, f64::max);
    let px = ((maxx - minx) * 0.25).max(12.0);
    let py = ((maxy - miny) * 0.25).max(12.0);
    let x = (minx - px).max(0.0) as usize;
    let y = (miny - py).max(0.0) as usize;
    Rect {
        x,
        y,
        w: ((maxx + px).ceil() as usize).min(w).saturating_sub(x),
        h: ((maxy + py).ceil() as usize).min(h).saturating_sub(y),
    }
}
fn otsu(hist: &[usize; 256], total: usize) -> u8 {
    let sum: f64 = hist
        .iter()
        .enumerate()
        .map(|(i, n)| i as f64 * *n as f64)
        .sum();
    let (mut weight, mut partial, mut best, mut threshold) = (0usize, 0.0, 0.0, 127u8);
    for (i, &n) in hist.iter().enumerate() {
        weight += n;
        if weight == 0 {
            continue;
        }
        if weight == total {
            break;
        }
        partial += i as f64 * n as f64;
        let delta = partial / weight as f64 - (sum - partial) / (total - weight) as f64;
        let variance = weight as f64 * (total - weight) as f64 * delta * delta;
        if variance > best {
            best = variance;
            threshold = i as u8;
        }
    }
    threshold
}
fn sample(
    t: &Track,
    ox: usize,
    oy: usize,
    w: usize,
    h: usize,
    luma: &[u8],
    threshold: u8,
) -> Option<Code> {
    let n = t.modules;
    if !(21..=177).contains(&n) || !(n - 17).is_multiple_of(4) {
        return None;
    }
    let uv = [
        (0.0, 0.0),
        (n as f64, 0.0),
        (n as f64, n as f64),
        (0.0, n as f64),
    ];
    let mut a = [[0.0f64; 9]; 8];
    for i in 0..4 {
        let (u, v) = uv[i];
        let (x, y) = (t.corners[i].0 - ox as f64, t.corners[i].1 - oy as f64);
        a[2 * i] = [u, v, 1.0, 0.0, 0.0, 0.0, -x * u, -x * v, x];
        a[2 * i + 1] = [0.0, 0.0, 0.0, u, v, 1.0, -y * u, -y * v, y];
    }
    for i in 0..8 {
        let p = (i..8).max_by(|&x, &y| a[x][i].abs().total_cmp(&a[y][i].abs()))?;
        a.swap(i, p);
        let d = a[i][i];
        if d.abs() < 1e-9 {
            return None;
        }
        for value in a[i].iter_mut().skip(i) {
            *value /= d;
        }
        for row in 0..8 {
            if row != i {
                let f = a[row][i];
                for j in i..9 {
                    a[row][j] -= f * a[i][j];
                }
            }
        }
    }
    let m = a.map(|r| r[8]);
    let mut code = Code {
        size: n as i32,
        corners: t.corners.map(|(x, y)| Point {
            x: (x - ox as f64).round() as i32,
            y: (y - oy as f64).round() as i32,
        }),
        ..Code::default()
    };
    for y in 0..n {
        for x in 0..n {
            let (u, v) = (x as f64 + 0.5, y as f64 + 0.5);
            let d = m[6] * u + m[7] * v + 1.0;
            let px = ((m[0] * u + m[1] * v + m[2]) / d).floor() as isize;
            let py = ((m[3] * u + m[4] * v + m[5]) / d).floor() as isize;
            if px < 0 || py < 0 || px >= w as isize || py >= h as isize {
                return None;
            }
            if luma[py as usize * w + px as usize] <= threshold {
                let bit = y * n + x;
                code.cell_bitmap[bit >> 3] |= 1 << (bit & 7);
            }
        }
    }
    Some(code)
}
