package host

import (
	"encoding/binary"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/pion/webrtc/v4"
)

// File transfer over the "file" data channel.
//
// Control (JSON on ctl):
//
//	fs.list  {path}                         -> fs.list {path, parent, entries:[{name,dir,size,mtime}], roots}
//	fs.get   {xid, path}                    -> binary chunks [u32 xid][bytes] ... then fs.end {xid, size}
//	fs.put   {xid, name, size, dir?}        -> fs.ready {xid, path}; client streams chunks; host sends fs.saved {xid, path}
//	fs.cancel{xid}
//	fs.mkdir {path} / fs.delete {path}
type fileManager struct {
	s   *Session
	mu  sync.Mutex
	put map[uint32]*upload
	get map[uint32]chan struct{} // cancel
}

type upload struct {
	mu     sync.Mutex
	f      *os.File
	path   string
	size   int64
	got    int64
	closed bool
}

func newFileManager(s *Session) *fileManager {
	return &fileManager{s: s, put: map[uint32]*upload{}, get: map[uint32]chan struct{}{}}
}

type fsReq struct {
	T    string `json:"t"`
	XID  uint32 `json:"xid"`
	Path string `json:"path"`
	Name string `json:"name"`
	Size int64  `json:"size"`
	Dir  string `json:"dir"`
}

type fsEntry struct {
	Name  string `json:"name"`
	Dir   bool   `json:"dir"`
	Size  int64  `json:"size"`
	MTime int64  `json:"mtime"`
}

func defaultInbox() string {
	home, _ := os.UserHomeDir()
	return filepath.Join(home, "Downloads", "Warmpixel Remote")
}

func roots() []string {
	home, _ := os.UserHomeDir()
	r := []string{home, filepath.Join(home, "Desktop"), filepath.Join(home, "Downloads")}
	if runtime.GOOS == "windows" {
		for c := 'C'; c <= 'Z'; c++ {
			p := string(c) + ":\\"
			if _, err := os.Stat(p); err == nil {
				r = append(r, p)
			}
		}
	} else {
		r = append(r, "/")
	}
	return r
}

func (fm *fileManager) reply(v map[string]any) { fm.s.sendCtl(v) }

func (fm *fileManager) onCtl(t string, data []byte) {
	var r fsReq
	if json.Unmarshal(data, &r) != nil {
		return
	}
	switch t {
	case "fs.list":
		p := r.Path
		if p == "" {
			p, _ = os.UserHomeDir()
		}
		p = filepath.Clean(p)
		ents, err := os.ReadDir(p)
		if err != nil {
			fm.reply(map[string]any{"t": "fs.err", "path": p, "err": err.Error()})
			return
		}
		out := make([]fsEntry, 0, len(ents))
		for _, e := range ents {
			if strings.HasPrefix(e.Name(), ".") {
				continue
			}
			info, err := e.Info()
			if err != nil {
				continue
			}
			out = append(out, fsEntry{Name: e.Name(), Dir: e.IsDir(), Size: info.Size(), MTime: info.ModTime().Unix()})
		}
		sort.Slice(out, func(i, j int) bool {
			if out[i].Dir != out[j].Dir {
				return out[i].Dir
			}
			return strings.ToLower(out[i].Name) < strings.ToLower(out[j].Name)
		})
		if len(out) > 5000 {
			out = out[:5000]
		}
		fm.reply(map[string]any{"t": "fs.list", "path": p, "parent": filepath.Dir(p), "sep": string(filepath.Separator), "entries": out, "roots": roots()})
	case "fs.get":
		go fm.send(r.XID, r.Path)
	case "fs.put":
		dir := r.Dir
		if dir == "" {
			dir = defaultInbox()
		}
		name := filepath.Base(filepath.Clean("/" + r.Name))
		if name == "/" || name == "." || name == "" {
			name = "file"
		}
		os.MkdirAll(dir, 0o755)
		path := uniquePath(filepath.Join(dir, name))
		f, err := os.Create(path)
		if err != nil {
			fm.reply(map[string]any{"t": "fs.err", "xid": r.XID, "err": err.Error()})
			return
		}
		fm.mu.Lock()
		fm.put[r.XID] = &upload{f: f, path: path, size: r.Size}
		fm.mu.Unlock()
		fm.reply(map[string]any{"t": "fs.ready", "xid": r.XID, "path": path})
		if r.Size == 0 {
			fm.finish(r.XID)
		}
	case "fs.cancel":
		fm.mu.Lock()
		if c := fm.get[r.XID]; c != nil {
			close(c)
			delete(fm.get, r.XID)
		}
		u := fm.put[r.XID]
		delete(fm.put, r.XID)
		fm.mu.Unlock()
		if u != nil {
			u.mu.Lock()
			if !u.closed {
				u.closed = true
				u.f.Close()
			}
			u.mu.Unlock()
			os.Remove(u.path)
		}
	case "fs.mkdir":
		if err := os.MkdirAll(filepath.Clean(r.Path), 0o755); err != nil {
			fm.reply(map[string]any{"t": "fs.err", "path": r.Path, "err": err.Error()})
		}
	case "fs.delete":
		p := filepath.Clean(r.Path)
		if len(p) < 4 { // refuse "/" and drive roots
			return
		}
		if err := os.RemoveAll(p); err != nil {
			fm.reply(map[string]any{"t": "fs.err", "path": r.Path, "err": err.Error()})
		}
	}
}

