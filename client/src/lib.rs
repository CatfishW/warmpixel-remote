//! Controller protocol shared by every Warmpixel Remote client. The browser
//! integration leaves encoded and decoded video on the platform WebRTC path.
mod auth;
#[cfg(target_arch = "wasm32")]
mod peer;
mod quality;

pub use auth::Handshake;
pub use quality::AdaptiveVideo;
