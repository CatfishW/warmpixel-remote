package update

import (
	"crypto/ed25519"
	"encoding/base64"
	"testing"
)

func TestNewer(t *testing.T) {
	cases := []struct {
		a, b string
		want bool
	}{
		{"0.2.0", "0.1.0", true}, {"0.10.0", "0.9.9", true}, {"1.0.0", "0.99.99", true},
		{"0.1.0", "0.1.0", false}, {"0.1.0", "0.2.0", false}, {"v0.2.1", "0.2.0", true}, {"0.2.0-rc1", "0.1.9", true},
	}
	for _, c := range cases {
		if got := Newer(c.a, c.b); got != c.want {
			t.Errorf("Newer(%q,%q)=%v", c.a, c.b, got)
		}
	}
}

func TestVerify(t *testing.T) {
	pub, priv, _ := ed25519.GenerateKey(nil)
	old := PublicKey
	PublicKey = base64.StdEncoding.EncodeToString(pub)
	defer func() { PublicKey = old }()
	body := []byte(`{"version":"0.2.0"}`)
	sig := base64.StdEncoding.EncodeToString(ed25519.Sign(priv, body))
	if err := Verify(body, []byte(sig+"\n")); err != nil {
		t.Fatal(err)
	}
	if Verify([]byte(`{"version":"9.9.9"}`), []byte(sig)) == nil {
		t.Fatal("tampered manifest accepted")
	}
}
