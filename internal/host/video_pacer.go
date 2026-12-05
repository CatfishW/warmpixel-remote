package host

import (
	"golang.org/x/time/rate"
	"time"
)

// Pace RTP packet groups inline so keyframes and scene cuts never microburst
// Wi-Fi, 4G, or TURN router queues, while small interactive delta frames go out
// immediately with zero added delay.
const paceGroup = 3

type videoPacer struct {
	bucket *rate.Limiter
	timer  *time.Timer
	burst  int
}

func (p *videoPacer) wait(done <-chan struct{}, kbps int, burstPackets int, payloads [][]byte) bool {
	if kbps <= 0 {
		return true
	}
	bytes := 0
	for _, part := range payloads {
		bytes += len(part) + 64
	}
	if burstPackets < len(payloads) {
		burstPackets = len(payloads)
	}
	wantBurst := burstPackets * (rtpMTU + 64)
	if wantBurst < bytes {
		wantBurst = bytes
	}
	limit := rate.Limit(kbps) * 125 // kilobits/s to bytes/s
	if p.bucket == nil {
		p.bucket = rate.NewLimiter(limit, wantBurst)
		p.burst = wantBurst
	} else {
		if p.bucket.Limit() != limit {
			p.bucket.SetLimit(limit)
		}
		if p.burst != wantBurst {
			p.bucket.SetBurst(wantBurst)
			p.burst = wantBurst
		}
	}
	reservation := p.bucket.ReserveN(time.Now(), bytes)
	if !reservation.OK() {
		return false
	}
	delay := reservation.Delay()
	if delay <= 0 {
		return true
	}
	if p.timer == nil {
		p.timer = time.NewTimer(delay)
	} else {
		p.timer.Reset(delay)
	}
	select {
	case <-p.timer.C:
		return true
	case <-done:
		p.timer.Stop()
		return false
	}
}
