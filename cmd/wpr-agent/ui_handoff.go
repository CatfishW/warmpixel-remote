package main

import (
	"encoding/hex"
	"encoding/json"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"time"
)

// Continue the already authorized browser window across a verified in-place
// update, once, on the same loopback origin. Ordinary launches use a new token.
func updateWindowToken(dir, origin, version string, now time.Time) string {
	body, err := os.ReadFile(filepath.Join(dir, "last-update.json"))
	var record installRecord
	if err != nil || json.Unmarshal(body, &record) != nil || record.To != version || record.From == "" || record.From == version || record.At > now.Unix() || now.Unix()-record.At > 300 {
		return ""
	}
	path := filepath.Join(dir, "ui.url")
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || (runtime.GOOS != "windows" && info.Mode().Perm()&0077 != 0) || info.ModTime().Unix() > record.At {
		return ""
	}
	b, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	u, err := url.Parse(string(b))
	if err != nil || u.Scheme != "http" || u.Host != origin || u.Path != "/" || u.User != nil {
		return ""
	}
	token := u.Query().Get("local")
	raw, err := hex.DecodeString(token)
	if err != nil || len(raw) != 16 {
		return ""
	}
	marker := filepath.Join(dir, "ui-update-handoff.json")
	if used, e := os.ReadFile(marker); e == nil && string(used) == string(body) {
		return ""
	}
	if err = os.WriteFile(marker, body, 0600); err != nil {
		return ""
	}
	return token
}
