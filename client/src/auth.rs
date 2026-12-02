use base64::{engine::general_purpose::STANDARD as B64, Engine};
use curve25519_dalek::{
    ristretto::{CompressedRistretto, RistrettoPoint},
    scalar::Scalar,
    traits::IsIdentity,
};
use hmac::{Hmac, Mac};
use sha2::{Digest, Sha256, Sha512};
use wasm_bindgen::prelude::*;
use zeroize::Zeroizing;

type Mac256 = Hmac<Sha256>;
pub(crate) type Key = Zeroizing<[u8; 32]>;

fn hash(label: &[u8], fields: &[&[u8]]) -> [u8; 64] {
    let mut h = Sha512::new();
    h.update(label);
    for field in fields {
        h.update((field.len() as u16).to_be_bytes());
        h.update(field);
    }
    h.finalize().into()
}

fn mac(key: &Key, fields: &[&[u8]]) -> Mac256 {
    let mut h = Mac256::new_from_slice(&key[..]).expect("HMAC accepts a 32-byte key");
    for field in fields {
        h.update(field);
    }
    h
}

fn decode32(text: &str) -> Option<[u8; 32]> {
    if text.len() != 44 {
        return None;
    }
    let mut out = [0; 32];
    (B64.decode_slice(text, &mut out).ok()? == out.len()).then_some(out)
}

/// The protocol binds one SHA-256 certificate identity across all bundled
/// media sections. Session-level attributes are inherited by media sections.
#[cfg(any(test, target_arch = "wasm32"))]
pub(crate) fn fingerprint(sdp: &str) -> Option<String> {
    if sdp.len() > 128 * 1024 {
        return None;
    }
    let mut identity: Option<String> = None;
    let mut session_fp = false;
    let mut media = false;
    let mut covered = false;
    for line in sdp.lines().map(str::trim) {
        if line.starts_with("m=") {
            if media && !covered {
                return None;
            }
            media = true;
            covered = session_fp;
            continue;
        }
        let Some(attr) = line.strip_prefix("a=fingerprint:") else {
            continue;
        };
        let mut parts = attr.split_ascii_whitespace();
        let algo = parts.next()?;
        let digest = parts.next()?;
        if !algo.eq_ignore_ascii_case("sha-256")
            || parts.next().is_some()
            || digest.len() != 95
            || !digest
                .split(':')
                .all(|p| p.len() == 2 && p.bytes().all(|b| b.is_ascii_hexdigit()))
        {
            return None;
        }
        let current = format!("sha-256 {}", digest.to_ascii_lowercase());
        if identity.as_ref().is_some_and(|id| *id != current) {
            return None;
        }
        identity = Some(current);
        covered = true;
        if !media {
            session_fp = true;
        }
    }
    if media && covered {
        identity
    } else {
        None
    }
}

#[cfg(any(test, target_arch = "wasm32"))]
pub(crate) fn binding(key: &Key, role: &[u8], fp: &str) -> Mac256 {
    mac(key, &[b"fp|", role, b"|", fp.as_bytes()])
}

struct Candidate {
    kind: String,
    secret: Zeroizing<Scalar>,
    share: [u8; 32],
}

#[wasm_bindgen]
pub struct Handshake {
    sid: [u8; 16],
    channel: Vec<u8>,
    pending: Vec<Candidate>,
    confirmed: bool,
    pub(crate) key: Option<Key>,
}

#[wasm_bindgen]
impl Handshake {
    #[wasm_bindgen(constructor)]
    pub fn new(host: &str) -> Result<Handshake, String> {
        if host.len() != 9 || !host.bytes().all(|b| b.is_ascii_digit()) {
            return Err("设备代码应为九位数字".into());
        }
        let mut sid = [0; 16];
        getrandom::getrandom(&mut sid).map_err(|_| "系统随机数不可用")?;
        Ok(Self {
            sid,
            channel: format!("wpr1|{host}").into_bytes(),
            pending: Vec::new(),
            key: None,
            confirmed: false,
        })
    }

    /// Bind the requested permission to the password exchange before creating shares.
    pub fn restrict_to_view(&mut self) -> Result<(), String> {
        if self.confirmed || !self.pending.is_empty() {
            return Err("会话验证已开始".into());
        }
        if !self.channel.ends_with(b"|view") {
            self.channel.extend_from_slice(b"|view");
        }
        Ok(())
    }

    #[wasm_bindgen(getter)]
    pub fn id(&self) -> String {
        self.sid.iter().map(|v| format!("{v:02x}")).collect()
    }

    pub fn add(&mut self, kind: &str, password: &str) -> Result<String, String> {
        if self.confirmed
            || self.pending.len() >= 5
            || kind.len() > 64
            || password.len() > u16::MAX as usize
        {
            return Err("无效的验证方式".into());
        }
        let mut seed = Zeroizing::new([0; 64]);
        let secret = loop {
            getrandom::getrandom(&mut seed[..]).map_err(|_| "系统随机数不可用")?;
            let scalar = Scalar::from_bytes_mod_order_wide(&seed);
            if scalar != Scalar::ZERO {
                break Zeroizing::new(scalar);
            }
        };
        let basis = Zeroizing::new(hash(
            b"WPR-CPACE-v1",
            &[password.as_bytes(), &self.channel, &self.sid],
        ));
        let share = (RistrettoPoint::from_uniform_bytes(&basis) * *secret)
            .compress()
            .to_bytes();
        self.pending.push(Candidate {
            kind: kind.into(),
            secret,
            share,
        });
        Ok(B64.encode(share))
    }

