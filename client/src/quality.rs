use wasm_bindgen::prelude::*;

const LEVELS: [u32; 5] = [100, 83, 67, 50, 40];

/// Sample once per fresh one-second host report. Short bursts and static screens
/// should never restart capture. Only automatic resolution uses this controller.
#[wasm_bindgen]
#[derive(Default)]
pub struct AdaptiveVideo {
    level: usize,
    pressured: u8,
    headroom: u8,
    idle_headroom: u8,
    cooldown: u8,
    fps_limit: u32,
    motion: crate::motion::Motion,
    link_slow: u8,
    link_clear: u8,
    idle_link_clear: u8,
    link_cooldown: u8,
    min_rtt: f64,
    min_rtt_age: u8,
    excess_rtt_streak: u8,
}

#[wasm_bindgen]
impl AdaptiveVideo {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self::default()
    }

    pub fn reset(&mut self) {
        *self = Self::default();
    }

    #[wasm_bindgen(getter)]
    pub fn percent(&self) -> u32 {
        LEVELS[self.level]
    }

    pub fn delivery_fps(&self, requested: u32) -> u32 {
        let requested = self.motion.fps(requested);
        if self.fps_limit == 0 {
            requested
        } else {
            requested.min(self.fps_limit)
        }
    }

    /// Compatibility path for hosts without a native motion controller.
    pub fn motion_budget(
        &mut self,
        requested: u32,
        pixels: u32,
        target: u32,
        sent: u32,
        fps: u32,
        efficient: bool,
        congested: bool,
    ) -> bool {
        let before = self.delivery_fps(requested);
        self.motion
            .step(requested, pixels, target, sent, fps, efficient, congested);
        before != self.delivery_fps(requested)
    }

    pub fn reset_path(&mut self) {
        self.min_rtt = 0.0;
        self.min_rtt_age = 0;
        self.excess_rtt_streak = 0;
        self.link_slow = 0;
        self.link_clear = 0;
    }

    /// Track a 30-sample sliding min-RTT baseline so congestion decisions rely on
    /// excess queueing delay above baseline RTT rather than raw ping or brief spikes.
    pub fn observe_rtt(&mut self, rtt_ms: f64) {
        if !rtt_ms.is_finite() || rtt_ms <= 0.0 || rtt_ms > 5000.0 {
            return;
        }
        if self.min_rtt <= 0.0
            || rtt_ms <= self.min_rtt
            || (self.min_rtt_age >= 30 && rtt_ms - self.min_rtt < 35.0)
        {
            self.min_rtt = rtt_ms;
            self.min_rtt_age = 0;
        } else {
            self.min_rtt_age = self.min_rtt_age.saturating_add(1);
        }
        let excess = (rtt_ms - self.min_rtt).max(0.0);
        if excess >= 120.0 {
            self.excess_rtt_streak = self.excess_rtt_streak.saturating_add(1);
        } else {
            self.excess_rtt_streak = 0;
        }
    }

    fn excess_rtt_confirmed(&self) -> bool {
        self.excess_rtt_streak >= 2
    }

    /// Bandwidth estimates on a stationary screen are application-limited.
    /// Bitrate ABR absorbs moderate congestion first; require sustained motion
    /// and bitrate exhaustion or severe transport distress before cutting FPS.
    pub fn delivery(
        &mut self,
        requested: u32,
        actual: u32,
        pixels: f64,
        host_fps: f64,
        received: f64,
        sent_kbps: f64,
        bwe: f64,
        loss: f64,
        freeze: bool,
        drops: u32,
    ) -> bool {
        let desired = self.motion.fps(requested.clamp(1, 240));
        let fps = actual.clamp(1, desired);
        if self.link_cooldown > 0 {
            self.link_cooldown -= 1;
            return false;
        }
        let moving = host_fps >= 8.0 || drops >= 3;
        let queue_bloated = self.excess_rtt_confirmed();
        // Distinguish real transport freezes (packet loss, queue bloat, queue drops, or
        // fewer frames arriving than the host encoded) from host-side encoder/cadence
        // stalls on a clean 0%-loss link, so host-side pauses never lock out recovery.
        let transport_freeze =
            freeze && (loss >= 0.5 || queue_bloated || drops > 0 || received < host_fps * 0.85);
        // Bitrate-first QoS: let ABR lower bitrate down to ~0.035 bpp before cutting FPS,
        // and require visible transport distress or confirmed excess queueing delay so
        // application-limited GCC on a clean 0%-loss desktop never throttles FPS.
        let distressed = loss >= 0.5
            || transport_freeze
            || drops > 0
            || queue_bloated
            || received < host_fps * 0.85;
        let bpp_floor = pixels * fps as f64 * 0.035;
        let severe_bpp_floor = pixels * fps as f64 * 0.022;
        let saturated = bwe > 0.0
            && bwe * 1000.0 < bpp_floor
            && ((distressed && sent_kbps >= bwe * 0.70)
                || (sent_kbps >= bwe * 0.90 && bwe * 1000.0 < severe_bpp_floor));
        let slow = moving
            && (saturated
                || drops >= 3
                || loss >= 5.0
                || (loss >= 2.5 && received < host_fps * 0.85)
                || (queue_bloated && (received < host_fps * 0.85 || sent_kbps > 1_000.0))
                || (freeze && received < host_fps * 0.75));
        let bwe_ok = bwe <= 0.0
            || bwe * 1000.0 > pixels * fps as f64 * 0.055
            || (loss < 0.5
                && !transport_freeze
                && drops == 0
                && !queue_bloated
                && sent_kbps < bwe * 0.75);
        // On a change-driven desktop animating below the cap (e.g. 24-40 fps video/scrolling
        // under a 60/90 fps limit), received can never exceed host_fps; treat clean zero-drop
        // delivery matching host_fps (>= 90%) as spare headroom so fps_limit recovers promptly.
        let clean_moderate_delivery =
            host_fps > 0.0 && received >= host_fps * 0.90 && loss < 0.5 && drops == 0;
        let active_spare = moving
            && !slow
            && (received >= fps as f64 * 0.85 || clean_moderate_delivery)
            && loss < 1.0
            && !transport_freeze
            && !queue_bloated
            && bwe_ok;
        let quiet_clean = !moving
            && !slow
            && loss < 0.5
            && !transport_freeze
            && drops == 0
            && !queue_bloated
            && bwe_ok;
        if slow {
            self.link_slow = self.link_slow.saturating_add(1);
            self.link_clear = 0;
            self.idle_link_clear = 0;
        } else {
            self.link_slow = 0;
            if active_spare {
                self.link_clear = self.link_clear.saturating_add(1);
                self.idle_link_clear = 0;
            } else if quiet_clean && self.fps_limit > 0 {
                self.idle_link_clear = self.idle_link_clear.saturating_add(1);
            }
        }
        let levels = [15, 24, 30, 45, 60, 90, 120, 144, 165, 240];
        let next = if self.link_slow >= 3 {
            levels
                .iter()
                .copied()
                .rev()
                .find(|&v| v < fps && v <= fps * 4 / 5)
                .unwrap_or(15)
                .min(desired)
        } else if self.fps_limit > 0 && (self.link_clear >= 4 || self.idle_link_clear >= 5) {
            levels
                .iter()
                .copied()
                .find(|&v| v > fps)
                .unwrap_or(desired)
                .min(desired)
        } else {
            return false;
        };
        if next == fps {
            return false;
        }
        self.fps_limit = if next >= desired { 0 } else { next };
        self.link_slow = 0;
        self.link_clear = 0;
        self.idle_link_clear = 0;
        self.link_cooldown = 3;
        true
    }

    pub fn sample(
        &mut self,
        target: f64,
        host_fps: f64,
        host_ms: f64,
        decode_ms: f64,
        network_loss: f64,
    ) -> bool {
        if self.cooldown > 0 {
            self.cooldown -= 1;
            return false;
        }
        let target = target.clamp(15.0, 240.0);
        let period = 1000.0 / target;
        // High-Hz displays (120/144/165 Hz) have sub-9 ms frame periods while change-driven
        // desktop apps routinely update at 30-60 fps with normal 10-20 ms async GPU pipeline
        // latency. Floor encoder thresholds at a 60 Hz reference so high-Hz GPUs never
        // false-downscale crisp desktop text or stay trapped downscaled during moderate motion.
        let enc_period = period.max(16.67);
        let active = host_fps >= 8.0 && host_ms > 0.0;
        let queue_bloated = self.excess_rtt_confirmed();
        let throughput_short =
            host_fps < target * 0.72 && host_fps < 45.0 && host_ms > (1.35 * enc_period).max(28.0);
        let severe_encoder_stall =
            host_fps < target * 0.85 && host_fps < 30.0 && host_ms > (2.5 * enc_period).max(50.0);
        let decoder_overloaded = decode_ms > (1.5 * period).max(18.0);
        // Delay changes are handled by the sender and cadence controller.
        // Never resize a healthy stream just because the screen is change-driven.
        let severe_network = network_loss > 5.0 && target <= 24.0;
        let slow = active
            && (throughput_short || severe_encoder_stall || decoder_overloaded || severe_network);
        let host_healthy = host_ms <= (1.15 * enc_period).max(20.0);
        let decode_healthy = decode_ms < (0.90 * period).max(12.0);
        let active_spare = active
            && !slow
            && (host_fps >= target * 0.80 || host_healthy)
            && decode_healthy
            && network_loss < 1.0
            && !queue_bloated;
        // Never trap static desktop text at a reduced resolution once animation settles.
        let quiet_clean =
            !active && !slow && decode_ms < enc_period && network_loss < 1.0 && !queue_bloated;

        if slow {
            self.pressured = self.pressured.saturating_add(1);
            self.headroom = 0;
            self.idle_headroom = 0;
        } else {
            self.pressured = 0;
            if active_spare {
                self.headroom = self.headroom.saturating_add(1);
                self.idle_headroom = 0;
            } else if quiet_clean && self.level > 0 {
                self.idle_headroom = self.idle_headroom.saturating_add(1);
            }
        }
        if self.pressured >= 3 && self.level + 1 < LEVELS.len() {
            self.level += 1;
        } else if self.level > 0 && (self.headroom >= 6 || self.idle_headroom >= 6) {
            self.level -= 1;
        } else {
            return false;
        }
        self.cooldown = 3;
        self.pressured = 0;
        self.headroom = 0;
        self.idle_headroom = 0;
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn latency_trace_reduces_work_without_chasing_idle_fps() {
        let mut q = AdaptiveVideo::new();
        for _ in 0..40 {
            assert!(!q.sample(60., 2., 5., 3., 0.));
        }
        assert!(!q.sample(60., 17., 60.5, 3.4, 0.));
        assert!(!q.sample(60., 17., 60.5, 3.4, 0.));
        assert!(q.sample(60., 17., 60.5, 3.4, 0.));
        assert_eq!(q.percent(), 83);
        // 3 cooldown samples + 5 headroom samples -> 6th restores 100%.
        for _ in 0..8 {
            assert!(!q.sample(60., 60., 6., 2., 0.));
        }
        assert!(q.sample(60., 60., 6., 2., 0.));
        assert_eq!(q.percent(), 100);
    }

    #[test]
    fn async_pipeline_latency_at_healthy_high_fps_never_downscales() {
        let mut q = AdaptiveVideo::new();
        // 120 FPS stream (period 8.33 ms) with 14 ms async GPU pipeline latency
        // while sustaining full 118 FPS throughput must stay at 100% sharpness.
        for _ in 0..30 {
            assert!(!q.sample(120., 118., 14.0, 2.5, 0.));
        }
        assert_eq!(q.percent(), 100);
    }

    #[test]
    fn quiet_settled_desktop_recovers_from_downscale() {
        let mut q = AdaptiveVideo::new();
        for _ in 0..3 {
            q.sample(60., 18., 55.0, 3.0, 0.);
        }
        assert_eq!(q.percent(), 83);
        // Even when desktop animation stops (reading text, host_fps=0), resolution
        // must step back up to 100% instead of staying trapped downscaled forever.
        let mut recovered = false;
        for _ in 0..12 {
            if q.sample(60., 0., 0., 0., 0.) {
                recovered = true;
                break;
            }
        }
        assert!(recovered);
        assert_eq!(q.percent(), 100);
    }

    #[test]
    fn excess_rtt_above_baseline_blocks_premature_recovery_and_confirms_congestion() {
        let mut q = AdaptiveVideo::new();
        q.observe_rtt(20.0);
        q.observe_rtt(22.0);
        // Single spike is ignored until 2 consecutive samples confirm queue bloat.
        q.observe_rtt(180.0);
        assert!(!q.excess_rtt_confirmed());
        q.observe_rtt(185.0);
        assert!(q.excess_rtt_confirmed());
        for _ in 0..3 {
            q.delivery(60, 60, 2_073_600., 50., 30., 8000., 12000., 0., false, 0);
        }
        assert_eq!(q.delivery_fps(60), 45);
        // Clears once RTT returns to baseline.
        q.observe_rtt(24.0);
        assert!(!q.excess_rtt_confirmed());
    }
}

