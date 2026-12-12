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
mod motion;

#[no_mangle]
pub extern "C" fn wpr_motion_step(
    mut state: motion::Motion,
    requested: u32,
    pixels: u32,
    budget: u32,
    sent: u32,
    fps: u32,
    efficient: u32,
    congested: u32,
) -> motion::Motion {
    state.step(
        requested,
        pixels,
        budget,
        sent,
        fps,
        efficient != 0,
        congested != 0,
    );
    state
}

/// Compute even output dimensions. Preserve aspect ratio, respect the host's
/// pixel dimensions, snap near-native viewports to exact 1:1 sharpness, and
/// bound extreme pixel rates within modern hardware encoder envelopes.
#[no_mangle]
pub extern "C" fn wpr_video_size(
    w: u32,
    h: u32,
    viewport_w: u32,
    viewport_h: u32,
    fps: u32,
) -> u64 {
    let (w, h) = (u64::from(w.clamp(2, 32768)), u64::from(h.clamp(2, 32768)));
    let fps = u64::from(fps.clamp(1, 240));
    // Modern HW encoders (Apple Silicon VT, NVENC, AMF, QSV) comfortably handle
    // 5K@60 (~885 Mpx/s), 4K@120 (~995 Mpx/s), MBP 3456x2234@120 (~926 Mpx/s),
    // 1440p@144/240, and 1080p@240 without forced fractional downscaling.
    let max_pixels = 5120 * 2880u64;
    let rate_budget = (3840 * 2160 * 120u64) / fps;
    let budget = max_pixels.min(rate_budget);

    let mut width = w;
    if viewport_w > 0 && viewport_h > 0 {
        width = width
            .min(viewport_w.into())
            .min(u64::from(viewport_h) * w / h);
        // Snap near-native viewports (within ~15%, e.g. browser chrome / dock bars)
        // to exact 1:1 native pixels so desktop text avoids fractional downscale blur,
        // while still honoring intentional adaptive downscales (<=83%).
        if width * 100 >= w * 85 && w * h <= budget {
            width = w;
        }
    }
    width = width.min((budget * w / h).isqrt()).max(2);
    if width * 100 >= w * 98 && w * h <= budget {
        width = w;
    }
    let even_w = (width & !1).max(2);
    let height = if even_w == (w & !1) {
        h & !1
    } else {
        (even_w * h / w).clamp(2, h) & !1
    };
    (even_w << 32) | height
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
        // Original/native high-clarity modes must never get fractionally downscaled
        // on 4K@60/120, 5K@60, MBP 16"@120, 1440p@144, or 1080p@240.
        assert_eq!(dims(wpr_video_size(3840, 2160, 0, 0, 60)), (3840, 2160));
        assert_eq!(dims(wpr_video_size(3840, 2160, 0, 0, 120)), (3840, 2160));
        assert_eq!(dims(wpr_video_size(5120, 2880, 0, 0, 60)), (5120, 2880));
        assert_eq!(dims(wpr_video_size(3456, 2234, 0, 0, 120)), (3456, 2234));
        assert_eq!(dims(wpr_video_size(2560, 1440, 0, 0, 144)), (2560, 1440));
        assert_eq!(dims(wpr_video_size(1920, 1080, 0, 0, 240)), (1920, 1080));

        // Near-native viewport (within ~15%, e.g. window chrome/dock) snaps to exact 1:1.
        assert_eq!(
            dims(wpr_video_size(2560, 1440, 2300, 1296, 60)),
            (2560, 1440)
        );
        // Intentional adaptive downscale (83%) must NOT be snapped back up to 1:1.
        assert_eq!(
            dims(wpr_video_size(2560, 1440, 2125, 1195, 60)),
            (2124, 1194)
        );

        let (w, h) = dims(wpr_video_size(2160, 3840, 0, 0, 240));
        assert!(w * h <= 3840 * 2160 / 2 && w % 2 == 0 && h % 2 == 0);
        assert_eq!(wpr_history_packets(24000), 2048);
        assert_eq!(wpr_history_packets(500000), 16384);
    }
}
