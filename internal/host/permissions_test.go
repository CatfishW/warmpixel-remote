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
	request, drops := q.offer([]byte{2}, false, 2, 0)
	f := q.take()
	if !request || drops != 1 || f == nil || !f.key || f.capture != 1 {
		t.Fatal("valid recovery picture was discarded")
	}
	q.offer([]byte{3}, false, 3, 0)
	if q.take() != nil {
		t.Fatal("broken inter-frame dependency was accepted")
	}
	q.offer([]byte{4}, true, 4, 0)
	if f = q.take(); f == nil || !f.key {
		t.Fatal("encoder did not recover")
	}
}

func TestEncoderAdmissionPrecedesReferenceCreation(t *testing.T) {
	q := newVideoQueue()
	if !q.canEncode(true) {
		t.Fatal("empty queue refused a capture")
	}
	q.offer([]byte{1}, true, 1, 0)
	if q.canEncode(true) || q.canEncode(false) {
		t.Fatal("full queue accepted a new raw frame")
	}
	frame := q.take()
	if q.canEncode(true) || !q.canEncode(false) {
		t.Fatal("high-delay sender did not apply backpressure")
	}
	q.recycle(frame)
	if !q.canEncode(true) {
		t.Fatal("sender did not resume capture")
	}
}
