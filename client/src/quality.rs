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
    cooldown: u8,
    fps_limit: u32,
    link_slow: u8,
    link_clear: u8,
    link_cooldown: u8,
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
        if self.fps_limit == 0 {
            requested
        } else {
            requested.min(self.fps_limit)
        }
    }

    /// Bandwidth estimates on a stationary screen are application-limited.
    /// Require motion and sustained pressure before spending fewer frames per second.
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
        let desired = requested.clamp(1, 240);
        let fps = actual.clamp(1, desired);
        if self.link_cooldown > 0 {
            self.link_cooldown -= 1;
            return false;
        }
        let moving = host_fps >= 6.0 || drops >= 3;
        let saturated =
            bwe > 0.0 && sent_kbps >= bwe * 0.65 && bwe * 1000.0 < pixels * fps as f64 * 0.055;
        let slow = moving
            && (saturated
                || drops >= 3
                || loss >= 5.0
                || (loss >= 2.5 && received < host_fps * 0.85)
                || (freeze && received < host_fps * 0.75));
        let spare = moving
            && !slow
            && received >= fps as f64 * 0.85
            && loss < 1.0
            && !freeze
            && bwe * 1000.0 > pixels * fps as f64 * 0.10;
        self.link_slow = if slow {
            self.link_slow.saturating_add(1)
        } else {
            0
        };
        self.link_clear = if spare {
            self.link_clear.saturating_add(1)
        } else {
            0
        };
        let levels = [15, 24, 30, 45, 60, 90, 120, 144, 165, 240];
        let next = if self.link_slow >= 3 {
            levels
                .iter()
                .copied()
                .rev()
                .find(|&v| v < fps && v <= fps * 4 / 5)
                .unwrap_or(15)
                .min(desired)
        } else if self.link_clear >= 8 && self.fps_limit > 0 {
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
        let period = 1000.0 / target.clamp(15.0, 240.0);
        let active = host_fps >= 6.0 && host_ms > 0.0;
        let cost = host_ms.max(decode_ms);
        let slow = active && (cost > 1.1 * period || network_loss > 4.5);
        let spare =
            active && host_fps >= target * 0.85 && cost < 0.55 * period && network_loss < 1.0;
        self.pressured = if slow {
            self.pressured.saturating_add(1)
        } else {
            0
        };
        self.headroom = if spare {
            self.headroom.saturating_add(1)
        } else {
            0
        };
        if self.pressured >= 3 && self.level + 1 < LEVELS.len() {
            self.level += 1;
        } else if self.headroom >= 10 && self.level > 0 {
            self.level -= 1;
        } else {
            return false;
        }
        self.cooldown = 3;
        self.pressured = 0;
        self.headroom = 0;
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
        for _ in 0..12 {
            assert!(!q.sample(60., 60., 6., 2., 0.));
        }
        assert!(q.sample(60., 60., 6., 2., 0.));
        assert_eq!(q.percent(), 100);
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
        for _ in 0..24 {
            q.delivery(60, 45, 3_000_000., 45., 45., 4000., 50000., 0., false, 0);
        }
        assert_eq!(q.delivery_fps(60), 60);
    }
}