#[cfg(test)]
mod delivery_tests {
    use super::*;

    #[test]
    fn crowded_link_preserves_pixels_by_limiting_cadence() {
        let mut q = AdaptiveVideo::new();
        for _ in 0..30 {
            assert!(!q.delivery(60, 60, 3_000_000., 0., 0., 0., 2000., 0., false, 0));
        }
        for _ in 0..3 {
            q.delivery(60, 60, 3_000_000., 50., 18., 1900., 2000., 0., true, 0);
        }
        assert_eq!(q.delivery_fps(60), 45);
        assert_eq!(q.percent(), 100);
        for _ in 0..12 {
            q.delivery(60, 45, 3_000_000., 45., 45., 4000., 50000., 0., false, 0);
        }
        assert_eq!(q.delivery_fps(60), 60);
    }

    #[test]
    fn quiet_clean_desktop_recovers_fps_limit() {
        let mut q = AdaptiveVideo::new();
        for _ in 0..3 {
            q.delivery(60, 60, 3_000_000., 50., 18., 1900., 2000., 0., true, 0);
        }
        assert_eq!(q.delivery_fps(60), 45);
        // After the congestion clears and the screen settles, FPS cap recovers.
        for _ in 0..10 {
            q.delivery(60, 45, 3_000_000., 0., 0., 0., 25000., 0., false, 0);
        }
        assert_eq!(q.delivery_fps(60), 60);
    }

