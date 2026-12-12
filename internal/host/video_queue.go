package host

import (
	"sync"
	"time"
)

// The native encoder lends its access unit only until the callback returns.
// One frame can be on the socket and up to videoQueueCap (3) frames can buffer
// in FIFO order so short Wi-Fi/WAN pacing bursts never break the P-frame chain
// or trigger IDR storms. On genuine sustained overflow, flush and resume on a
// keyframe so the decoder never sees an incomplete prediction chain.
const videoQueueCap = 3

type encodedFrame struct {
	data    []byte
	capture int64
	encode  int32
	key     bool
}

type videoQueue struct {
	mu          sync.Mutex
	ready       chan struct{}
	ring        [videoQueueCap]*encodedFrame
	head        int
	count       int
	spares      []*encodedFrame
	needKey     bool
	sending     bool
	lastRequest time.Time
}

func newVideoQueue() *videoQueue {
	return &videoQueue{
		ready:   make(chan struct{}, 1),
		spares:  make([]*encodedFrame, 0, videoQueueCap+1),
		needKey: true,
	}
}

func (q *videoQueue) allocLocked() *encodedFrame {
	if n := len(q.spares); n > 0 {
		f := q.spares[n-1]
		q.spares[n-1] = nil
		q.spares = q.spares[:n-1]
		return f
	}
	return &encodedFrame{}
}

func (q *videoQueue) putSpareLocked(f *encodedFrame) {
	if f == nil {
		return
	}
	if cap(f.data) > 4<<20 {
		f.data = nil
	} else {
		f.data = f.data[:0]
	}
	f.key = false
	if len(q.spares) < videoQueueCap+1 {
		q.spares = append(q.spares, f)
	}
}

// reset discards queued frames from a superseded capture generation and forces
// the next stream to resume cleanly on a fresh keyframe.
func (q *videoQueue) reset() {
	q.mu.Lock()
	q.clearLocked()
	q.needKey = true
	q.lastRequest = time.Time{}
	q.mu.Unlock()
}

func (q *videoQueue) clearLocked() int {
	dropped := q.count
	for i := 0; i < q.count; i++ {
		idx := (q.head + i) % videoQueueCap
		q.putSpareLocked(q.ring[idx])
		q.ring[idx] = nil
	}
	q.head = 0
	q.count = 0
	return dropped
}

func (q *videoQueue) signalLocked() {
	select {
	case q.ready <- struct{}{}:
	default:
	}
}

func (q *videoQueue) offer(data []byte, key bool, capture int64, encode int32) (request bool, dropped int) {
	q.mu.Lock()
	defer q.mu.Unlock()
	if len(data) == 0 || len(data) > 16<<20 {
		q.needKey = true
		return q.requestLocked(), 1
	}
	if key {
		// A fresh keyframe supersedes any older queued frames to keep latency low.
		dropped = q.clearLocked()
		f := q.allocLocked()
		f.data = append(f.data[:0], data...)
		f.key, f.capture, f.encode = true, capture, encode
		q.ring[0] = f
		q.head = 0
		q.count = 1
		q.needKey = false
		q.signalLocked()
		return false, dropped
	}
	if q.needKey {
		return q.requestLocked(), 1
	}
	if q.count >= videoQueueCap {
		// Sustained overflow: preserve a pending recovery keyframe at the head
		// while dropping dependent delta frames so no broken reference chain is sent.
		head := q.ring[q.head]
		if head != nil && head.key {
			dropped = q.count // (q.count - 1) queued deltas + incoming delta
			for i := 1; i < q.count; i++ {
				idx := (q.head + i) % videoQueueCap
				q.putSpareLocked(q.ring[idx])
				q.ring[idx] = nil
			}
			q.ring[q.head] = nil
			q.ring[0] = head
			q.head = 0
			q.count = 1
		} else {
			dropped = q.clearLocked() + 1
		}
		q.needKey = true
		return q.requestLocked(), dropped
	}
	f := q.allocLocked()
	f.data = append(f.data[:0], data...)
	f.key, f.capture, f.encode = false, capture, encode
	q.ring[(q.head+q.count)%videoQueueCap] = f
	q.count++
	q.signalLocked()
	return false, 0
}

func (q *videoQueue) requestLocked() bool {
	if time.Since(q.lastRequest) < 500*time.Millisecond {
		return false
	}
	q.lastRequest = time.Now()
	return true
}

// Discard raw capture work before compression so references stay decodable.
// On fast/normal paths, leave 1 slot of headroom for async HW encoders with 2
// frames in flight; on slow/congested paths, allow at most 1 frame in flight.
func (q *videoQueue) canEncode(slow bool) bool {
	q.mu.Lock()
	defer q.mu.Unlock()
	if slow {
		return q.count == 0 && !q.sending
	}
	return q.count < videoQueueCap-1
}

func (q *videoQueue) hasPendingKey() bool {
	q.mu.Lock()
	defer q.mu.Unlock()
	for i := 0; i < q.count; i++ {
		if f := q.ring[(q.head+i)%videoQueueCap]; f != nil && f.key {
			return true
		}
	}
	return false
}

func (q *videoQueue) take() *encodedFrame {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.count == 0 {
		return nil
	}
	f := q.ring[q.head]
	q.ring[q.head] = nil
	q.head = (q.head + 1) % videoQueueCap
	q.count--
	q.sending = true
	if q.count > 0 {
		q.signalLocked()
	}
	return f
}

func (q *videoQueue) recycle(f *encodedFrame) {
	q.mu.Lock()
	q.sending = false
	q.putSpareLocked(f)
	q.mu.Unlock()
}
