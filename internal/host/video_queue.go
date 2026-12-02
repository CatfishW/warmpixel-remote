package host

import (
	"sync"
	"time"
)

// The native encoder lends its access unit only until the callback returns.
// One frame can be on the socket and one in this mailbox. After an overflow,
// resume on a keyframe so the decoder never sees an incomplete prediction chain.
type encodedFrame struct {
	data    []byte
	capture int64
	encode  int32
	key     bool
}
type videoQueue struct {
	mu             sync.Mutex
	ready          chan struct{}
	pending, spare *encodedFrame
	needKey        bool
	lastRequest    time.Time
}

func newVideoQueue() *videoQueue { return &videoQueue{ready: make(chan struct{}, 1), needKey: true} }

func (q *videoQueue) offer(data []byte, key bool, capture int64, encode int32) (request bool, dropped int) {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.pending != nil && q.pending.key && !key {
		q.needKey = true
		return q.requestLocked(), 1
	}
	if q.pending != nil {
		q.spare, q.pending = q.pending, nil
		q.needKey = true
		dropped++
	}
	if len(data) == 0 || len(data) > 16<<20 || (q.needKey && !key) {
		q.needKey = true
		return q.requestLocked(), dropped + 1
	}
	f := q.spare
	if f == nil {
		f = &encodedFrame{}
	}
	q.spare = nil
	f.data = append(f.data[:0], data...)
	f.key, f.capture, f.encode = key, capture, encode
	q.pending, q.needKey = f, false
	select {
	case q.ready <- struct{}{}:
	default:
	}
	return false, dropped
}
func (q *videoQueue) requestLocked() bool {
	if time.Since(q.lastRequest) < 500*time.Millisecond {
		return false
	}
	q.lastRequest = time.Now()
	return true
}
func (q *videoQueue) take() *encodedFrame {
	q.mu.Lock()
	defer q.mu.Unlock()
	f := q.pending
	q.pending = nil
	return f
}
func (q *videoQueue) recycle(f *encodedFrame) {
	q.mu.Lock()
	if q.spare == nil {
		q.spare = f
	}
	q.mu.Unlock()
}
