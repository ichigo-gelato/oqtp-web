use hkdf::Hkdf;
use hmac::{Hmac, Mac};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use zeroize::{Zeroize, ZeroizeOnDrop};

pub type Result<T> = std::result::Result<T, String>;
pub const UMAX: usize = 64 * 1024 * 1024;
pub const WMAX: usize = UMAX + 4096;
pub fn fail<T>(code: &str) -> Result<T> {
    Err(code.into())
}
pub fn hash(bytes: &[u8]) -> [u8; 32] {
    Sha256::digest(bytes).into()
}
pub fn u16be(b: &[u8], p: usize) -> usize {
    u16::from_be_bytes(b[p..p + 2].try_into().unwrap()) as usize
}
pub fn u32be(b: &[u8], p: usize) -> usize {
    u32::from_be_bytes(b[p..p + 4].try_into().unwrap()) as usize
}
pub fn u64be(b: &[u8], p: usize) -> u64 {
    u64::from_be_bytes(b[p..p + 8].try_into().unwrap())
}
pub fn put16(b: &mut [u8], p: usize, n: usize) {
    b[p..p + 2].copy_from_slice(&(n as u16).to_be_bytes());
}
pub fn put32(b: &mut [u8], p: usize, n: usize) {
    b[p..p + 4].copy_from_slice(&(n as u32).to_be_bytes());
}
pub fn put64(b: &mut [u8], p: usize, n: u64) {
    b[p..p + 8].copy_from_slice(&n.to_be_bytes());
}
pub fn random<const N: usize>() -> Result<[u8; N]> {
    let mut b = [0; N];
    getrandom::getrandom(&mut b).map_err(|_| "INTERNAL: random source".to_string())?;
    Ok(b)
}
pub fn crc32c(bytes: &[u8]) -> u32 {
    let mut c = !0u32;
    for &b in bytes {
        c ^= b as u32;
        for _ in 0..8 {
            c = (c >> 1) ^ (0x82f63b78u32 & 0u32.wrapping_sub(c & 1));
        }
    }
    !c
}

#[derive(Clone, Zeroize, ZeroizeOnDrop)]
pub struct Keys {
    pub object: [u8; 32],
    pub a: [u8; 32],
    pub b: [u8; 32],
}
impl Keys {
    pub fn derive(psk: &[u8], sid: &[u8]) -> Result<Self> {
        if psk.len() != 32 {
            return fail("AUTH_FAILED: PSK must be 64 hex digits");
        }
        let h = Hkdf::<Sha256>::new(Some(sid), psk);
        let mut k = Self {
            object: [0; 32],
            a: [0; 32],
            b: [0; 32],
        };
        for (info, out) in [
            (b"OQTP/1/object".as_slice(), &mut k.object),
            (b"OQTP/1/frame/A", &mut k.a),
            (b"OQTP/1/frame/B", &mut k.b),
        ] {
            h.expand(info, out).map_err(|_| "INTERNAL".to_string())?;
        }
        Ok(k)
    }
}

