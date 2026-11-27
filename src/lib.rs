pub mod object;
mod qr;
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
    scanner: qr::Scanner,
    camera_buffer: Vec<u8>,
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
            scanner: qr::Scanner::default(),
            camera_buffer: Vec::new(),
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
        js(&qr::encode(&frame, s.manifest.t).map_err(js_err)?)
    }
    pub fn next_frame(&mut self, now: f64) -> std::result::Result<Vec<u8>, JsValue> {
        self.sender
            .as_mut()
            .ok_or_else(|| js_err("送信未開始".into()))?
            .next(now)
            .map_err(js_err)
    }
    pub fn inspect(&mut self, bytes: &[u8]) -> std::result::Result<JsValue, JsValue> {
        let f = Frame::decode(bytes, self.psk.as_deref().map(|v| v.as_slice())).map_err(js_err)?;
        if f.secure == self.clear {
            return Err(js_err(
                "AUTH_FAILED: プロファイルが設定と一致しません".into(),
            ));
        }
        self.receiver
            .inspect(f, bytes, self.psk.as_deref().map(|v| v.as_slice()))
            .map_err(js_err)?;
        self.snapshot()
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
            .scan(rgba, width, height, 0.0)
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
            .scan(rgba, width, height, now)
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
            .scan(&self.camera_buffer, width, height, now)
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
