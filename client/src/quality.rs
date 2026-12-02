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
        let slow = active && (cost > 1.1 * period || network_loss > 3.0);
        let spare =
            active && host_fps >= target * 0.85 && cost < 0.52 * period && network_loss < 0.5;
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
        } else if self.headroom >= 15 && self.level > 0 {
            self.level -= 1;
        } else {
            return false;
        }
        self.cooldown = 5;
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
        for _ in 0..19 {
            assert!(!q.sample(60., 60., 6., 2., 0.));
        }
        assert!(q.sample(60., 60., 6., 2., 0.));
        assert_eq!(q.percent(), 100);
    }
}
