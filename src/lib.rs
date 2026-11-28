mod clock;
pub mod object;
mod qr;
mod scanner;
#[cfg(test)]
mod scanner_tests;
#[cfg(test)]
mod tests;
mod transfer;
pub mod wire;

use transfer::{Receiver, Sender};
use wasm_bindgen::prelude::*;
use wire::*;
use zeroize::Zeroizing;

fn js_err(e: String) -> JsValue {
    JsValue::from_str(&e)
}
fn js<T: serde::Serialize>(v: &T) -> std::result::Result<JsValue, JsValue> {
    serde_wasm_bindgen::to_value(v).map_err(|e| JsValue::from_str(&e.to_string()))
}

#[wasm_bindgen]
pub struct Engine {
    psk: Option<Zeroizing<Vec<u8>>>,
    clear: bool,
    sender: Option<Sender>,
    receiver: Receiver,
    scanner: scanner::Scanner,
    camera_buffer: Vec<u8>,
    manifest_matrix: Option<qr::Matrix>,
}
#[wasm_bindgen]
impl Engine {
    #[wasm_bindgen(constructor)]
    pub fn new(key: &str, clear: bool) -> std::result::Result<Engine, JsValue> {
        let psk = if clear {
            None
        } else {
            let b = hex::decode(key.trim())
                .map_err(|_| js_err("AUTH_FAILED: 64桁の16進鍵を入力してください".into()))?;
            if b.len() != 32 {
                return Err(js_err("AUTH_FAILED: 64桁の16進鍵を入力してください".into()));
            }
            Some(Zeroizing::new(b))
        };
        Ok(Self {
            psk,
            clear,
            sender: None,
            receiver: Receiver::new(),
            scanner: scanner::Scanner::default(),
            camera_buffer: Vec::new(),
            manifest_matrix: None,
        })
    }
    pub fn generate_key() -> std::result::Result<String, JsValue> {
        Ok(hex::encode(random::<32>().map_err(js_err)?))
    }
    pub fn start_send(
        &mut self,
        file: &[u8],
        name: &str,
        mime: &str,
        t: usize,
        compress: bool,
    ) -> std::result::Result<JsValue, JsValue> {
        self.manifest_matrix = None;
        self.sender = Some(
            Sender::new(
                file,
                name,
                mime,
                t,
                self.psk.as_deref().map(|v| v.as_slice()),
                compress,
            )
            .map_err(js_err)?,
        );
        self.snapshot()
    }
    pub fn next_qr(&mut self, now: f64) -> std::result::Result<JsValue, JsValue> {
        let s = self
            .sender
            .as_mut()
            .ok_or_else(|| js_err("送信未開始".into()))?;
        let frame = s.next(now).map_err(js_err)?;
        if frame[5] == 1
            && let Some(matrix) = &self.manifest_matrix
        {
            return js(matrix);
        }
        let matrix = qr::encode(&frame, s.manifest.t).map_err(js_err)?;
        if frame[5] == 1 {
            self.manifest_matrix = Some(matrix.clone());
        }
        js(&matrix)
    }
    pub fn next_frame(&mut self, now: f64) -> std::result::Result<Vec<u8>, JsValue> {
        self.sender
            .as_mut()
            .ok_or_else(|| js_err("送信未開始".into()))?
            .next(now)
            .map_err(js_err)
    }
    pub fn inspect(&mut self, bytes: &[u8]) -> std::result::Result<JsValue, JsValue> {
        self.ingest(bytes)?;
        self.snapshot()
    }
    pub fn ingest(&mut self, bytes: &[u8]) -> std::result::Result<bool, JsValue> {
        let f = Frame::decode(bytes, self.psk.as_deref().map(|v| v.as_slice())).map_err(js_err)?;
        if f.secure == self.clear {
            return Err(js_err(
                "AUTH_FAILED: プロファイルが設定と一致しません".into(),
            ));
        }
        self.receiver
            .inspect(f, bytes, self.psk.as_deref().map(|v| v.as_slice()))
            .map_err(js_err)?;
        Ok(self.receiver.result.is_some())
    }
    pub fn accept(&mut self) -> std::result::Result<JsValue, JsValue> {
        self.receiver.accept().map_err(js_err)?;
        self.snapshot()
    }
    pub fn reject(&mut self) {
        self.receiver = Receiver::new();
    }
    pub fn snapshot(&self) -> std::result::Result<JsValue, JsValue> {
        js(&self.receiver.snapshot(self.sender.as_ref()))
    }
    pub fn take_writes(&mut self) -> std::result::Result<JsValue, JsValue> {
        js(&std::mem::take(&mut self.receiver.writes))
    }
    pub fn scan(
        &mut self,
        rgba: &[u8],
        width: usize,
        height: usize,
    ) -> std::result::Result<JsValue, JsValue> {
        js(&self
            .scanner
            .scan(rgba, width, height, 0, 0, width, height, 0.0, true)
            .map_err(js_err)?
            .payloads)
    }
    pub fn scan_frame(
        &mut self,
        rgba: &[u8],
        width: usize,
        height: usize,
        now: f64,
    ) -> std::result::Result<JsValue, JsValue> {
        js(&self
            .scanner
            .scan(rgba, width, height, 0, 0, width, height, now, true)
            .map_err(js_err)?)
    }
    pub fn reserve_camera_buffer(
        &mut self,
        width: usize,
        height: usize,
    ) -> std::result::Result<usize, JsValue> {
        if width == 0 || height == 0 || width > 3840 || height > 2160 {
            return Err(js_err("BAD_FRAME: image dimensions".into()));
        }
        let length = width
            .checked_mul(height)
            .and_then(|n| n.checked_mul(4))
            .ok_or_else(|| js_err("BAD_FRAME: image dimensions".into()))?;
        self.camera_buffer.resize(length, 0);
        Ok(self.camera_buffer.as_mut_ptr() as usize)
    }
    pub fn scan_camera_buffer(
        &mut self,
        width: usize,
        height: usize,
        now: f64,
    ) -> std::result::Result<JsValue, JsValue> {
        js(&self
            .scanner
            .scan(
                &self.camera_buffer,
                width,
                height,
                0,
                0,
                width,
                height,
                now,
                true,
            )
            .map_err(js_err)?)
    }
    #[allow(clippy::too_many_arguments)]
    pub fn scan_region_buffer(
        &mut self,
        width: usize,
        height: usize,
        x: usize,
        y: usize,
        full_width: usize,
        full_height: usize,
        now: f64,
        full: bool,
    ) -> std::result::Result<JsValue, JsValue> {
        js(&self
            .scanner
            .scan(
                &self.camera_buffer,
                width,
                height,
                x,
                y,
                full_width,
                full_height,
                now,
                full,
            )
            .map_err(js_err)?)
    }
    pub fn result_bytes(&self) -> std::result::Result<Vec<u8>, JsValue> {
        self.receiver
            .result
            .as_ref()
            .map(|r| r.file.clone())
            .ok_or_else(|| js_err("検証済みファイルはありません".into()))
    }
}
