package main

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"math/rand"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/CatfishW/warmpixel-remote/internal/host"
	"github.com/CatfishW/warmpixel-remote/internal/update"
)

// buildFlavor selects the Linux package variant (set with -X main.buildFlavor=ubuntu22.04).
var buildFlavor = ""

func platformKey() string {
	k := runtime.GOOS + "-" + runtime.GOARCH
	if buildFlavor != "" {
		k += "-" + buildFlavor
	}
	return k
}

// updater checks the signed manifest periodically, downloads a newer build in
// the background and installs it once nobody is connected (or right away when
// the local user asks), then restarts into it.
type updater struct {
	a           *host.Agent
	dataDir     string
	controllers atomic.Int32 // local controller windows with an active session

	mu        sync.Mutex
	state     string // "" | checking | latest | available | downloading | ready | installing | error | unsupported
	latest    string
	notes     string
	errMsg    string
	progress  float64
	lastCheck int64
	man       *update.Manifest
	pkg       string // verified package on disk
	pkgSHA    string // its SHA-256 (a re-published version must be downloaded again)

	updatedFrom string // set for a few days after this build was installed by the updater
	updatedAt   int64

	kick  chan bool // true = install as soon as it is downloaded, even with sessions
	onChg func()
}

func newUpdater(a *host.Agent, dataDir string) *updater {
	return &updater{a: a, dataDir: dataDir, kick: make(chan bool, 1)}
}

func (u *updater) snapshot() map[string]any {
	u.mu.Lock()
	defer u.mu.Unlock()
	return map[string]any{
		"state": u.state, "current": host.Version, "latest": u.latest, "notes": u.notes, "error": u.errMsg,
		"progress": u.progress, "lastCheck": u.lastCheck, "auto": !u.a.Cfg.Get().NoAutoUpdate, "platform": platformKey(),
		"updatedFrom": u.updatedFrom, "updatedAt": u.updatedAt, "controllerSessions": u.controllers.Load(),
	}
}

func (u *updater) set(f func()) {
	u.mu.Lock()
	f()
	u.mu.Unlock()
	if u.onChg != nil {
		u.onChg()
	}
}

// Check asks for a check now; install=true also installs right away.
func (u *updater) Check(install bool) {
	select {
	case u.kick <- install:
	default:
	}
}

func (u *updater) bases() []string {
	out := []string{strings.TrimRight(u.a.Cfg.Get().Server, "/")}
	for _, b := range []string{"https://remote.warmpix.com", "https://8.137.174.59:26421/wpr"} {
		if out[0] != b {
			out = append(out, b)
		}
	}
	return out
}

// installRecord is written just before an update is installed so the new build
// can tell the user it was updated (and from which version).
type installRecord struct {
	From string `json:"from"`
	To   string `json:"to"`
	At   int64  `json:"at"`
}

func (u *updater) recordPath() string { return filepath.Join(u.dataDir, "last-update.json") }

// loadUpdated runs before the leftovers are cleaned up: a package of this very
// version still in updates/ means an older updater (which kept no record) just
// installed us.
func (u *updater) loadUpdated() {
	var r installRecord
	b, err := os.ReadFile(u.recordPath())
	if err != nil || json.Unmarshal(b, &r) != nil || r.To != host.Version {
		r = installRecord{}
		if _, err := os.Stat(filepath.Join(u.dataDir, "updates", "pkg-"+host.Version+pkgExt())); err == nil {
			r = installRecord{To: host.Version, At: time.Now().Unix()}
			if b, err := json.Marshal(r); err == nil {
				os.WriteFile(u.recordPath(), b, 0o600)
			}
		}
	}
	if r.To == host.Version && time.Since(time.Unix(r.At, 0)) < 72*time.Hour {
		u.updatedFrom, u.updatedAt = r.From, r.At
		log.Printf("update: running %s, installed by the updater (from %q)", host.Version, r.From)
	}
}

func (u *updater) run(ctx context.Context) {
	u.set(u.loadUpdated)
	cleanupUpdateLeftovers(u.dataDir)
	t := time.NewTimer(10*time.Second + time.Duration(rand.Int63n(int64(10*time.Second))))
	defer t.Stop()
	var failures int
	for {
		manual, install := false, false
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		case install = <-u.kick:
			manual = true
			if !t.Stop() {
				select {
				case <-t.C:
				default:
				}
			}
		}
		if manual || !u.a.Cfg.Get().NoAutoUpdate {
			u.cycle(ctx, install)
		}
		u.mu.Lock()
		failed := u.state == "error"
		u.mu.Unlock()
		if failed {
			failures++
		} else {
			failures = 0
		}
		base := nextUpdateInterval(failures)
		t.Reset(base + time.Duration(rand.Int63n(int64(base/5))))
	}
}

// Spread steady-state checks across hosts. Transient errors retry much sooner.
func nextUpdateInterval(failures int) time.Duration {
	if failures <= 0 {
		return 12 * time.Minute
	}
	return min(4*time.Minute, time.Minute<<min(failures-1, 2))
}

