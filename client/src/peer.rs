use crate::auth::{binding, fingerprint, Handshake, Key};
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use hmac::Mac;
use js_sys::{Array, Promise};
use wasm_bindgen::{prelude::*, JsCast};
use wasm_bindgen_futures::{future_to_promise, JsFuture};
use web_sys::{
    RtcConfiguration, RtcDataChannel, RtcDataChannelInit, RtcDataChannelState, RtcDataChannelType,
    RtcPeerConnection, RtcSdpType, RtcSessionDescriptionInit,
};

const CHANNELS: [&str; 6] = ["ctl", "in", "key", "file", "term", "cur"];
const MOTION_BACKLOG: u32 = 40; // eight five-byte reports

#[wasm_bindgen]
pub struct BrowserPeer {
    connection: RtcPeerConnection,
    channels: Vec<RtcDataChannel>,
    offer: Option<(String, Key)>,
    pointer: Option<(u8, i32, i32)>,
    scroll: Option<(i32, i32)>,
}

#[wasm_bindgen]
impl BrowserPeer {
    #[wasm_bindgen(constructor)]
    pub fn new(
        auth: &mut Handshake,
        sdp: &str,
        tag: &str,
        config: &RtcConfiguration,
    ) -> Result<BrowserPeer, JsValue> {
        let key = auth.authenticate_offer(sdp, tag)?;
        let connection = RtcPeerConnection::new_with_configuration(config)?;
        let mut peer = Self {
            connection,
            channels: Vec::with_capacity(CHANNELS.len()),
            offer: Some((sdp.into(), key)),
            pointer: None,
            scroll: None,
        };
        for (id, label) in CHANNELS.iter().enumerate() {
            let init = RtcDataChannelInit::new();
            init.set_id(id as u16);
            init.set_negotiated(true);
            let reliable = id != 1 && id != 5;
            init.set_ordered(reliable);
            if !reliable {
                init.set_max_retransmits(0);
            }
            let channel = peer
                .connection
                .create_data_channel_with_data_channel_dict(label, &init);
            channel.set_binary_type(RtcDataChannelType::Arraybuffer);
            if id == 1 {
                channel.set_buffered_amount_low_threshold(10);
            }
            peer.channels.push(channel);
        }
        Ok(peer)
    }

    #[wasm_bindgen(getter)]
    pub fn connection(&self) -> RtcPeerConnection {
        self.connection.clone()
    }

    pub fn channel(&self, id: usize) -> Option<RtcDataChannel> {
        self.channels.get(id).cloned()
    }

    /// Only the locally generated SDP is signed. Move the single-use key into
    /// this promise so disconnecting during negotiation can free the peer.
    pub fn answer(&mut self) -> Result<Promise, JsValue> {
        let pc = self.connection.clone();
        let (sdp, key) = self.offer.take().ok_or("offer already consumed")?;
        Ok(future_to_promise(async move {
            let remote = RtcSessionDescriptionInit::new(RtcSdpType::Offer);
            remote.set_sdp(&sdp);
            JsFuture::from(pc.set_remote_description(&remote)).await?;
            let answer: RtcSessionDescriptionInit =
                JsFuture::from(pc.create_answer()).await?.unchecked_into();
            let sdp = answer.get_sdp().ok_or("empty local SDP")?;
            let fp = fingerprint(&sdp).ok_or("invalid local DTLS fingerprint")?;
            let tag = B64.encode(binding(&key, b"ctl", &fp).finalize().into_bytes());
            JsFuture::from(pc.set_local_description(&answer)).await?;
            Ok(Array::of2(&sdp.into(), &tag.into()).into())
        }))
    }

    /// Called directly from pointerrawupdate. Keep a single pending position
    /// or relative displacement, plus wheel displacement, when SCTP is busy.
    pub fn motion(&mut self, kind: u8, x: f64, y: f64) {
        if self.channels[1].ready_state() != RtcDataChannelState::Open {
            return;
        }
        let axis = |v: f64| -> i32 {
            if kind == 1 {
                (v.clamp(0., 1.) * 65535.).round() as i32
            } else {
                v.round().clamp(-32768., 32767.) as i32
            }
        };
        let (mut x, mut y) = (axis(x), axis(y));
        match kind {
            1 | 2 => {
                if let (2, Some((2, px, py))) = (kind, self.pointer) {
                    x = (px + x).clamp(-32768, 32767);
                    y = (py + y).clamp(-32768, 32767);
                }
                self.pointer = Some((kind, x, y));
            }
            3 => {
                let (px, py) = self.scroll.unwrap_or_default();
                self.scroll = Some(((px + x).clamp(-32768, 32767), (py + y).clamp(-32768, 32767)));
            }
            _ => return,
        }
        self.flush_motion();
    }

    pub fn flush_motion(&mut self) {
        let ch = &self.channels[1];
        if ch.buffered_amount() >= MOTION_BACKLOG || ch.ready_state() != RtcDataChannelState::Open {
            return;
        }
        if let Some((kind, x, y)) = self.pointer.take() {
            send_axes(ch, kind, x, y);
        }
        if let Some((x, y)) = self.scroll.take() {
            send_axes(ch, 3, x, y);
        }
    }
}

fn send_axes(ch: &RtcDataChannel, kind: u8, x: i32, y: i32) {
    let [xl, xh] = (x as u16).to_le_bytes();
    let [yl, yh] = (y as u16).to_le_bytes();
    let _ = ch.send_with_u8_array(&[kind, xl, xh, yl, yh]);
}

impl Drop for BrowserPeer {
    fn drop(&mut self) {
        self.connection.close();
    }
}
