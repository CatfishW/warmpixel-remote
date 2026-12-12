package host

import "testing"

func TestViewControlAllowlist(t *testing.T) {
	for _, msg := range []string{"ping", "audio", "video", "kf", "recover-video", "bye"} {
		if !allowedInView(msg) {
			t.Fatalf("missing viewing command %s", msg)
		}
	}
	for _, msg := range []string{"clip", "privacy", "block", "power", "pair", "chat", "term.open", "term.size", "fs.list", "fs.get", "fs.put", "unknown"} {
		if allowedInView(msg) {
			t.Fatalf("view session allows %s", msg)
		}
	}
}
func TestPendingKeyframeSurvivesBackpressure(t *testing.T) {
	q := newVideoQueue()
	q.offer([]byte{1}, true, 1, 0)
	// Fill the remaining bounded FIFO slots with valid dependent deltas, then overflow.
	for ts := int64(2); ts <= videoQueueCap; ts++ {
		if req, drops := q.offer([]byte{byte(ts)}, false, ts, 0); req || drops != 0 {
			t.Fatalf("within-capacity delta %d dropped: req=%v drops=%d", ts, req, drops)
		}
	}
	request, drops := q.offer([]byte{9}, false, videoQueueCap+1, 0)
	f := q.take()
	if !request || drops != videoQueueCap || f == nil || !f.key || f.capture != 1 {
		t.Fatalf("valid recovery picture was discarded: req=%v drops=%d f=%+v", request, drops, f)
	}
	q.offer([]byte{10}, false, videoQueueCap+2, 0)
	if q.take() != nil {
		t.Fatal("broken inter-frame dependency was accepted")
	}
	q.offer([]byte{11}, true, videoQueueCap+3, 0)
	if f = q.take(); f == nil || !f.key {
		t.Fatal("encoder did not recover")
	}
}

func TestEncoderAdmissionPrecedesReferenceCreation(t *testing.T) {
	q := newVideoQueue()
	if !q.canEncode(true) || !q.canEncode(false) {
		t.Fatal("empty queue refused a capture")
	}
	q.offer([]byte{1}, true, 1, 0)
	if q.canEncode(true) {
		t.Fatal("slow path accepted capture with a pending frame")
	}
	if !q.canEncode(false) {
		t.Fatal("fast path refused async encoder headroom with 1 pending frame")
	}
	q.offer([]byte{2}, false, 2, 0)
	if q.canEncode(true) || q.canEncode(false) {
		t.Fatal("backpressured queue accepted a new raw frame")
	}
	frame1 := q.take()
	frame2 := q.take()
	if q.canEncode(true) || !q.canEncode(false) {
		t.Fatal("high-delay sender did not apply backpressure")
	}
	q.recycle(frame1)
	q.recycle(frame2)
	if !q.canEncode(true) {
		t.Fatal("sender did not resume capture")
	}
}
