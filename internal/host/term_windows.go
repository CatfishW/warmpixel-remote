//go:build windows

package host

import (
	"os"
	"sync"
	"unsafe"

	"github.com/pion/webrtc/v4"
	"golang.org/x/sys/windows"
)

// Windows remote terminal over ConPTY (Windows 10 1809+).
const termSupported = true

type terminal struct {
	pc     windows.Handle
	in     *os.File // we write keystrokes here
	out    *os.File // console output arrives here
	proc   windows.Handle
	thread windows.Handle
	once   sync.Once
	attrs  *windows.ProcThreadAttributeListContainer
}

func (s *Session) openTerminal(cols, rows int) {
	if s.term != nil {
		s.term.resize(cols, rows)
		return
	}
	t, err := startConPTY(max(cols, 20), max(rows, 5))
	if err != nil {
		s.sendCtl(map[string]any{"t": "term.err", "err": err.Error()})
		return
	}
	s.term = t
	s.sendCtl(map[string]any{"t": "term.ok", "shell": "powershell"})
	go func() {
		buf := make([]byte, 32<<10)
		for {
			n, err := t.out.Read(buf)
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

func startConPTY(cols, rows int) (*terminal, error) {
	var inR, inW, outR, outW windows.Handle
	if err := windows.CreatePipe(&inR, &inW, nil, 0); err != nil {
		return nil, err
	}
	if err := windows.CreatePipe(&outR, &outW, nil, 0); err != nil {
		windows.CloseHandle(inR)
		windows.CloseHandle(inW)
		return nil, err
	}
	var pc windows.Handle
	if err := windows.CreatePseudoConsole(windows.Coord{X: int16(cols), Y: int16(rows)}, inR, outW, 0, &pc); err != nil {
		for _, h := range []windows.Handle{inR, inW, outR, outW} {
			windows.CloseHandle(h)
		}
		return nil, err
	}
	// The pseudo console owns its ends now.
	windows.CloseHandle(inR)
	windows.CloseHandle(outW)

	attrs, err := windows.NewProcThreadAttributeList(1)
	if err != nil {
		windows.ClosePseudoConsole(pc)
		return nil, err
	}
	if err := attrs.Update(windows.PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, unsafe.Pointer(pc), unsafe.Sizeof(pc)); err != nil {
		windows.ClosePseudoConsole(pc)
		return nil, err
	}
	si := &windows.StartupInfoEx{ProcThreadAttributeList: attrs.List()}
	si.Cb = uint32(unsafe.Sizeof(*si))
	si.Flags = windows.STARTF_USESTDHANDLES
	shell := `C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe -NoLogo`
	if p := os.Getenv("ComSpec"); p != "" && os.Getenv("WPR_TERM_CMD") == "1" {
		shell = p
	}
	cmd, _ := windows.UTF16PtrFromString(shell)
	home, _ := os.UserHomeDir()
	dir, _ := windows.UTF16PtrFromString(home)
	var pi windows.ProcessInformation
	err = windows.CreateProcess(nil, cmd, nil, nil, false, windows.EXTENDED_STARTUPINFO_PRESENT|windows.CREATE_UNICODE_ENVIRONMENT, nil, dir, &si.StartupInfo, &pi)
	if err != nil {
		attrs.Delete()
		windows.ClosePseudoConsole(pc)
		return nil, err
	}
	return &terminal{pc: pc, in: os.NewFile(uintptr(inW), "conpty-in"), out: os.NewFile(uintptr(outR), "conpty-out"),
		proc: pi.Process, thread: pi.Thread, attrs: attrs}, nil
}

func (t *terminal) write(b []byte) { t.in.Write(b) }

func (t *terminal) resize(cols, rows int) {
	if cols > 0 && rows > 0 {
		windows.ResizePseudoConsole(t.pc, windows.Coord{X: int16(cols), Y: int16(rows)})
	}
}

func (t *terminal) close() {
	t.once.Do(func() {
		windows.TerminateProcess(t.proc, 0)
		windows.ClosePseudoConsole(t.pc)
		t.in.Close()
		t.out.Close()
		windows.CloseHandle(t.thread)
		windows.CloseHandle(t.proc)
		t.attrs.Delete()
	})
}
