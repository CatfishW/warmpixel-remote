//go:build android || ios

package host

const termSupported = false

type terminal struct{}

func (s *Session) openTerminal(cols, rows int) {
	s.sendCtl(map[string]any{"t": "term.err", "err": "mobile host does not support terminal"})
}

func (t *terminal) write(b []byte)       {}
func (t *terminal) resize(cols, rows int) {}
func (t *terminal) close()               {}