    /// On success the ephemeral scalars for every candidate are erased.
    pub fn confirm(&mut self, kind: &str, host_share: &str, host_tag: &str) -> Option<String> {
        let candidate = self.pending.iter().find(|p| p.kind == kind)?;
        let yh = decode32(host_share)?;
        let peer = CompressedRistretto(yh).decompress()?;
        if peer.is_identity() {
            return None;
        }
        let shared = Zeroizing::new((peer * *candidate.secret).compress().to_bytes());
        let digest = Zeroizing::new(hash(
            b"WPR-ISK-v1",
            &[&self.sid, &shared[..], &candidate.share, &yh],
        ));
        let key = Zeroizing::new(digest[..32].try_into().ok()?);
        mac(&key, &[b"host", &candidate.share, &yh])
            .verify_slice(&decode32(host_tag)?)
            .ok()?;
        let tag = B64.encode(
            mac(&key, &[b"ctl", &candidate.share, &yh])
                .finalize()
                .into_bytes(),
        );
        self.pending.clear();
        self.confirmed = true;
        self.key = Some(key);
        Some(tag)
    }
}

impl Handshake {
    #[cfg(any(test, target_arch = "wasm32"))]
    pub(crate) fn authenticate_offer(&mut self, sdp: &str, tag: &str) -> Result<Key, String> {
        let key = self.key.take().ok_or("尚未验证对方身份")?;
        let fp = fingerprint(sdp).ok_or("无效的 DTLS 证书指纹")?;
        binding(&key, b"host", &fp)
            .verify_slice(&decode32(tag).ok_or("无效的指纹签名")?)
            .map_err(|_| "DTLS 证书指纹验证失败")?;
        Ok(key)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compatible_with_legacy_generator() {
        let bytes = hash(
            b"WPR-CPACE-v1",
            &[b"AB3K9Q", b"wpr1|123456789", b"0123456789abcdef"],
        );
        let actual: String = RistrettoPoint::from_uniform_bytes(&bytes)
            .compress()
            .as_bytes()
            .iter()
            .map(|v| format!("{v:02x}"))
            .collect();
        assert_eq!(
            actual,
            "6670e38fd939d35e415a977c9b9bf644b7ba3ce1aa3feb273f40732422826c6d"
        );
    }

    #[test]
    fn one_time_confirmation_and_identity_binding() {
        let mut session = Handshake::new("123456789").unwrap();
        let yc = decode32(&session.add("temp", "AB3K9Q").unwrap()).unwrap();
        let scalar = Scalar::from(17u32);
        let basis = hash(
            b"WPR-CPACE-v1",
            &[b"AB3K9Q", b"wpr1|123456789", &session.sid],
        );
        let yh = (RistrettoPoint::from_uniform_bytes(&basis) * scalar)
            .compress()
            .to_bytes();
        let shared = (CompressedRistretto(yc).decompress().unwrap() * scalar)
            .compress()
            .to_bytes();
        let hash = hash(b"WPR-ISK-v1", &[&session.sid, &shared, &yc, &yh]);
        let key = Zeroizing::new(hash[..32].try_into().unwrap());
        let ht = B64.encode(mac(&key, &[b"host", &yc, &yh]).finalize().into_bytes());
        assert!(session.confirm("temp", &B64.encode([0; 32]), &ht).is_none());
        let ct = session.confirm("temp", &B64.encode(yh), &ht).unwrap();
        assert!(mac(&key, &[b"ctl", &yc, &yh])
            .verify_slice(&decode32(&ct).unwrap())
            .is_ok());
        assert!(session.confirm("temp", &B64.encode(yh), &ht).is_none());
        let fp = format!("sha-256 {}", vec!["ab"; 32].join(":"));
        let sdp = format!("a=fingerprint:{fp}\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n");
        let tag = B64.encode(binding(&key, b"host", &fp).finalize().into_bytes());
        assert!(session.authenticate_offer(&sdp, &tag).is_ok());
        assert!(session.authenticate_offer(&sdp, &tag).is_err());
    }

    #[test]
    fn every_transport_has_the_same_identity() {
        let fp = format!("sha-256 {}", vec!["FF"; 32].join(":"));
        let line = format!("a=fingerprint:{fp}\r\n");
        let media = "m=video 9 UDP/TLS/RTP/SAVPF 96\r\n";
        assert!(fingerprint(&format!("{media}{line}{media}{line}")).is_some());
        assert!(fingerprint(&format!("{media}{line}{media}")).is_none());
        assert!(
            fingerprint(&format!("{media}{line}{media}{}", line.replace("FF", "00"))).is_none()
        );
    }
}

#[cfg(test)]
mod permission_tests {
    use super::*;
    #[test]
    fn view_permission_is_part_of_the_handshake_domain() {
        let mut view = Handshake::new("123456789").unwrap();
        view.restrict_to_view().unwrap();
        assert_eq!(view.channel, b"wpr1|123456789|view");
        let basis = hash(b"WPR-CPACE-v1", &[b"sample", &view.channel, &view.sid]);
        assert_ne!(
            basis,
            hash(b"WPR-CPACE-v1", &[b"sample", b"wpr1|123456789", &view.sid])
        );
        view.add("temp", "sample").unwrap();
        assert!(view.restrict_to_view().is_err());
    }
}
