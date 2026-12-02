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
	q.offer(src, false, 2, 0)
	request, dropped := q.offer(src, false, 3, 0)
	if !request || dropped != 2 || q.take() != nil {
		t.Fatal("overloaded queue retained a dependent frame")
	}
	q.offer(src, false, 4, 0)
	if q.take() != nil {
		t.Fatal("accepted inter frame while awaiting keyframe")
	}
	q.recycle(f)
	q.offer(src, true, 5, 0)
	if f = q.take(); f == nil || f.capture != 5 {
		t.Fatal("recovery keyframe lost")
	}
}
