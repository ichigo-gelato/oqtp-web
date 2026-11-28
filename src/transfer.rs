use crate::{
    object::{self, Restored},
    wire::*,
};
use raptorq::{Decoder, Encoder, EncodingPacket, ObjectTransmissionInformation, PayloadId};
use serde::Serialize;
use std::collections::{BTreeMap, HashMap, HashSet};

fn oti(m: &Manifest, i: usize) -> ObjectTransmissionInformation {
    ObjectTransmissionInformation::new(m.block_len(i) as u64, m.t as u16, 1, 1, 1)
}
pub struct Sender {
    pub manifest: Manifest,
    object: Vec<u8>,
    sid: [u8; 16],
    mid: [u8; 32],
    keys: Option<Keys>,
    seq: u64,
    block: usize,
    visit: usize,
    sent: Vec<usize>,
    source: Vec<usize>,
    repair: Vec<u32>,
    cache: Option<(usize, Encoder)>,
    startup: usize,
    last_manifest: f64,
    pub shown: usize,
    manifest_frame: Option<Vec<u8>>,
}
impl Sender {
    pub fn new(
        file: &[u8],
        name: &str,
        mime: &str,
        t: usize,
        psk: Option<&[u8]>,
        compress: bool,
    ) -> Result<Self> {
        let sid = random()?;
        let nonce = random()?;
        let (m, object) = object::prepare(file, name, mime, t, psk, &sid, nonce, compress)?;
        let keys = psk.map(|k| Keys::derive(k, &sid)).transpose()?;
        Ok(Self {
            mid: hash(&m.bytes),
            sid,
            keys,
            seq: 0,
            block: 0,
            visit: 0,
            sent: vec![0; m.blocks],
            source: vec![0; m.blocks],
            repair: (0..m.blocks)
                .map(|i| m.block_len(i).div_ceil(t) as u32)
                .collect(),
            cache: None,
            startup: 3,
            last_manifest: -1000.,
            shown: 0,
            manifest_frame: None,
            manifest: m,
            object,
        })
    }
    pub fn next(&mut self, now: f64) -> Result<Vec<u8>> {
        let (kind, body) = if self.startup > 0 || now - self.last_manifest >= 500. {
            self.startup = self.startup.saturating_sub(1);
            self.last_manifest = now;
            (1, self.manifest.bytes.clone())
        } else {
            let i = self.block;
            let k = self.manifest.block_len(i).div_ceil(self.manifest.t);
            let initial_repairs = k.div_ceil(10) + 2;
            let count = self.sent[i];
            let use_source = count < k
                || (count >= k + initial_repairs
                    && ((count - k - initial_repairs) / 16).is_multiple_of(2))
                || self.repair[i] > 0xffffff;
            let esi = if use_source {
                let e = self.source[i] % k;
                self.source[i] += 1;
                e as u32
            } else {
                let e = self.repair[i];
                self.repair[i] += 1;
                e
            };
            if !use_source && self.cache.as_ref().map(|c| c.0) != Some(i) {
                let start = i * 512 * self.manifest.t;
                self.cache = Some((
                    i,
                    Encoder::new(
                        &self.object[start..start + self.manifest.block_len(i)],
                        oti(&self.manifest, i),
                    ),
                ));
            }
            let symbol = if use_source {
                let start = i * 512 * self.manifest.t + esi as usize * self.manifest.t;
                let end = (start + self.manifest.t).min(self.object.len());
                let mut b = vec![0; self.manifest.t];
                b[..end - start].copy_from_slice(&self.object[start..end]);
                b
            } else {
                self.cache.as_ref().unwrap().1.get_block_encoders()[0]
                    .repair_packets(esi - k as u32, 1)
                    .remove(0)
                    .data()
                    .to_vec()
            };
            let mut body = vec![0; 8];
            put32(&mut body, 0, i);
            body[5..8].copy_from_slice(&esi.to_be_bytes()[1..]);
            body.extend(symbol);
            self.sent[i] += 1;
            self.visit += 1;
            if self.visit == 32 {
                self.visit = 0;
                self.block = (i + 1) % self.manifest.blocks;
            }
            (2, body)
        };
        if kind == 1
            && let Some(frame) = &self.manifest_frame
        {
            self.shown += 1;
            return Ok(frame.clone());
        }
        let frame = Frame {
            kind,
            body,
            sid: self.sid,
            mid: self.mid,
            sequence: self.seq,
            from_b: false,
            secure: self.manifest.secure,
        };
        self.seq = self.seq.checked_add(1).ok_or("ESI_EXHAUSTED: sequence")?;
        self.shown += 1;
        let bytes = frame.encode(self.keys.as_ref())?;
        if kind == 1 {
            self.manifest_frame = Some(bytes.clone());
        }
        Ok(bytes)
    }
}