func (u *updater) cycle(ctx context.Context, install bool) {
	u.set(func() { u.state, u.errMsg = "checking", "" })
	cctx, cancel := context.WithTimeout(ctx, time.Minute)
	m, err := update.Fetch(cctx, u.bases())
	cancel()
	now := time.Now().Unix()
	if err != nil {
		log.Printf("update: %v", err)
		u.set(func() { u.state, u.errMsg, u.lastCheck = "error", err.Error(), now })
		return
	}
	if !update.Newer(m.Version, host.Version) {
		u.set(func() { u.state, u.latest, u.notes, u.lastCheck = "latest", m.Version, m.Notes, now })
		return
	}
	f, ok := m.Files[platformKey()]
	if !ok {
		u.set(func() { u.state, u.latest, u.notes, u.lastCheck = "unsupported", m.Version, m.Notes, now })
		return
	}
	u.set(func() { u.state, u.latest, u.notes, u.lastCheck, u.man = "available", m.Version, m.Notes, now, m })
	if err := canSelfUpdate(); err != nil {
		u.set(func() { u.errMsg = err.Error() })
		return
	}
	if u.a.Cfg.Get().NoAutoUpdate && !install {
		return // the user installs from settings
	}
	if !u.download(ctx, m, f) {
		return
	}
	// Delay automatic restarts while this machine is either viewing or hosting.
	var idleSince time.Time
	for !install {
		if u.a.Cfg.Get().NoAutoUpdate {
			return
		}
		if len(u.a.Sessions()) != 0 || u.controllers.Load() > 0 {
			idleSince = time.Time{}
		} else if idleSince.IsZero() {
			idleSince = time.Now()
		} else if time.Since(idleSince) >= 30*time.Second {
			break
		}
		select {
		case <-ctx.Done():
			return
		case install = <-u.kick:
		case <-time.After(3 * time.Second):
		}
	}
	u.set(func() { u.state = "installing" })
	log.Printf("update: installing %s → %s", host.Version, m.Version)
	if b, err := json.Marshal(installRecord{From: host.Version, To: m.Version, At: time.Now().Unix()}); err == nil {
		os.WriteFile(u.recordPath(), b, 0o600)
	}
	if err := installAndRestart(u.pkg, m.Version); err != nil { // returns only on failure
		log.Printf("update: install failed: %v", err)
		u.set(func() { u.state, u.errMsg = "error", "安装失败："+err.Error() })
	}
}

func (u *updater) download(ctx context.Context, m *update.Manifest, f update.File) bool {
	dir := filepath.Join(u.dataDir, "updates")
	os.MkdirAll(dir, 0o700)
	dst := filepath.Join(dir, "pkg-"+m.Version+pkgExt())
	u.mu.Lock()
	ready := u.pkg == dst && u.pkgSHA == f.SHA256
	u.mu.Unlock()
	if ready {
		u.set(func() { u.state = "ready" })
		return true
	}
	u.set(func() { u.state, u.progress = "downloading", 0 })
	last := time.Now()
	err := m.Download(ctx, f, dst+".part", func(done, total int64) {
		if time.Since(last) > 500*time.Millisecond {
			last = time.Now()
			u.set(func() { u.progress = float64(done) / float64(total) })
		}
	})
	if err == nil {
		err = os.Rename(dst+".part", dst)
	}
	if err != nil {
		os.Remove(dst + ".part")
		log.Printf("update: download: %v", err)
		u.set(func() { u.state, u.errMsg = "error", "下载失败："+err.Error() })
		return false
	}
	u.set(func() { u.state, u.progress, u.pkg, u.pkgSHA = "ready", 1, dst, f.SHA256 })
	return true
}

// cleanupUpdateLeftovers removes packages that are already installed and the
// platform's swap leftovers (old executable / bundle).
func cleanupUpdateLeftovers(dataDir string) {
	dir := filepath.Join(dataDir, "updates")
	if ents, err := os.ReadDir(dir); err == nil {
		for _, e := range ents {
			name := e.Name()
			v := strings.TrimPrefix(name, "pkg-")
			v = strings.TrimSuffix(strings.TrimSuffix(v, ".part"), pkgExt())
			if strings.HasSuffix(name, ".part") || !update.Newer(v, host.Version) {
				os.Remove(filepath.Join(dir, name))
			}
		}
	}
	cleanupPlatform()
}

// probeNew runs the new executable once with -version before it replaces the
// running one. A build the OS refuses to start (Windows Smart App Control or
// WDAC, a missing shared library on Linux) or one that reports another version
// leaves the current build in place; the next check tries again. A refusal can
// be transient while Windows looks up the file's reputation, so it retries, and
// a pass means the real restart starts at once instead of waiting on that lookup.
var probeWaits = []time.Duration{0, 3 * time.Second, 10 * time.Second}

func probeNew(exe, want string) error {
	var last error
	for i, wait := range probeWaits {
		if wait > 0 {
			time.Sleep(wait)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
		out, err := exec.CommandContext(ctx, exe, "-version").Output()
		timedOut := ctx.Err() != nil
		cancel()
		got := strings.TrimSpace(string(out))
		switch {
		case timedOut:
			last = fmt.Errorf("新版本自检超时")
		case err != nil:
			last = fmt.Errorf("新版本无法启动：%v", err)
		case got != want:
			return fmt.Errorf("新版本自检不符（报告 %q，应为 %s）", got, want)
		default:
			if i > 0 {
				log.Printf("update: pre-launch check passed on try %d", i+1)
			}
			return nil
		}
		log.Printf("update: pre-launch check %d: %v", i+1, last)
	}
	return last
}

func currentExe() string {
	exe, err := os.Executable()
	if err != nil {
		return ""
	}
	if r, err := filepath.EvalSymlinks(exe); err == nil {
		exe = r
	}
	return exe
}

func pkgExt() string {
	switch runtime.GOOS {
	case "darwin":
		return ".zip"
	case "windows":
		return ".exe"
	}
	return ".tar.gz"
}

// restartArgs are the arguments for the process that replaces us: same flags,
// but no window pops up after a background update.
func restartArgs() []string {
	out := []string{}
	for _, a := range os.Args[1:] {
		if a == "-open" || a == "--open" || strings.HasPrefix(a, "-open=") || strings.HasPrefix(a, "--open=") {
			continue
		}
		out = append(out, a)
	}
	return append(out, "-open=false")
}
