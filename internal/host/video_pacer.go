package host

import (
	"golang.org/x/time/rate"
	"time"
)

// Pace small RTP groups inline on a high-delay path. The native encoder never
// waits on this limiter, and the sender never builds an unbounded packet queue.
const paceGroup = 3

type videoPacer struct {
	bucket *rate.Limiter
	timer  *time.Timer
}

func (p *videoPacer) wait(done <-chan struct{}, kbps int, payloads [][]byte) bool {
	if kbps <= 0 {
		return true
	}
	bytes := 0
	for _, part := range payloads {
		bytes += len(part) + 64
	}
	limit := rate.Limit(kbps) * 125 // kilobits/s to bytes/s
	if p.bucket == nil {
		p.bucket = rate.NewLimiter(limit, paceGroup*(rtpMTU+64))
	} else if p.bucket.Limit() != limit {
		p.bucket.SetLimit(limit)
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
