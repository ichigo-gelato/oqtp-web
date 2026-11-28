use crate::wire::*;
use chacha20poly1305::{
    ChaCha20Poly1305, KeyInit, Nonce,
    aead::{Aead, Payload},
};
use flate2::{Compression, GzBuilder, bufread::GzDecoder};
use std::io::{Read, Write};

pub fn safe_name(name: &str) -> String {
    let mut out: String = name
        .chars()
        .map(|c| {
            if c.is_control() || matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') {
                '_'
            } else {
                c
            }
        })
        .collect();
    out = out.trim_matches([' ', '.']).to_string();
    let stem = out.split('.').next().unwrap_or("").to_ascii_uppercase();
    if out.is_empty() {
        out = "transfer.bin".into();
    }
    if [
        "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
        "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
    ]
    .contains(&stem.as_str())
    {
        out.insert(0, '_');
    }
    while out.len() > 255 {
        out.pop();
    }
    out
}
pub fn container(file: &[u8], name: &str, mime: &str) -> Result<Vec<u8>> {
    if file.len() > UMAX {
        return fail("RESOURCE_LIMIT: file exceeds 64 MiB");
    }
    let name = safe_name(name);
    let mime = if mime.is_ascii() && mime.len() <= 127 {
        mime
    } else {
        "application/octet-stream"
    };
    let mut b = vec![0; 64];
    b[..4].copy_from_slice(b"OQC1");
    put16(&mut b, 4, 1);
    put16(&mut b, 6, name.len());
    put16(&mut b, 8, mime.len());
    put64(&mut b, 16, file.len() as u64);
    b[24..56].copy_from_slice(&hash(file));
    b.extend(name.as_bytes());
    b.extend(mime.as_bytes());
    b.extend(file);
    Ok(b)
}
fn aad(sid: &[u8]) -> Vec<u8> {
    [b"OQTP/1/object".as_slice(), sid].concat()
}
#[allow(clippy::too_many_arguments)]
pub fn prepare(
    file: &[u8],
    name: &str,
    mime: &str,
    t: usize,
    psk: Option<&[u8]>,
    sid: &[u8],
    nonce: [u8; 12],
    compress: bool,
) -> Result<(Manifest, Vec<u8>)> {
    if ![512, 1024, 2048].contains(&t) {
        return fail("UNSUPPORTED: symbol size");
    }
    let c = container(file, name, mime)?;
    let zipped = if compress {
        let mut zip = GzBuilder::new()
            .mtime(0)
            .operating_system(255)
            .write(Vec::new(), Compression::new(6));
        zip.write_all(&c).map_err(|_| "INTERNAL: gzip")?;
        zip.finish().map_err(|_| "INTERNAL: gzip")?
    } else {
        Vec::new()
    };
    let compressed = compress && zipped.len() + 64 <= c.len() && zipped.len() * 100 <= c.len() * 98;
    let plain = if compressed { &zipped } else { &c };
    let object = if let Some(psk) = psk {
        let k = Keys::derive(psk, sid)?;
        ChaCha20Poly1305::new_from_slice(&k.object)
            .map_err(|_| "INTERNAL")?
            .encrypt(
                &Nonce::from(nonce),
                Payload {
                    msg: plain,
                    aad: &aad(sid),
                },
            )
            .map_err(|_| "INTERNAL: encrypt")?
    } else {
        plain.clone()
    };
    let mut b = vec![0; 128];
    b[..4].copy_from_slice(b"OQM1");
    put16(&mut b, 4, 128);
    b[6] = u8::from(psk.is_some());
    b[7] = u8::from(compressed);
    put16(&mut b, 8, t);
    put16(&mut b, 10, 512);
    put32(&mut b, 12, object.len().div_ceil(512 * t));
    put64(&mut b, 16, object.len() as u64);
    put64(&mut b, 24, c.len() as u64);
    put64(&mut b, 32, file.len() as u64);
    if psk.is_some() {
        b[40..52].copy_from_slice(&nonce);
    }
    b[56..88].copy_from_slice(&hash(&object));
    Ok((Manifest::parse(&b)?, object))
}

pub struct Restored {
    pub name: String,
    pub mime: String,
    pub file: Vec<u8>,
    pub sha: String,
}
pub fn restore(m: &Manifest, object: &[u8], sid: &[u8], psk: Option<&[u8]>) -> Result<Restored> {
    if object.len() != m.w || hash(object).as_slice() != &m.bytes[56..88] {
        return fail("OBJECT_HASH_FAILED");
    }
    let plain = if m.secure {
        let keys = Keys::derive(psk.ok_or("AUTH_FAILED")?, sid)?;
        let nonce: [u8; 12] = m.bytes[40..52].try_into().unwrap();
        ChaCha20Poly1305::new_from_slice(&keys.object)
            .map_err(|_| "INTERNAL")?
            .decrypt(
                &Nonce::from(nonce),
                Payload {
                    msg: object,
                    aad: &aad(sid),
                },
            )
            .map_err(|_| "DECRYPT_FAILED")?
    } else {
        object.to_vec()
    };
    let c = if m.compressed {
        let mut gz = GzDecoder::new(plain.as_slice());
        let mut c = Vec::new();
        (&mut gz)
            .take(m.c as u64 + 1)
            .read_to_end(&mut c)
            .map_err(|_| "DECOMPRESS_FAILED")?;
        if c.len() != m.c || !gz.get_ref().is_empty() {
            return fail("DECOMPRESS_FAILED: trailing data or length");
        }
        c
    } else {
        plain
    };
    if c.len() != m.c
        || c.len() < 64
        || &c[..4] != b"OQC1"
        || u16be(&c, 4) != 1
        || c[10..16].iter().chain(&c[56..64]).any(|&v| v != 0)
    {
        return fail("FILE_HASH_FAILED: container");
    }
    let n = u16be(&c, 6);
    let t = u16be(&c, 8);
    if !(1..=255).contains(&n)
        || t > 127
        || 64 + n + t + m.u != c.len()
        || u64be(&c, 16) != m.u as u64
    {
        return fail("FILE_HASH_FAILED: length");
    }
    let name = std::str::from_utf8(&c[64..64 + n]).map_err(|_| "FILE_HASH_FAILED: UTF8")?;
    let mime = std::str::from_utf8(&c[64 + n..64 + n + t]).map_err(|_| "FILE_HASH_FAILED: MIME")?;
    if !mime.is_ascii() {
        return fail("FILE_HASH_FAILED: MIME");
    }
    let file = c[64 + n + t..].to_vec();
    let sha = hash(&file);
    if sha.as_slice() != &c[24..56] {
        return fail("FILE_HASH_FAILED: SHA256");
    }
    Ok(Restored {
        name: safe_name(name),
        mime: if mime.is_empty() {
            "application/octet-stream".into()
        } else {
            mime.into()
        },
        file,
        sha: hex::encode(sha),
    })
}
