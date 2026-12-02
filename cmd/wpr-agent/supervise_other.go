//go:build !darwin

package main

import (
	"fmt"
	"io"
	"log"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"syscall"
	"time"

	"github.com/CatfishW/warmpixel-remote/internal/host"
)

// exitRestart asks the supervisor to start the host again right away (after an
// update replaced the executable).
const exitRestart = 75

// maybeSupervise turns this process into a small supervisor that runs the real
// host as a child and restarts it when it crashes or after an update — the
// Windows and Linux counterpart of launchd's KeepAlive on macOS. It returns in
// the child, and when something else (systemd) already supervises us.
func maybeSupervise() {
	if os.Getenv("WPR_CHILD") == "1" || os.Getenv("WPR_NO_SUPERVISOR") == "1" || os.Getenv("INVOCATION_ID") != "" {
		return
	}
	exe, err := os.Executable()
	if err != nil {
		return
	}
	if r, err := filepath.EvalSymlinks(exe); err == nil {
		exe = r
	}
	// The Windows build has no console: keep the host's output in a log file.
	var out io.Writer = os.Stderr
	if runtime.GOOS == "windows" {
		if f := openLog(); f != nil {
			defer f.Close()
			out = f
			log.SetOutput(f)
		}
	}
	args := os.Args[1:]
	sigc := make(chan os.Signal, 1)
	signal.Notify(sigc, os.Interrupt, syscall.SIGTERM)
	delay := time.Second
	for {
		cmd := exec.Command(exe, args...)
		cmd.Env = append(os.Environ(), "WPR_CHILD=1")
		cmd.Stdout, cmd.Stderr = out, out
		start := time.Now()
		if err := cmd.Start(); err != nil {
			log.Printf("supervisor: start %s: %v", exe, err)
			time.Sleep(delay)
			delay = backoff(delay)
			continue
		}
		done := make(chan struct{})
		go func() { cmd.Wait(); close(done) }()
		select {
		case <-done:
		case s := <-sigc: // logout / service stop: stop the host and leave
			if runtime.GOOS == "windows" {
				cmd.Process.Kill()
			} else {
				cmd.Process.Signal(s)
			}
			<-done
			os.Exit(0)
		}
		code := cmd.ProcessState.ExitCode()
		switch {
		case code == 0: // quit, or another copy is already running
			os.Exit(0)
		case code == exitRestart:
			log.Printf("supervisor: restarting after update")
			delay = time.Second
		default:
			if time.Since(start) > time.Minute {
				delay = time.Second
			}
			log.Printf("supervisor: host exited with code %d after %s; restarting in %s", code, time.Since(start).Round(time.Second), delay)
			time.Sleep(delay)
			delay = backoff(delay)
		}
		args = restartArgs() // restarts happen in the background
	}
}

func backoff(d time.Duration) time.Duration {
	if d *= 2; d > time.Minute {
		d = time.Minute
	}
	return d
}

// openLog appends to agent.log in the data folder, keeping one 4 MB generation.
func openLog() *os.File {
	dir := host.DataDir()
	os.MkdirAll(dir, 0o700)
	p := filepath.Join(dir, "agent.log")
	if fi, err := os.Stat(p); err == nil && fi.Size() > 4<<20 {
		os.Rename(p, p+".1")
	}
	f, err := os.OpenFile(p, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return nil
	}
	fmt.Fprintf(f, "\n==== %s supervisor start (v%s)\n", time.Now().Format(time.RFC3339), host.Version)
	return f
}