    #[test]
    fn app_limited_bwe_at_zero_loss_never_throttles_fps() {
        let mut q = AdaptiveVideo::new();
        // Simulates a clean 0%-loss desktop sending 1.2 Mbps with Pion GCC stuck at 1.7 Mbps.
        for _ in 0..10 {
            assert!(!q.delivery(60, 60, 3_822_336., 60., 60., 1200., 1700., 0., false, 0));
        }
        assert_eq!(q.delivery_fps(60), 60);
    }

    #[test]
    fn bitrate_first_holds_fps_while_abr_has_room() {
        let mut q = AdaptiveVideo::new();
        // 4K@60 with 22 Mbps BWE (~0.044 bpp) and slight 0.6% loss: ABR still has
        // plenty of room; do not drop FPS prematurely.
        for _ in 0..10 {
            assert!(!q.delivery(60, 60, 8_294_400., 60., 56., 18000., 22000., 0.6, false, 0));
        }
        assert_eq!(q.delivery_fps(60), 60);
    }

    #[test]
    fn host_side_encoder_stall_freeze_at_zero_loss_allows_fps_recovery() {
        let mut q = AdaptiveVideo::new();
        // First drop FPS limit due to a genuine transport stall.
        for _ in 0..3 {
            q.delivery(60, 60, 2_764_800., 50., 18., 1900., 2000., 0., true, 0);
        }
        assert_eq!(q.delivery_fps(60), 45);
        // Now transport is 0%-loss / low-RTT with 0 queue drops and every emitted frame
        // arrives (received == host_fps == 1.0), but receiver freezeCount ticks because
        // host only sent 1 fps: quiet_clean must still recover fps_limit back to 60.
        q.observe_rtt(18.0);
        q.observe_rtt(19.0);
        let mut recovered = false;
        for _ in 0..12 {
            if q.delivery(60, 45, 2_764_800., 1., 1., 100., 25000., 0., true, 0) {
                recovered = true;
                break;
            }
        }
        assert!(
            recovered,
            "fps_limit stayed locked out by host-side 0%-loss freeze"
        );
        assert_eq!(q.delivery_fps(60), 60);
    }