#[derive(Serialize)]
pub struct Write {
    pub key: String,
    #[serde(serialize_with = "serialize_bytes")]
    pub bytes: Vec<u8>,
}
pub fn serialize_bytes<S: serde::Serializer>(
    bytes: &[u8],
    serializer: S,
) -> std::result::Result<S::Ok, S::Error> {
    serializer.serialize_bytes(bytes)
}
#[derive(Serialize)]
pub struct Snapshot {
    pub phase: String,
    pub session: Option<String>,
    pub original: usize,
    pub wire: usize,
    pub blocks: usize,
    pub complete: usize,
    pub unique: usize,
    pub duplicates: usize,
    pub recovered: usize,
    pub symbol_size: usize,
    pub collected_symbols: usize,
    pub required_symbols: usize,
    pub collection_percent: f64,
    pub secure: bool,
    pub compressed: bool,
    pub name: Option<String>,
    pub mime: Option<String>,
    pub sha: Option<String>,
    pub sender_frames: usize,
    pub sender_wire: usize,
    pub sender_blocks: usize,
    pub sender_compressed: bool,
    pub sender_source_shown: usize,
    pub sender_source_total: usize,
    pub block_symbols: Vec<usize>,
    pub ignored_frames: usize,
    pub fec_ms: f64,
    pub object_ms: f64,
}
pub struct Receiver {
    manifest: Option<Manifest>,
    sid: [u8; 16],
    mid: [u8; 32],
    accepted: bool,
    manifest_frame: Vec<u8>,
    symbols: HashMap<usize, BTreeMap<u32, Vec<u8>>>,
    blocks: HashMap<usize, Vec<u8>>,
    decoders: HashMap<usize, (Decoder, HashSet<u32>)>,
    lru: Vec<usize>,
    pub result: Option<Restored>,
    pub writes: Vec<Write>,
    unique: usize,
    duplicates: usize,
    frozen: Option<String>,
    ignored_frames: usize,
    fec_ms: f64,
    object_ms: f64,
}
impl Receiver {
    pub fn new() -> Self {
        Self {
            manifest: None,
            sid: [0; 16],
            mid: [0; 32],
            accepted: false,
            manifest_frame: Vec::new(),
            symbols: HashMap::new(),
            blocks: HashMap::new(),
            decoders: HashMap::new(),
            lru: Vec::new(),
            result: None,
            writes: Vec::new(),
            unique: 0,
            duplicates: 0,
            frozen: None,
            ignored_frames: 0,
            fec_ms: 0.0,
            object_ms: 0.0,
        }
    }
    pub fn accept(&mut self) -> Result<()> {
        let m = self.manifest.as_ref().ok_or("BAD_FRAME: no offer")?;
        self.accepted = true;
        self.writes.push(Write {
            key: format!("{}/manifest", m.key(&self.sid)),
            bytes: self.manifest_frame.clone(),
        });
        Ok(())
    }
    pub fn inspect(&mut self, f: Frame, raw: &[u8], psk: Option<&[u8]>) -> Result<()> {
        if self.frozen.is_some() {
            return fail(self.frozen.as_deref().unwrap());
        }
        if f.kind == 1 {
            let m = Manifest::parse(&f.body)?;
            if hash(&m.bytes) != f.mid || m.secure != f.secure {
                return fail("BAD_FRAME: MID/profile");
            }
            if self.manifest.is_some() {
                if self.sid != f.sid {
                    self.ignored_frames += 1;
                }
                if self.sid == f.sid && self.mid != f.mid {
                    self.frozen = Some("SESSION_CONFLICT".into());
                    return fail("SESSION_CONFLICT");
                }
                return Ok(());
            }
            self.sid = f.sid;
            self.mid = f.mid;
            self.manifest = Some(m);
            self.manifest_frame = raw.to_vec();
            return Ok(());
        }
        let Some(m) = self.manifest.as_ref() else {
            self.ignored_frames += 1;
            return Ok(());
        };
        if f.sid != self.sid
            || f.mid != self.mid
            || !self.accepted
            || f.kind != 2
            || self.result.is_some()
        {
            self.ignored_frames += 1;
            return Ok(());
        }
        if f.secure != m.secure || f.body.len() != 8 + m.t || f.body[4] != 0 {
            return fail("BAD_FRAME: DATA");
        }
        let i = u32be(&f.body, 0);
        let esi = u32::from_be_bytes([0, f.body[5], f.body[6], f.body[7]]);
        if i >= m.blocks {
            return fail("BAD_FRAME: block");
        }
        if self.blocks.contains_key(&i) {
            self.duplicates += 1;
            return Ok(());
        }
        let symbols = self.symbols.entry(i).or_default();
        if let Some(old) = symbols.get(&esi) {
            if old != &f.body[8..] {
                self.frozen = Some("SESSION_CONFLICT".into());
                return fail("SESSION_CONFLICT");
            }
            self.duplicates += 1;
            return Ok(());
        }
        symbols.insert(esi, f.body[8..].to_vec());
        self.unique += 1;
        self.writes.push(Write {
            key: format!("{}/data/{i:08x}/{esi:08x}", m.key(&self.sid)),
            bytes: raw.to_vec(),
        });
        let k = m.block_len(i).div_ceil(m.t);
        let n = symbols.len();
        // Attempt only at K, then every eight new symbols. Keep at most four decoders.
        if n < k || (!(n - k).is_multiple_of(8) && n < 2 * k + 64) {
            return Ok(());
        }
        let fec_started = crate::clock::now();
        let mut result = None;
        if (0..k as u32).all(|e| symbols.contains_key(&e)) {
            // All systematic symbols are present: avoid building a FEC matrix.
            let mut block = Vec::with_capacity(k * m.t);
            for e in 0..k as u32 {
                block.extend_from_slice(&symbols[&e]);
            }
            result = Some(block);
        } else {
            self.lru.retain(|&v| v != i);
            self.lru.push(i);
            if !self.decoders.contains_key(&i) && self.decoders.len() >= 4 {
                let oldest = self.lru.remove(0);
                self.decoders.remove(&oldest);
            }
            // Only rebuild after LRU eviction; otherwise feed newly accepted symbols.
            let (mut dec, mut fed) = self
                .decoders
                .remove(&i)
                .unwrap_or_else(|| (Decoder::new(oti(m, i)), HashSet::new()));
            for (&e, b) in symbols.iter() {
                if !fed.insert(e) {
                    continue;
                }
                if let Some(v) = dec.decode(EncodingPacket::new(PayloadId::new(0, e), b.clone())) {
                    result = Some(v);
                    break;
                }
            }
            if result.is_none() {
                self.decoders.insert(i, (dec, fed));
            }
        }
        if let Some(mut block) = result {
            block.truncate(m.block_len(i));
            self.blocks.insert(i, block);
            self.symbols.remove(&i);
            self.decoders.remove(&i);
            self.lru.retain(|&v| v != i);
        } else {
            if n >= 2 * k + 64 {
                self.symbols.remove(&i);
                self.decoders.remove(&i);
                self.lru.retain(|&v| v != i);
            }
        }
        self.fec_ms += crate::clock::now() - fec_started;
        if self.blocks.len() == m.blocks {
            let object_started = crate::clock::now();
            let mut object = Vec::with_capacity(m.w);
            for i in 0..m.blocks {
                object.extend(&self.blocks[&i]);
            }
            match object::restore(m, &object, &self.sid, psk) {
                Ok(r) => self.result = Some(r),
                Err(e) => {
                    self.frozen = Some(e.clone());
                    return Err(e);
                }
            }
            self.object_ms += crate::clock::now() - object_started;
        }
        Ok(())
    }
    pub fn snapshot(&self, s: Option<&Sender>) -> Snapshot {
        let m = self.manifest.as_ref();
        let required_symbols = m.map_or(0, |m| m.w.div_ceil(m.t));
        let collected_symbols = m.map_or(0, |m| {
            (0..m.blocks)
                .map(|i| {
                    let k = m.block_len(i).div_ceil(m.t);
                    if self.blocks.contains_key(&i) {
                        k
                    } else {
                        self.symbols.get(&i).map_or(0, |v| v.len().min(k))
                    }
                })
                .sum::<usize>()
        });
        Snapshot {
            phase: if self.frozen.is_some() {
                "ERROR"
            } else if self.result.is_some() {
                "VERIFIED"
            } else if self.accepted {
                "RECEIVING"
            } else if m.is_some() {
                "OFFERED"
            } else {
                "SCANNING"
            }
            .into(),
            session: m.map(|v| v.key(&self.sid)),
            original: m.map_or(0, |m| m.u),
            wire: m.map_or(0, |m| m.w),
            blocks: m.map_or(0, |m| m.blocks),
            complete: self.blocks.len(),
            unique: self.unique,
            duplicates: self.duplicates,
            recovered: self.blocks.values().map(Vec::len).sum(),
            symbol_size: m.map_or(0, |m| m.t),
            collected_symbols,
            required_symbols,
            collection_percent: if self.result.is_some() {
                100.0
            } else if required_symbols == 0 {
                0.0
            } else {
                (100.0 * collected_symbols as f64 / required_symbols as f64).min(99.0)
            },
            secure: m.is_some_and(|m| m.secure),
            compressed: m.is_some_and(|m| m.compressed),
            name: self.result.as_ref().map(|r| r.name.clone()),
            mime: self.result.as_ref().map(|r| r.mime.clone()),
            sha: self.result.as_ref().map(|r| r.sha.clone()),
            sender_frames: s.map_or(0, |s| s.shown),
            sender_wire: s.map_or(0, |s| s.manifest.w),
            sender_blocks: s.map_or(0, |s| s.manifest.blocks),
            sender_compressed: s.is_some_and(|s| s.manifest.compressed),
            sender_source_shown: s.map_or(0, |s| {
                s.source
                    .iter()
                    .enumerate()
                    .map(|(i, &n)| n.min(s.manifest.block_len(i).div_ceil(s.manifest.t)))
                    .sum()
            }),
            sender_source_total: s.map_or(0, |s| s.manifest.w.div_ceil(s.manifest.t)),
            block_symbols: m.map_or_else(Vec::new, |m| {
                (0..m.blocks)
                    .map(|i| {
                        if self.blocks.contains_key(&i) {
                            m.block_len(i).div_ceil(m.t)
                        } else {
                            self.symbols.get(&i).map_or(0, |v| v.len())
                        }
                    })
                    .collect()
            }),
            ignored_frames: self.ignored_frames,
            fec_ms: self.fec_ms,
            object_ms: self.object_ms,
        }
    }
}
