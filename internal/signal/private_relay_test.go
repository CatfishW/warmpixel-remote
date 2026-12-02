package signal

import (
	"crypto/hmac"
	"crypto/sha1"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestStandaloneRelayEnrollment(t *testing.T) {
	const invite = "only-for-this-test-enrollment"
	const secret = "only-for-this-test-rest-key"
	h, err := PrivateRelayCredentials("192.0.2.4", 3478, secret, invite, false)
	if err != nil {
		t.Fatal(err)
	}
	call := func(method, token, origin string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, "https://relay.example/api/relay/credentials", nil)
		r.Header.Set("Origin", origin)
		if token != "" {
			r.Header.Set("Authorization", "Bearer "+token)
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w
	}
	if call("POST", "", "https://remote.warmpix.com").Code != 401 {
		t.Fatal("missing invite accepted")
	}
	if call("POST", "different", "").Code != 401 {
		t.Fatal("wrong invite accepted")
	}
	if call("POST", invite, "https://untrusted.example").Code != 403 {
		t.Fatal("unexpected browser origin accepted")
	}
	if call("GET", invite, "").Code != http.StatusMethodNotAllowed {
		t.Fatal("credential issue must require POST")
	}
	if call("OPTIONS", "", "https://remote.warmpix.com").Code != 204 {
		t.Fatal("preflight failed")
	}
	w := call("POST", invite, "https://remote.warmpix.com")
	if w.Code != 200 || w.Header().Get("Cache-Control") != "no-store" || strings.Contains(w.Body.String(), secret) || strings.Contains(w.Body.String(), invite) {
		t.Fatal("invalid credential response")
	}
	var out struct {
		ICE     []ICEServer
		Expires int64
	}
	if json.Unmarshal(w.Body.Bytes(), &out) != nil || len(out.ICE) != 1 || out.Expires <= time.Now().Unix() {
		t.Fatal("invalid expiry/servers")
	}
	server := out.ICE[0]
	m := hmac.New(sha1.New, []byte(secret))
	m.Write([]byte(server.Username))
	if server.Credential != base64.StdEncoding.EncodeToString(m.Sum(nil)) || len(server.URLs) != 2 {
		t.Fatal("TURN credential mismatch")
	}
	if _, e := PrivateRelayCredentials("192.0.2.4", 3478, invite, invite, true); e == nil {
		t.Fatal("shared signing/enrollment secret accepted")
	}
}
