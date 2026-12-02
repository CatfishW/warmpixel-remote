package pake

import (
	"bytes"
	"encoding/hex"
	"testing"
)

func run(t *testing.T, pwC, pwH string) bool {
	t.Helper()
	sid := []byte("0123456789abcdef")
	ci := []byte("wpr1|123456789")
	c, err := New([]byte(pwC), ci, sid)
	if err != nil {
		t.Fatal(err)
	}
	h, err := New([]byte(pwH), ci, sid)
	if err != nil {
		t.Fatal(err)
	}
	kh, err := h.Key(c.Share, true)
	if err != nil {
		t.Fatal(err)
	}
	kc, err := c.Key(h.Share, false)
	if err != nil {
		t.Fatal(err)
	}
	tagH := Tag(kh, "host", c.Share, h.Share)
	return Equal(tagH, Tag(kc, "host", c.Share, h.Share)) && bytes.Equal(kh, kc)
}

func TestMatch(t *testing.T) {
	if !run(t, "AB3K9Q", "AB3K9Q") {
		t.Fatal("matching passwords must agree")
	}
	if run(t, "AB3K9Q", "AB3K9R") {
		t.Fatal("different passwords must not agree")
	}
}

func TestIdentityRejected(t *testing.T) {
	p, _ := New([]byte("x"), []byte("c"), []byte("s"))
	if _, err := p.Key(make([]byte, 32), true); err == nil {
		t.Fatal("identity share must be rejected")
	}
}

// TestVector prints the generator for a fixed input so the TypeScript port can
// be checked against it (web/src/net/pake.test.ts uses the same value).
func TestVector(t *testing.T) {
	g := Generator([]byte("AB3K9Q"), []byte("wpr1|123456789"), []byte("0123456789abcdef"))
	got := hex.EncodeToString(g.Encode(nil))
	t.Logf("generator vector: %s", got)
	if len(got) != 64 {
		t.Fatal("bad length")
	}
}
