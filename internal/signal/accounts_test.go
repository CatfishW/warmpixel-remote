package signal

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"
)

func TestAccountRegisterCORSAndLoopbackLimit(t *testing.T) {
	st, err := OpenStore(filepath.Join(t.TempDir(), "wpr.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	hub := NewHub(Config{Store: st, TrustProxy: true})
	mux := http.NewServeMux()
	if err := hub.RegisterAccountAPI(mux); err != nil {
		t.Fatal(err)
	}

	// Preflight must return 204 with exactly one Access-Control-Allow-Origin header.
	opt := httptest.NewRequest(http.MethodOptions, "/api/account/register", nil)
	opt.Header.Set("Origin", "https://remote.warmpix.com")
	optRec := httptest.NewRecorder()
	mux.ServeHTTP(optRec, opt)
	if optRec.Code != 204 {
		t.Fatalf("OPTIONS status = %d, want 204", optRec.Code)
	}
	if vals := optRec.Header().Values("Access-Control-Allow-Origin"); len(vals) != 1 || vals[0] != "*" {
		t.Fatalf("Access-Control-Allow-Origin = %v, want single [*]", vals)
	}

	// Non-POST must return 405 rather than 429.
	getReq := httptest.NewRequest(http.MethodGet, "/api/account/register", nil)
	getRec := httptest.NewRecorder()
	mux.ServeHTTP(getRec, getReq)
	if getRec.Code != http.StatusMethodNotAllowed {
		t.Fatalf("GET status = %d, want 405", getRec.Code)
	}

	// Register, conflict, login, and loopback proxy burst (>10 users via nginx SNI 127.0.0.1).
	authHex := hex.EncodeToString(bytes.Repeat([]byte{0xab}, 32))
	for i := 0; i < 15; i++ {
		user := "user_" + string(rune('a'+i)) + "01"
		body, _ := json.Marshal(map[string]string{"user": user, "auth": authHex})
		req := httptest.NewRequest(http.MethodPost, "/api/account/register", bytes.NewReader(body))
		req.RemoteAddr = "127.0.0.1:41234"
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		if rec.Code != 200 {
			t.Fatalf("register #%d (%s) status = %d body=%s", i, user, rec.Code, rec.Body.String())
		}
		if vals := rec.Header().Values("Access-Control-Allow-Origin"); len(vals) != 1 {
			t.Fatalf("duplicate CORS header: %v", vals)
		}
	}

	// Duplicate registration returns 409.
	dupBody, _ := json.Marshal(map[string]string{"user": "user_a01", "auth": authHex})
	dupReq := httptest.NewRequest(http.MethodPost, "/api/account/register", bytes.NewReader(dupBody))
	dupReq.RemoteAddr = "127.0.0.1:41234"
	dupRec := httptest.NewRecorder()
	mux.ServeHTTP(dupRec, dupReq)
	if dupRec.Code != http.StatusConflict {
		t.Fatalf("duplicate status = %d, want 409", dupRec.Code)
	}

	// Login succeeds.
	logReq := httptest.NewRequest(http.MethodPost, "/api/account/login", bytes.NewReader(dupBody))
	logReq.RemoteAddr = "127.0.0.1:41234"
	logRec := httptest.NewRecorder()
	mux.ServeHTTP(logRec, logReq)
	if logRec.Code != 200 {
		t.Fatalf("login status = %d, want 200 body=%s", logRec.Code, logRec.Body.String())
	}
}
