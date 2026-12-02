package main

import (
	"encoding/json"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestSignedUpdateWindowContinuity(t *testing.T) {
	d := t.TempDir()
	now := time.Now().Truncate(time.Second)
	tok := strings.Repeat("ab", 16)
	host := "127.0.0.1:47470"
	file := filepath.Join(d, "ui.url")
	os.WriteFile(file, []byte("http://"+host+"/?local="+url.QueryEscape(tok)), 0600)
	os.Chtimes(file, now.Add(-time.Minute), now.Add(-time.Minute))
	if updateWindowToken(d, host, "0.5.0", now) != "" {
		t.Fatal("ordinary launch reused a token")
	}
	body, _ := json.Marshal(installRecord{From: "0.4.1", To: "0.5.0", At: now.Unix()})
	os.WriteFile(filepath.Join(d, "last-update.json"), body, 0600)
	if updateWindowToken(d, "127.0.0.1:54321", "0.5.0", now) != "" || updateWindowToken(d, host, "0.5.0", now.Add(time.Hour)) != "" {
		t.Fatal("origin/age restrictions lost")
	}
	if updateWindowToken(d, host, "0.5.0", now) != tok || updateWindowToken(d, host, "0.5.0", now) != "" {
		t.Fatal("handoff did not occur exactly once")
	}
}