pub struct Frame {
    pub kind: u8,
    pub from_b: bool,
    pub secure: bool,
    pub sid: [u8; 16],
    pub mid: [u8; 32],
    pub sequence: u64,
    pub body: Vec<u8>,
}
impl Frame {
    pub fn encode(&self, keys: Option<&Keys>) -> Result<Vec<u8>> {
        let mut b = vec![0; 88 + self.body.len()];
        b[..4].copy_from_slice(b"OQTP");
        b[4] = 1;
        b[5] = self.kind;
        put16(
            &mut b,
            6,
            usize::from(self.secure) | (usize::from(self.from_b) << 1),
        );
        b[8..24].copy_from_slice(&self.sid);
        b[24..56].copy_from_slice(&self.mid);
        put64(&mut b, 56, self.sequence);
        put16(&mut b, 64, self.body.len());
        b[88..].copy_from_slice(&self.body);
        let crc = crc_input(&b);
        put32(&mut b, 68, crc32c(&crc) as usize);
        if self.secure {
            let k = keys.ok_or("AUTH_FAILED")?;
            let mut m =
                <Hmac<Sha256> as Mac>::new_from_slice(if self.from_b { &k.b } else { &k.a })
                    .map_err(|_| "INTERNAL")?;
            m.update(&b[..72]);
            m.update(&self.body);
            b[72..88].copy_from_slice(&m.finalize().into_bytes()[..16]);
        }
        Ok(b)
    }
    pub fn decode(b: &[u8], psk: Option<&[u8]>) -> Result<Self> {
        if !(88..=2144).contains(&b.len()) {
            return fail("BAD_FRAME: length");
        }
        let flags = u16be(b, 6);
        let n = u16be(b, 64);
        let kind = b[5];
        if &b[..4] != b"OQTP"
            || b[4] != 1
            || !(1..=6).contains(&kind)
            || flags & !3 != 0
            || u16be(b, 66) != 0
        {
            return fail("UNSUPPORTED");
        }
        let from_b = flags & 2 != 0;
        let secure = flags & 1 != 0;
        if b.len() != 88 + n
            || n > if kind == 2 { 2056 } else { 256 }
            || (from_b && matches!(kind, 1 | 2 | 3 | 5))
            || (!from_b && kind == 4)
        {
            return fail("BAD_FRAME: direction or length");
        }
        if crc32c(&crc_input(b)) != u32be(b, 68) as u32 {
            return fail("BAD_FRAME: CRC");
        }
        let sid: [u8; 16] = b[8..24].try_into().unwrap();
        if secure {
            let k = Keys::derive(psk.ok_or("AUTH_FAILED: key required")?, &sid)?;
            let mut m = <Hmac<Sha256> as Mac>::new_from_slice(if from_b { &k.b } else { &k.a })
                .map_err(|_| "INTERNAL")?;
            m.update(&b[..72]);
            m.update(&b[88..]);
            if !bool::from(m.finalize().into_bytes()[..16].ct_eq(&b[72..88])) {
                return fail("AUTH_FAILED: MAC");
            }
        } else if b[72..88].iter().any(|&v| v != 0) {
            return fail("BAD_FRAME: tag");
        }
        Ok(Self {
            kind,
            from_b,
            secure,
            sid,
            mid: b[24..56].try_into().unwrap(),
            sequence: u64be(b, 56),
            body: b[88..].to_vec(),
        })
    }
}
fn crc_input(b: &[u8]) -> Vec<u8> {
    let mut v = b[..68].to_vec();
    v.extend_from_slice(&b[88..]);
    v
}

#[derive(Clone)]
pub struct Manifest {
    pub bytes: Vec<u8>,
    pub secure: bool,
    pub compressed: bool,
    pub t: usize,
    pub blocks: usize,
    pub w: usize,
    pub c: usize,
    pub u: usize,
}
impl Manifest {
    pub fn parse(b: &[u8]) -> Result<Self> {
        if b.len() != 128
            || &b[..4] != b"OQM1"
            || u16be(b, 4) != 128
            || b[6] > 1
            || b[7] > 1
            || u16be(b, 10) != 512
            || b[52..56].iter().chain(&b[88..]).any(|&v| v != 0)
        {
            return fail("UNSUPPORTED: manifest");
        }
        let t = u16be(b, 8);
        let blocks = u32be(b, 12);
        let w = u64be(b, 16);
        let c = u64be(b, 24);
        let u = u64be(b, 32);
        if ![512, 1024, 2048].contains(&t)
            || w == 0
            || w > WMAX as u64
            || c > (UMAX + 446) as u64
            || u > UMAX as u64
            || c < u + 65
            || c > u + 446
        {
            return fail("RESOURCE_LIMIT: manifest");
        }
        let (w, c, u) = (w as usize, c as usize, u as usize);
        let secure = b[6] == 1;
        let compressed = b[7] == 1;
        let tag = if secure { 16 } else { 0 };
        if blocks != w.div_ceil(512 * t)
            || (!secure && b[40..52].iter().any(|&v| v != 0))
            || (!compressed && w != c + tag)
            || (compressed && (w <= tag || w - tag >= c))
        {
            return fail("BAD_FRAME: manifest sizes");
        }
        Ok(Self {
            bytes: b.to_vec(),
            secure,
            compressed,
            t,
            blocks,
            w,
            c,
            u,
        })
    }
    pub fn block_len(&self, i: usize) -> usize {
        (self.w - i * 512 * self.t).min(512 * self.t)
    }
    pub fn key(&self, sid: &[u8]) -> String {
        format!("{}-{}", hex::encode(sid), hex::encode(hash(&self.bytes)))
    }
}
