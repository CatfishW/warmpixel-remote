//go:build darwin || (linux && !android)

package host

import (
	"os"
	"os/exec"
	"sync"

	"github.com/creack/pty"
	"github.com/pion/webrtc/v4"
)

const termSupported = true

type terminal struct {
	f    *os.File
	cmd  *exec.Cmd
	once sync.Once
}

func (s *Session) openTerminal(cols, rows int) {
	if s.term != nil {
		s.term.resize(cols, rows)
		return
	}
	shell := os.Getenv("SHELL")
	if shell == "" {
		shell = "/bin/sh"
	}
	cmd := exec.Command(shell, "-l")
	home, _ := os.UserHomeDir()
	cmd.Dir = home
	cmd.Env = append(os.Environ(), "TERM=xterm-256color", "COLORTERM=truecolor", "WARMPIXEL_REMOTE=1")
	f, err := pty.StartWithSize(cmd, &pty.Winsize{Cols: uint16(max(cols, 20)), Rows: uint16(max(rows, 5))})
	if err != nil {
		s.sendCtl(map[string]any{"t": "term.err", "err": err.Error()})
		return
	}
	t := &terminal{f: f, cmd: cmd}
	s.term = t
	s.sendCtl(map[string]any{"t": "term.ok", "shell": shell})
	go func() {
		buf := make([]byte, 32<<10)
		for {
			n, err := f.Read(buf)
			if n > 0 {
				if dc := s.dc[dcTerm]; dc != nil && dc.ReadyState() == webrtc.DataChannelStateOpen {
					dc.Send(append([]byte(nil), buf[:n]...))
				}
			}
			if err != nil {
				break
			}
		}
		s.sendCtl(map[string]any{"t": "term.exit"})
		t.close()
		if s.term == t {
			s.term = nil
		}
	}()
}

func (t *terminal) write(b []byte) { t.f.Write(b) }

func (t *terminal) resize(cols, rows int) {
	if cols > 0 && rows > 0 {
		pty.Setsize(t.f, &pty.Winsize{Cols: uint16(cols), Rows: uint16(rows)})
	}
}

func (t *terminal) close() {
	t.once.Do(func() {
		t.f.Close()
		if t.cmd.Process != nil {
			t.cmd.Process.Kill()
			go t.cmd.Wait()
		}
	})
}
