package main

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestUpdateAndroidEntry(t *testing.T) {
	body := []byte(`{"version":"0.5.2","date":"2026-12-03T08:30:00Z","notes":"桌面更新","android":{"versionCode":502},"files":{"darwin-arm64":{"url":"files/0.5.2/mac.zip","extra":true},"android":{"url":"files/0.5.2/WarmpixelRemote.apk"}}}`)
	apk := file{URL: "files/0.5.3/WarmpixelRemote-0.5.3.apk", SHA256: strings.Repeat("a", 64), Size: 123}
	code, err := androidVersionCode("0.5.3")
	if err != nil || code != 503 {
		t.Fatalf("versionCode = %d, err = %v", code, err)
	}
	m, err := updateAndroidEntry(body, apk, "0.5.3", code, "横屏修复")
	if err != nil {
		t.Fatal(err)
	}
	if string(m["version"]) != `"0.5.2"` || string(m["date"]) != `"2026-12-03T08:30:00Z"` {
		t.Fatalf("desktop version or date changed: %s %s", m["version"], m["date"])
	}
	var files map[string]json.RawMessage
	if err := json.Unmarshal(m["files"], &files); err != nil {
		t.Fatal(err)
	}
	if string(files["darwin-arm64"]) != `{"url":"files/0.5.2/mac.zip","extra":true}` {
		t.Fatalf("desktop package changed: %s", files["darwin-arm64"])
	}
	var actual file
	if err := json.Unmarshal(files["android"], &actual); err != nil || actual != apk {
		t.Fatalf("android package = %+v, err = %v", actual, err)
	}
	var android struct {
		Code int    `json:"versionCode"`
		Name string `json:"versionName"`
	}
	if err := json.Unmarshal(m["android"], &android); err != nil || android.Code != 503 || android.Name != "0.5.3" {
		t.Fatalf("android release = %+v, err = %v", android, err)
	}
	if !strings.Contains(string(m["notes"]), "安卓版 0.5.3") || !strings.Contains(string(m["notes"]), "桌面更新") {
		t.Fatalf("missing notes for legacy clients: %s", m["notes"])
	}
	if _, err := updateAndroidEntry(body, apk, "0.5.2", 502, ""); err == nil {
		t.Fatal("accepted a non-increasing Android versionCode")
	}
	previous, err := json.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	next, err := updateAndroidEntry(previous, apk, "0.5.4", 504, "修复安装")
	if err != nil {
		t.Fatal(err)
	}
	if string(next["notes"]) != `"安卓版 0.5.4 · 修复安装\n桌面更新"` {
		t.Fatalf("previous Android notes carried over: %s", next["notes"])
	}
}