    #[test]
    fn high_hz_desktop_normal_pipeline_latency_never_downscales() {
        let mut q = AdaptiveVideo::new();
        // 144 Hz host scrolling a 40 fps desktop app with 14 ms async GPU pipeline
        // latency and 0% loss must stay at 100% sharpness (never 2560x1070 -> 2122x888).
        for _ in 0..20 {
            assert!(!q.sample(144., 40., 14.0, 3.0, 0.));
        }
        assert_eq!(q.percent(), 100);
    }

    #[test]
    fn transient_host_stall_recovers_resolution_on_144hz_moderate_motion() {
        let mut q = AdaptiveVideo::new();
        for _ in 0..3 {
            q.sample(144., 12., 120.0, 3.0, 0.);
        }
        assert_eq!(q.percent(), 83);
        // Once encoder latency returns to healthy 8 ms during normal 35 fps desktop
        // activity on a 144 Hz monitor, resolution must recover to 100%.
        let mut recovered = false;
        for _ in 0..12 {
            if q.sample(144., 35., 8.0, 2.5, 0.) {
                recovered = true;
                break;
            }
        }
        assert!(
            recovered,
            "144 Hz moderate motion stayed permanently downscaled at 83%"
        );
        assert_eq!(q.percent(), 100);
    }

    #[test]
    fn moderate_fps_content_recovers_fps_limit_on_clean_link() {
        let mut q = AdaptiveVideo::new();
        // Transient congestion drops 120 -> 90 -> 60.
        for _ in 0..3 {
            q.delivery(120, 120, 4_953_600., 90., 30., 1900., 2000., 0., true, 0);
        }
        assert_eq!(q.delivery_fps(120), 90);
        for _ in 0..6 {
            q.delivery(120, 90, 4_953_600., 70., 25., 1900., 2000., 0., true, 0);
        }
        assert_eq!(q.delivery_fps(120), 60);

        // Partial delivery (received=20 < 30*0.90) must NOT prematurely step up.
        for _ in 0..10 {
            assert!(!q.delivery(120, 60, 4_953_600., 30., 20., 8000., 60000., 0., false, 0));
        }
        assert_eq!(q.delivery_fps(120), 60);

        // Clean 0%-loss, 0-drop delivery of continuous 30 fps content (received == host_fps)
        // must recover fps_limit promptly from 60 -> 90 -> 120 without requiring idle screen.
        for _ in 0..10 {
            if q.delivery(120, 60, 4_953_600., 30., 30., 12000., 60000., 0., false, 0) {
                break;
            }
        }
        assert_eq!(q.delivery_fps(120), 90);
        for _ in 0..10 {
            if q.delivery(120, 90, 4_953_600., 30., 30., 12000., 60000., 0., false, 0) {
                break;
            }
        }
        assert_eq!(q.delivery_fps(120), 120);
    }
}
