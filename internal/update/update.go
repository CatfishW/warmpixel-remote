// Package update fetches the signed release manifest and downloads verified
// packages. The manifest (download/latest.json) is signed with an Ed25519 key
// that never leaves the release machine; every package is pinned by SHA-256 in
// that manifest, so a compromised web server or mirror cannot push code.
package update

import (
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/CatfishW/warmpixel-remote/internal/runtimecore"
	"github.com/CatfishW/warmpixel-remote/internal/secureurl"
	"io"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"
)

// PublicKey verifies download/latest.json.sig (base64 Ed25519 public key).
// The private half is deploy/.keys/update-ed25519.key on the release Mac.
var PublicKey = "HsImpOTMiJUpwzNOeNUCd6EtlQBTqkA7kRTqKkHiRo8="

// File is one downloadable package.
type File struct {
	URL    string `json:"url"` // relative to the manifest's directory, or absolute https
	SHA256 string `json:"sha256"`
	Size   int64  `json:"size"`
}

// Manifest describes the newest release.
type Manifest struct {
	Version string          `json:"version"`
	Date    string          `json:"date"`
	Notes   string          `json:"notes"`
	Files   map[string]File `json:"files"` // "darwin-arm64", "windows-amd64", "linux-amd64", "linux-amd64-ubuntu22.04", "android"
	Android struct {
		VersionCode int `json:"versionCode"`
	} `json:"android"`
	base string // URL of the directory that holds latest.json
}

var client = &http.Client{Timeout: 20 * time.Second, CheckRedirect: secureurl.Redirect}

// Fetch downloads and verifies the manifest from the first base URL that answers.
// bases are server roots such as https://remote.warmpix.com or https://8.137.174.59:26421/wpr.
func Fetch(ctx context.Context, bases []string) (*Manifest, error) {
	var errs []string
	for _, b := range bases {
		m, err := fetchOne(ctx, strings.TrimRight(b, "/")+"/download/")
		if err == nil {
			return m, nil
		}
		errs = append(errs, err.Error())
	}
	return nil, errors.New(strings.Join(errs, "; "))
}

func get(ctx context.Context, url string, max int64) ([]byte, error) {
	if !secureurl.Allowed(url) {
		return nil, errors.New("update requires HTTPS")
	}
	req, err := http.NewRequestWithContext(ctx, "GET", url, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Cache-Control", "no-cache")
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return nil, fmt.Errorf("%s: HTTP %d", url, resp.StatusCode)
	}
	b, err := io.ReadAll(io.LimitReader(resp.Body, max+1))
	if int64(len(b)) > max {
		return nil, errors.New("update response too large")
	}
	return b, err
}

func fetchOne(ctx context.Context, dir string) (*Manifest, error) {
	body, err := get(ctx, dir+"latest.json", 1<<20)
	if err != nil {
		return nil, err
	}
	sig, err := get(ctx, dir+"latest.json.sig", 4096)
	if err != nil {
		return nil, err
	}
	if err := Verify(body, sig); err != nil {
		return nil, err
	}
	var m Manifest
	if err := json.Unmarshal(body, &m); err != nil {
		return nil, fmt.Errorf("manifest: %w", err)
	}
	if m.Version == "" {
		return nil, errors.New("manifest: no version")
	}
	m.base = dir
	return &m, nil
}

// Verify checks a detached base64 Ed25519 signature over the manifest bytes.
func Verify(body, sigB64 []byte) error {
	pub, err := base64.StdEncoding.DecodeString(PublicKey)
	if err != nil || len(pub) != ed25519.PublicKeySize {
		return errors.New("update: bad built-in public key")
	}
	sig, err := base64.StdEncoding.DecodeString(strings.TrimSpace(string(sigB64)))
	if err != nil || !runtimecore.Verify(pub, body, sig) {
		return errors.New("update: manifest signature invalid")
	}
	return nil
}

// Newer reports whether version a is newer than b (dotted numeric, e.g. 0.10.2 > 0.9.9).
func Newer(a, b string) bool {
	pa, pb := parts(a), parts(b)
	for i := 0; i < 3; i++ {
		if pa[i] != pb[i] {
			return pa[i] > pb[i]
		}
	}
	return false
}

func parts(v string) [3]int {
	var out [3]int
	for i, s := range strings.SplitN(strings.TrimPrefix(strings.TrimSpace(v), "v"), ".", 3) {
		s = strings.SplitN(s, "-", 2)[0]
		out[i], _ = strconv.Atoi(s)
	}
	return out
}

// URL resolves a package URL against the manifest location.
func (m *Manifest) URL(f File) string {
	if strings.HasPrefix(f.URL, "https://") {
		return f.URL
	}
	return m.base + strings.TrimLeft(f.URL, "/")
}

// Download streams a package to dst and checks its size and SHA-256.
func (m *Manifest) Download(ctx context.Context, f File, dst string, progress func(done, total int64)) error {
	if len(f.SHA256) != 64 || f.Size <= 0 || f.Size > 512<<20 {
		return errors.New("update: manifest entry incomplete")
	}
	if !secureurl.Allowed(m.URL(f)) {
		return errors.New("update requires HTTPS")
	}
	// A connected mirror can stop sending bytes. Bound the idle time, resetting
	// on progress so a slow but healthy download can finish.
	downloadCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	idle := time.AfterFunc(45*time.Second, cancel)
	defer idle.Stop()
	req, err := http.NewRequestWithContext(downloadCtx, "GET", m.URL(f), nil)
	if err != nil {
		return err
	}
	dl := &http.Client{CheckRedirect: secureurl.Redirect} // no overall timeout: large files on slow links; ctx bounds it
	resp, err := dl.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return fmt.Errorf("download: HTTP %d", resp.StatusCode)
	}
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	h := sha256.New()
	var done int64
	buf := make([]byte, 256<<10)
	r := io.LimitReader(resp.Body, f.Size+1)
	for {
		n, rerr := r.Read(buf)
		if n > 0 {
			idle.Reset(45 * time.Second)
			h.Write(buf[:n])
			if _, werr := out.Write(buf[:n]); werr != nil {
				out.Close()
				return werr
			}
			done += int64(n)
			if progress != nil {
				progress(done, f.Size)
			}
		}
		if rerr == io.EOF {
			break
		}
		if rerr != nil {
			out.Close()
			return rerr
		}
	}
	if err := out.Close(); err != nil {
		return err
	}
	if done != f.Size {
		return fmt.Errorf("download: size %d, want %d", done, f.Size)
	}
	if got := hex.EncodeToString(h.Sum(nil)); !strings.EqualFold(got, f.SHA256) {
		return errors.New("download: SHA-256 mismatch")
	}
	return nil
}
