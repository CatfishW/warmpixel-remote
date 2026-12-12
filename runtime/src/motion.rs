//! Shared by the native sender and the Wasm receiver (for legacy senders).
//! One step per complete host report. Only the encoder rate changes, never the size.
#[derive(Default, Copy, Clone)]
#[repr(C)]
pub struct Motion {
    pub limit: u32, // zero = no extra limit
    pressure: u32,
    spare: u32,
}

impl Motion {
    pub fn fps(&self, requested: u32) -> u32 {
        if self.limit == 0 {
            requested
        } else {
            requested.min(self.limit)
        }
    }

    pub fn step(
        &mut self,
        requested: u32,
        pixels: u32,
        budget_kbps: u32,
        sent_kbps: u32,
        sent_fps: u32,
        efficient: bool,
        congested: bool,
    ) -> u32 {
        let requested = requested.clamp(1, 240);
        let current = self.fps(requested);
        if requested <= 30 || pixels == 0 || budget_kbps == 0 {
            *self = Self::default();
            return requested;
        }

        // Tunable bits/pixel/frame budget, in thousandths. Use the encoder's
        // available budget, never the (often tiny) output of an idle desktop.
        let cost = u64::from(pixels) * if efficient { 65 } else { 90 };
        let affordable = u64::from(budget_kbps) * 1_000_000 / cost;
        let active = sent_fps >= 12
            && (congested || u64::from(sent_kbps) * 100 >= u64::from(budget_kbps) * 65);
        let under = active && affordable * 100 < u64::from(current) * 90;
        let spare = !congested && affordable * 100 >= u64::from(current) * 115;
        self.pressure = if under {
            self.pressure.saturating_add(1)
        } else {
            0
        };
        self.spare = if spare {
            self.spare.saturating_add(1)
        } else {
            0
        };
        const TIERS: [u32; 11] = [30, 45, 60, 72, 90, 120, 144, 165, 180, 200, 240];
        let next = if self.pressure >= 2 {
            TIERS
                .into_iter()
                .rev()
                .find(|&v| u64::from(v) <= affordable)
                .unwrap_or(30)
        } else if self.limit != 0 && self.spare >= 5 {
            // Require headroom for the next step too. Don't oscillate at a tier boundary.
            let up = TIERS
                .into_iter()
                .find(|&v| v > current)
                .unwrap_or(requested)
                .min(requested);
            if affordable * 100 < u64::from(up) * 105 {
                return current;
            }
            up
        } else {
            return current;
        };
        self.limit = if next >= requested { 0 } else { next };
        self.pressure = 0;
        self.spare = 0;
        self.fps(requested)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn motion_trace_preserves_details_without_following_idle_bitrate() {
        let mut m = Motion::default();
        let pixels = 1990 * 1242;
        for _ in 0..30 {
            assert_eq!(m.step(240, pixels, 22600, 600, 80, false, false), 240);
        }
        assert_eq!(m.step(240, pixels, 22600, 18500, 238, false, false), 240);
        for _ in 0..10 {
            assert_eq!(m.step(240, pixels, 22600, 18500, 238, false, false), 90);
        }
        for _ in 0..10 {
            assert_eq!(m.step(240, pixels, 80000, 3000, 0, false, true), 90);
        }
        for _ in 0..35 {
            m.step(240, pixels, 80000, 40000, 90, false, false);
        }
        assert_eq!(m.fps(240), 240);
    }

    #[test]
    fn efficient_codec_and_low_refresh_limits() {
        let mut m = Motion::default();
        for _ in 0..3 {
            m.step(240, 1990 * 1242, 22600, 18500, 238, true, false);
        }
        assert_eq!(m.fps(240), 120);
        for _ in 0..3 {
            m.step(240, 3840 * 2160, 2000, 1800, 116, true, true);
        }
        assert_eq!(m.fps(240), 30);
        assert_eq!(m.step(15, 3840 * 2160, 2000, 1800, 15, false, true), 15);
    }
}
