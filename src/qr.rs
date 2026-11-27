use crate::wire::*;
use qrcodegen::{QrCode, QrCodeEcc, QrSegment, Version};
use serde::Serialize;

#[derive(Serialize)]
pub struct Matrix {
    pub size: usize,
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
pub fn scan(scanner: &mut quircs::Quirc, rgba: &[u8], w: usize, h: usize) -> Result<Vec<Vec<u8>>> {
    if w == 0
        || h == 0
        || w > 3840
        || h > 2160
        || w.checked_mul(h).and_then(|n| n.checked_mul(4)) != Some(rgba.len())
    {
        return fail("BAD_FRAME: image dimensions");
    }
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
