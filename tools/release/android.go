package main

import (
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"strconv"
	"strings"
)

func publishAndroidManifest(base, apk, version, notes, dir string) error {
	code, err := androidVersionCode(version)
	if err != nil {
		return err
	}
	body, err := os.ReadFile(base)
	if err != nil {
		return err
	}
	encoded, err := os.ReadFile(base + ".sig")
	if err != nil {
		return err
	}
	key := loadKey()
	sig, err := base64.StdEncoding.DecodeString(strings.TrimSpace(string(encoded)))
	if err != nil || !ed25519.Verify(key.Public().(ed25519.PublicKey), body, sig) {
		return fmt.Errorf("invalid signature on the current release manifest")
	}
	apkFile, err := packageFile(apk, "files/"+version+"/WarmpixelRemote-"+version+".apk")
	if err != nil {
		return err
	}
	if apkFile.Size <= 0 || apkFile.Size > 512<<20 {
		return fmt.Errorf("invalid Android package size: %d", apkFile.Size)
	}
	m, err := updateAndroidEntry(body, apkFile, version, code, notes)
	if err != nil {
		return err
	}
	if err := writeManifest(dir, m, key); err != nil {
		return err
	}
	fmt.Printf("latest.json: Android %s (versionCode %d), signed\n", version, code)
	return nil
}

func androidVersionCode(version string) (int, error) {
	parts := strings.Split(version, ".")
	if len(parts) != 3 {
		return 0, fmt.Errorf("expected a three-part Android version")
	}
	var code int
	for _, part := range parts {
		n, err := strconv.Atoi(part)
		if err != nil || n < 0 || n > 99 || strconv.Itoa(n) != part {
			return 0, fmt.Errorf("invalid Android version: %q", version)
		}
		code = code*100 + n
	}
	return code, nil
}

func updateAndroidEntry(body []byte, apk file, version string, code int, notes string) (map[string]json.RawMessage, error) {
	var m map[string]json.RawMessage
	if err := json.Unmarshal(body, &m); err != nil {
		return nil, err
	}
	var desktopVersion string
	if err := json.Unmarshal(m["version"], &desktopVersion); err != nil || desktopVersion == "" {
		return nil, fmt.Errorf("current release is missing its desktop version")
	}
	var current struct {
		VersionCode int    `json:"versionCode"`
		VersionName string `json:"versionName"`
		Notes       string `json:"notes"`
	}
	if err := json.Unmarshal(m["android"], &current); err != nil {
		return nil, err
	}
	if code <= current.VersionCode {
		return nil, fmt.Errorf("Android versionCode %d must exceed %d", code, current.VersionCode)
	}
	var files map[string]json.RawMessage
	if err := json.Unmarshal(m["files"], &files); err != nil {
		return nil, err
	}
	if len(files["android"]) == 0 {
		return nil, fmt.Errorf("current release is missing its Android package entry")
	}
	files["android"], _ = json.Marshal(apk)
	m["files"], _ = json.Marshal(files)
	m["android"], _ = json.Marshal(map[string]any{"versionCode": code, "versionName": version, "notes": notes})
	var desktopNotes string
	_ = json.Unmarshal(m["notes"], &desktopNotes)
	if current.VersionName != "" {
		desktopNotes = strings.TrimSpace(strings.TrimPrefix(desktopNotes, "安卓版 "+current.VersionName+" · "+current.Notes))
	}
	// Older Android versions read the shared title and notes. Include the actual
	// app version at the start of their release notes while retaining desktop notes.
	m["notes"], _ = json.Marshal(strings.TrimSpace("安卓版 " + version + " · " + notes + "\n" + desktopNotes))
	return m, nil
}
