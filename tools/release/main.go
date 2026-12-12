// release: signing-key generation and the signed update manifest.
//
//	go run ./tools/release keygen                     # once; writes deploy/.keys/update-ed25519.key
//	go run ./tools/release manifest -version 0.2.0 -notes "…" -dir dist/release
//	go run ./tools/release android-manifest -base dist/live/latest.json -apk dist/android/new.apk -version 0.5.3 -dir dist/android-feed
//
// manifest reads dist/release/files/*, writes dist/release/latest.json and
// latest.json.sig (detached base64 Ed25519). Clients verify with the public key
// compiled into internal/update and the Android/iOS shells.
package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const keyPath = "deploy/.keys/update-ed25519.key"

func main() {
	if len(os.Args) < 2 {
		log.Fatal("usage: release keygen | pubkey | manifest [options] | android-manifest [options]")
	}
	switch os.Args[1] {
	case "keygen":
		if _, err := os.Stat(keyPath); err == nil {
			log.Fatalf("%s already exists — refusing to replace the release key", keyPath)
		}
		pub, priv, err := ed25519.GenerateKey(rand.Reader)
		if err != nil {
			log.Fatal(err)
		}
		os.MkdirAll(filepath.Dir(keyPath), 0o700)
		if err := os.WriteFile(keyPath, []byte(base64.StdEncoding.EncodeToString(priv.Seed())+"\n"), 0o600); err != nil {
			log.Fatal(err)
		}
		fmt.Println("public key:", base64.StdEncoding.EncodeToString(pub))
	case "pubkey":
		fmt.Println(base64.StdEncoding.EncodeToString(loadKey().Public().(ed25519.PublicKey)))
	case "manifest":
		fs := flag.NewFlagSet("manifest", flag.ExitOnError)
		version := fs.String("version", "", "release version")
		notes := fs.String("notes", "", "release notes (shown in the update prompt)")
		dir := fs.String("dir", "dist/release", "release dir containing files/")
		androidCode := fs.Int("android-code", 0, "Android versionCode of the APK")
		fs.Parse(os.Args[2:])
		if *version == "" {
			log.Fatal("-version required")
		}
		manifest(*version, *notes, *dir, *androidCode)
	case "android-manifest":
		fs := flag.NewFlagSet("android-manifest", flag.ExitOnError)
		base := fs.String("base", "", "signed current latest.json, with its .sig alongside")
		apk := fs.String("apk", "", "verified Android release APK")
		version := fs.String("version", "", "Android release version")
		notes := fs.String("notes", "", "Android release notes")
		dir := fs.String("dir", "", "destination directory for the updated manifest pair")
		fs.Parse(os.Args[2:])
		if *base == "" || *apk == "" || *version == "" || *dir == "" {
			log.Fatal("-base, -apk, -version and -dir required")
		}
		if err := publishAndroidManifest(*base, *apk, *version, *notes, *dir); err != nil {
			log.Fatal(err)
		}
	default:
		log.Fatalf("unknown command %q", os.Args[1])
	}
}

func loadKey() ed25519.PrivateKey {
	b, err := os.ReadFile(keyPath)
	if err != nil {
		log.Fatal(err)
	}
	seed, err := base64.StdEncoding.DecodeString(strings.TrimSpace(string(b)))
	if err != nil || len(seed) != ed25519.SeedSize {
		log.Fatal("bad key file")
	}
	return ed25519.NewKeyFromSeed(seed)
}

// Package file names (as collect-release.sh names them) → manifest platform keys.
var platforms = map[string]string{
	"wpr-server-linux-amd64":                          "relay-linux-amd64",
	"wpr-server-linux-arm64":                          "relay-linux-arm64",
	"Warmpixel-Remote-macos-arm64.zip":                "darwin-arm64",
	"WarmpixelRemote-amd64.exe":                       "windows-amd64",
	"WarmpixelRemote-arm64.exe":                       "windows-arm64",
	"warmpixel-remote-linux-amd64.tar.gz":             "linux-amd64",
	"warmpixel-remote-linux-amd64-ubuntu22.04.tar.gz": "linux-amd64-ubuntu22.04",
	"WarmpixelRemote.apk":                             "android",
	"web-bundle.tar.gz":                               "web",
}

type file struct {
	URL    string `json:"url"`
	SHA256 string `json:"sha256"`
	Size   int64  `json:"size"`
}

func manifest(version, notes, dir string, androidCode int) {
	key := loadKey()
	files := map[string]file{}
	for name, plat := range platforms {
		if plat == "darwin-arm64" {
			const notarized = "Warmpixel-Remote-macos-arm64-notarized.zip"
			if _, err := os.Stat(filepath.Join(dir, "files", notarized)); err == nil {
				name = notarized
			}
		}
		f, err := packageFile(filepath.Join(dir, "files", name), "files/"+version+"/"+name)
		if err != nil {
			log.Fatalf("missing release package %s: %v", name, err)
		}
		files[plat] = f
	}
	m := map[string]any{
		"version": version,
		"date":    time.Now().UTC().Format(time.RFC3339),
		"notes":   notes,
		"files":   files,
		"android": map[string]int{"versionCode": androidCode},
	}
	if err := writeManifest(dir, m, key); err != nil {
		log.Fatal(err)
	}
	fmt.Printf("latest.json: version %s, %d packages, signed\n", version, len(files))
}

func packageFile(path, url string) (file, error) {
	f, err := os.Open(path)
	if err != nil {
		return file{}, err
	}
	defer f.Close()
	h := sha256.New()
	n, err := io.Copy(h, f)
	return file{URL: url, SHA256: hex.EncodeToString(h.Sum(nil)), Size: n}, err
}

func writeManifest(dir string, manifest any, key ed25519.PrivateKey) error {
	body, err := json.MarshalIndent(manifest, "", "  ")
	if err != nil {
		return err
	}
	body = append(body, '\n')
	sig := ed25519.Sign(key, body)
	if err := os.WriteFile(filepath.Join(dir, "latest.json"), body, 0o644); err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(dir, "latest.json.sig"), []byte(base64.StdEncoding.EncodeToString(sig)+"\n"), 0o644)
}
