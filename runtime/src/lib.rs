#![cfg_attr(all(feature = "freestanding", not(test)), no_std)]
use ed25519_dalek::{Signature, VerifyingKey};

#[cfg(all(feature = "freestanding", not(test)))]
#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    unsafe { abort() }
}

#[cfg(all(feature = "freestanding", not(test)))]
extern "C" {
    fn abort() -> !;
}

// Precompiled core can retain an unwind-table reference even with panic=abort.
// No language exception may cross the C ABI of this standalone archive.
#[cfg(all(feature = "freestanding", not(test)))]
#[no_mangle]
pub extern "C" fn rust_eh_personality() -> ! {
    unsafe { abort() }
}

#[cfg(any(target_os = "ios", test))]
mod assets;

/// Compute even output dimensions. Preserve aspect ratio, respect the host's
/// pixel dimensions and bound pixels processed per second on high-Hz displays.
#[no_mangle]
pub extern "C" fn wpr_video_size(
    w: u32,
    h: u32,
    viewport_w: u32,
    viewport_h: u32,
    fps: u32,
) -> u64 {
    let (w, h) = (u64::from(w.clamp(2, 32768)), u64::from(h.clamp(2, 32768)));
    let mut width = w;
    if viewport_w > 0 && viewport_h > 0 {
        width = width
            .min(viewport_w.into())
            .min(u64::from(viewport_h) * w / h);
    }
    let budget = (3840 * 2160u64).min(2560 * 1440 * 120 / u64::from(fps.clamp(1, 240)));
    width = width.min((budget * w / h).isqrt()).max(2);
    let height = (width * h / w).clamp(2, h) & !1;
    ((width & !1) << 32) | height
}

/// Retain roughly 500 ms of full-size media packets for NACK recovery across high-RTT relays.
#[no_mangle]
pub extern "C" fn wpr_history_packets(max_kbps: u32) -> u32 {
    (max_kbps.clamp(1, 500000) * 500 / (1180 * 8))
        .next_power_of_two()
        .clamp(1024, 16384)
}

/// Verify the exact wire bytes before parsing JSON.
/// # Safety
/// key, msg and sig must point to readable spans of 32, len and 64 bytes.
#[no_mangle]
pub unsafe extern "C" fn wpr_verify_ed25519(
    key: *const [u8; 32],
    msg: *const u8,
    len: usize,
    sig: *const [u8; 64],
) -> i32 {
    if key.is_null() || sig.is_null() || msg.is_null() || len == 0 || len > (1 << 20) {
        return 0;
    }
    let Ok(key) = VerifyingKey::from_bytes(&*key) else {
        return 0;
    };
    let data = core::slice::from_raw_parts(msg, len);
    i32::from(
        key.verify_strict(data, &Signature::from_bytes(&*sig))
            .is_ok(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn high_refresh_and_portrait_fit() {
        fn dims(v: u64) -> (u64, u64) {
            (v >> 32, v & 0xffff_ffff)
        }
        assert_eq!(
            dims(wpr_video_size(3440, 1440, 1920, 1080, 120)),
            (1920, 802)
        );
        let (w, h) = dims(wpr_video_size(2160, 3840, 0, 0, 240));
        assert!(w * h <= 2560 * 1440 / 2 && w % 2 == 0 && h % 2 == 0);
        assert_eq!(wpr_history_packets(24000), 2048);
        assert_eq!(wpr_history_packets(500000), 16384);
    }
}
