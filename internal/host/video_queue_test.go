package host

import "testing"

func TestQueueOwnershipAndKeyframeRecovery(t *testing.T) {
	q := newVideoQueue()
	src := []byte{7}
	q.offer(src, true, 1, 0)
	src[0] = 9
	f := q.take()
	if f == nil || f.data[0] != 7 {
		t.Fatal("native buffer retained after callback")
	}
	// Up to videoQueueCap (3) delta frames buffer in FIFO order with 0 drops.
	for capTs := int64(2); capTs <= 4; capTs++ {
		req, dropped := q.offer([]byte{byte(capTs)}, false, capTs, 0)
		if req || dropped != 0 {
			t.Fatalf("frame %d unexpectedly dropped: req=%v dropped=%d", capTs, req, dropped)
		}
	}
	// 4th delta overflows capacity 3 -> flush stale chain and request recovery keyframe.
	request, dropped := q.offer(src, false, 5, 0)
	if !request || dropped != videoQueueCap+1 || q.take() != nil {
		t.Fatalf("overloaded queue retained a dependent frame: req=%v dropped=%d", request, dropped)
	}
	q.offer(src, false, 6, 0)
	if q.take() != nil {
		t.Fatal("accepted inter frame while awaiting keyframe")
	}
	q.recycle(f)
	q.offer(src, true, 7, 0)
	if f = q.take(); f == nil || f.capture != 7 {
		t.Fatal("recovery keyframe lost")
	}
	q.recycle(f)
}

func TestQueueFIFOBurstAndKeyframeSupersede(t *testing.T) {
	q := newVideoQueue()
	q.offer([]byte{1}, true, 1, 0)
	f1 := q.take()
	if !q.canEncode(false) {
		t.Fatal("normal path should allow encoding with 0 pending frames")
	}
	if q.canEncode(true) {
		t.Fatal("slow path should block encoding while sending")
	}
	q.offer([]byte{2}, false, 2, 0)
	if !q.canEncode(false) {
		t.Fatal("normal path should allow encoding with 1 pending frame (headroom for async HW encoder)")
	}
	q.offer([]byte{3}, false, 3, 0)
	if q.canEncode(false) {
		t.Fatal("normal path should apply backpressure at 2 pending frames")
	}
	q.recycle(f1)

	// Drain FIFO order and confirm ready channel stays signaled while frames remain.
	f2 := q.take()
	if f2 == nil || f2.capture != 2 {
		t.Fatalf("want frame 2, got %+v", f2)
	}
	select {
	case <-q.ready:
	default:
		t.Fatal("expected ready signal for remaining queued frame 3")
	}
	f3 := q.take()
	if f3 == nil || f3.capture != 3 {
		t.Fatalf("want frame 3, got %+v", f3)
	}
	q.recycle(f2)
	q.recycle(f3)

	// Fresh keyframe supersedes older queued delta frames immediately.
	q.offer([]byte{10}, false, 10, 0)
	q.offer([]byte{11}, false, 11, 0)
	req, dropped := q.offer([]byte{12}, true, 12, 0)
	if req || dropped != 2 || !q.hasPendingKey() {
		t.Fatalf("keyframe supersede failed: req=%v dropped=%d hasKey=%v", req, dropped, q.hasPendingKey())
	}
	fk := q.take()
	if fk == nil || !fk.key || fk.capture != 12 || q.take() != nil {
		t.Fatalf("expected only superseding keyframe 12, got %+v", fk)
	}
}

func TestQueueResetClearsStaleFramesAndRequiresFreshKeyframe(t *testing.T) {
	q := newVideoQueue()
	q.offer([]byte{1}, true, 100, 0)
	q.offer([]byte{2}, false, 200, 0)

	q.reset()
	if q.take() != nil {
		t.Fatal("reset queue must discard stale frames from previous capture")
	}
	req, dropped := q.offer([]byte{3}, false, 300, 0)
	if !req || dropped != 1 || q.take() != nil {
		t.Fatalf("reset queue must drop delta and immediately request keyframe: req=%v dropped=%d", req, dropped)
	}
	req, dropped = q.offer([]byte{4}, true, 400, 0)
	if req || dropped != 0 {
		t.Fatalf("fresh keyframe after reset failed: req=%v dropped=%d", req, dropped)
	}
	f := q.take()
	if f == nil || !f.key || f.capture != 400 {
		t.Fatalf("expected keyframe 400 after reset, got %+v", f)
	}
	// Oversized buffer (>4MB) should be released on recycle instead of retained forever.
	f.data = make([]byte, 5<<20)
	q.recycle(f)
	if cap(f.data) != 0 {
		t.Fatalf("expected oversized buffer to be released on recycle, cap=%d", cap(f.data))
	}
}