func uniquePath(p string) string {
	if _, err := os.Stat(p); os.IsNotExist(err) {
		return p
	}
	ext := filepath.Ext(p)
	base := strings.TrimSuffix(p, ext)
	for i := 1; i < 1000; i++ {
		c := base + " (" + itoa(i) + ")" + ext
		if _, err := os.Stat(c); os.IsNotExist(err) {
			return c
		}
	}
	return base + "-" + itoa(int(time.Now().Unix())) + ext
}

func itoa(i int) string { return strconv.Itoa(i) }

// onData receives upload chunks: [u32 xid][bytes].
func (fm *fileManager) onData(b []byte) {
	if len(b) < 4 {
		return
	}
	xid := binary.LittleEndian.Uint32(b)
	fm.mu.Lock()
	u := fm.put[xid]
	fm.mu.Unlock()
	if u == nil {
		return
	}
	u.mu.Lock()
	if u.closed {
		u.mu.Unlock()
		return
	}
	n, err := u.f.Write(b[4:])
	u.got += int64(n)
	done := u.got >= u.size
	u.mu.Unlock()
	if err != nil {
		fm.reply(map[string]any{"t": "fs.err", "xid": xid, "err": err.Error()})
		return
	}
	if done {
		fm.finish(xid)
	}
}

func (fm *fileManager) finish(xid uint32) {
	fm.mu.Lock()
	u := fm.put[xid]
	delete(fm.put, xid)
	fm.mu.Unlock()
	if u == nil {
		return
	}
	u.mu.Lock()
	if !u.closed {
		u.closed = true
		u.f.Close()
	}
	got := u.got
	u.mu.Unlock()
	fm.reply(map[string]any{"t": "fs.saved", "xid": xid, "path": u.path, "size": got})
}

func (fm *fileManager) send(xid uint32, path string) {
	dc := fm.s.dc[dcFile]
	if dc == nil {
		return
	}
	f, err := os.Open(filepath.Clean(path))
	if err != nil {
		fm.reply(map[string]any{"t": "fs.err", "xid": xid, "err": err.Error()})
		return
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		fm.reply(map[string]any{"t": "fs.err", "xid": xid, "err": err.Error()})
		return
	}
	if st.IsDir() {
		fm.reply(map[string]any{"t": "fs.err", "xid": xid, "err": "is a directory"})
		return
	}
	cancel := make(chan struct{})
	fm.mu.Lock()
	fm.get[xid] = cancel
	fm.mu.Unlock()
	defer func() {
		fm.mu.Lock()
		delete(fm.get, xid)
		fm.mu.Unlock()
	}()
	fm.reply(map[string]any{"t": "fs.begin", "xid": xid, "name": st.Name(), "size": st.Size()})

	const chunk = 60 << 10
	const high = 8 << 20
	low := make(chan struct{}, 1)
	dc.SetBufferedAmountLowThreshold(2 << 20)
	dc.OnBufferedAmountLow(func() {
		select {
		case low <- struct{}{}:
		default:
		}
	})
	buf := make([]byte, 4+chunk)
	binary.LittleEndian.PutUint32(buf, xid)
	var sent int64
	for {
		select {
		case <-cancel:
			return
		case <-fm.s.done:
			return
		default:
		}
		for dc.BufferedAmount() > high {
			select {
			case <-low:
			case <-time.After(500 * time.Millisecond):
			case <-cancel:
				return
			case <-fm.s.done:
				return
			}
		}
		n, err := f.Read(buf[4:])
		if n > 0 {
			if dc.ReadyState() != webrtc.DataChannelStateOpen {
				return
			}
			if e := dc.Send(append([]byte(nil), buf[:4+n]...)); e != nil {
				return
			}
			sent += int64(n)
		}
		if err == io.EOF {
			break
		}
		if err != nil {
			fm.reply(map[string]any{"t": "fs.err", "xid": xid, "err": err.Error()})
			return
		}
	}
	fm.reply(map[string]any{"t": "fs.end", "xid": xid, "size": sent})
}

func (fm *fileManager) closeAll() {
	fm.mu.Lock()
	puts := make([]*upload, 0, len(fm.put))
	for id, u := range fm.put {
		puts = append(puts, u)
		delete(fm.put, id)
	}
	for id, c := range fm.get {
		close(c)
		delete(fm.get, id)
	}
	fm.mu.Unlock()
	for _, u := range puts {
		u.mu.Lock()
		if !u.closed {
			u.closed = true
			u.f.Close()
		}
		incomplete := u.got < u.size
		u.mu.Unlock()
		if incomplete {
			os.Remove(u.path)
		}
	}
}
