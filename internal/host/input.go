package host

import (
	"encoding/binary"
	"runtime"

	"github.com/CatfishW/warmpixel-remote/internal/native"
)

// Binary input protocol (little-endian). See docs/PROTOCOL.md.
//
//	0x01 abs move   u16 x, u16 y         (0..65535 across the streamed display)
//	0x02 rel move   i16 dx, i16 dy       (raw relative motion for games)
//	0x03 wheel      i16 dx, i16 dy       (pixels, DOM sign)
//	0x10 button     u8 btn, u8 down, u8 hasPos, u16 x, u16 y
//	0x11 key        u16 hid, u8 down
//	0x12 text       utf8...
//	0x13 release all
//	0x14 combo      u8 n, n * u16 hid   (press in order, release in reverse — for touch buttons / macros)
const (
	inAbs     = 0x01
	inRel     = 0x02
	inWheel   = 0x03
	inButton  = 0x10
	inKey     = 0x11
	inText    = 0x12
	inRelease = 0x13
	inCombo   = 0x14
)

func (s *Session) onInput(b []byte) {
	if len(b) == 0 || s.closed.Load() || s.caps.View {
		return
	}
	if runtime.GOOS == "windows" {
		s.inputActive.Store(true)
	}
	switch b[0] {
	case inAbs:
		if len(b) >= 5 {
			s.moveAbs(binary.LittleEndian.Uint16(b[1:]), binary.LittleEndian.Uint16(b[3:]))
		}
	case inRel:
		if len(b) >= 5 {
			native.MouseRel(int(int16(binary.LittleEndian.Uint16(b[1:]))), int(int16(binary.LittleEndian.Uint16(b[3:]))))
		}
	case inWheel:
		if len(b) >= 5 {
			native.MouseWheel(int(int16(binary.LittleEndian.Uint16(b[1:]))), int(int16(binary.LittleEndian.Uint16(b[3:]))))
		}
	case inButton:
		if len(b) >= 4 {
			if b[3] != 0 && len(b) >= 8 {
				s.moveAbs(binary.LittleEndian.Uint16(b[4:]), binary.LittleEndian.Uint16(b[6:]))
			}
			native.MouseButton(int(b[1]), b[2] != 0)
		}
	case inKey:
		if len(b) >= 4 {
			native.Key(binary.LittleEndian.Uint16(b[1:]), b[3] != 0)
		}
	case inText:
		if len(b) > 1 && len(b) < 4096 {
			native.Text(string(b[1:]))
		}
	case inRelease:
		native.ReleaseAll()
	case inCombo:
		if len(b) >= 2 {
			n := int(b[1])
			if len(b) < 2+2*n || n > 8 {
				return
			}
			keys := make([]uint16, n)
			for i := range keys {
				keys[i] = binary.LittleEndian.Uint16(b[2+2*i:])
			}
			for _, k := range keys {
				native.Key(k, true)
			}
			for i := n - 1; i >= 0; i-- {
				native.Key(keys[i], false)
			}
		}
	}
}

func (s *Session) moveAbs(x, y uint16) {
	s.mu.Lock()
	d := s.vs.Display
	s.mu.Unlock()
	native.MouseAbs(d, float64(x)/65535, float64(y)/65535)
}

func hostOS() string { return runtime.GOOS }
