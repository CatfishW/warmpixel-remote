// Package relay stores and resolves the TURN route chosen on this device.
package relay

import (
	"encoding/json"
	"errors"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"unicode"
	"unicode/utf8"

	"github.com/pion/stun/v3"

	"github.com/CatfishW/warmpixel-remote/internal/secureurl"
)

type Node struct {
	JoinToken string `json:"joinToken,omitempty"`
	ID        string `json:"id"`
	Name      string `json:"name"`
	Kind      string `json:"kind"`
	Address   string `json:"address"`
	Username  string `json:"username,omitempty"`
	Password  string `json:"password,omitempty"`
}
type Settings struct {
	Revision uint64 `json:"revision"`
	Active   string `json:"active"`
	Force    bool   `json:"force"`
	Fallback bool   `json:"fallback"`
	Nodes    []Node `json:"nodes"`
}

func Defaults() Settings { return Settings{Fallback: true, Nodes: []Node{}} }
func (s Settings) Selected() *Node {
	for i := range s.Nodes {
		if s.Nodes[i].ID == s.Active {
			return &s.Nodes[i]
		}
	}
	return nil
}

var validID = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,64}$`)
var validDNS = regexp.MustCompile(`^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$`)

func validTurn(raw string) bool {
	if len(raw) > 1024 || strings.ContainsAny(raw, "@/#\\% \t\r\n") {
		return false
	}
	uri, err := stun.ParseURI(raw)
	if err != nil || (uri.Scheme != stun.SchemeTypeTURN && uri.Scheme != stun.SchemeTypeTURNS) || uri.Port < 1 || uri.Port > 65535 {
		return false
	}
	if uri.Scheme == stun.SchemeTypeTURNS && uri.Proto != stun.ProtoTypeTCP {
		return false
	}
	if _, err = netip.ParseAddr(uri.Host); err == nil {
		return true
	}
	if len(uri.Host) > 253 || uri.Host == "" {
		return false
	}
	for _, label := range strings.Split(uri.Host, ".") {
		if !validDNS.MatchString(label) {
			return false
		}
	}
	return true
}
func (s Settings) Validate() error {
	if len(s.Nodes) > 8 {
		return errors.New("最多保存八个中继")
	}
	ids := map[string]bool{}
	for _, n := range s.Nodes {
		if !validID.MatchString(n.ID) || ids[n.ID] {
			return errors.New("无效或重复的中继编号")
		}
		ids[n.ID] = true
		if strings.TrimSpace(n.Name) == "" || utf8.RuneCountInString(n.Name) > 48 || strings.IndexFunc(n.Name, unicode.IsControl) >= 0 {
			return errors.New("请填写 1–48 字的中继名称")
		}
		switch n.Kind {
		case "turn":
			if n.JoinToken != "" || !validTurn(n.Address) {
				return errors.New("TURN 地址或传输方式无效")
			}
			if strings.TrimSpace(n.Username) == "" || n.Password == "" || len(n.Username) > 512 || len(n.Password) > 1024 {
				return errors.New("请输入有效的 TURN 用户名和密码")
			}
		case "warmpixel":
			if len(n.Address) > 1024 || n.Username != "" || n.Password != "" || len(n.JoinToken) > 512 || strings.IndexFunc(n.JoinToken, unicode.IsSpace) >= 0 || strings.IndexFunc(n.JoinToken, unicode.IsControl) >= 0 {
				return errors.New("Warmpixel 节点使用临时凭据")
			}
			if _, e := secureurl.Signaling(n.Address); e != nil {
				return errors.New("请输入有效的 HTTPS 站点地址")
			}
			u, _ := url.Parse(n.Address)
			if p := u.Port(); p != "" {
				v, _ := strconv.Atoi(p)
				if v < 1 || v > 65535 {
					return errors.New("端口超出范围")
				}
			}
		default:
			return errors.New("未知的中继类型")
		}
	}
	if s.Active != "" && !ids[s.Active] {
		return errors.New("选中的中继不存在")
	}
	return nil
}

var ErrConflict = errors.New("中继设置已被更新，请重新打开后再保存")

type Store struct {
	file string
	mu   sync.Mutex
}

func NewStore(dir string) *Store         { return &Store{file: filepath.Join(dir, "personal-relays.json")} }
func (s *Store) Read() (Settings, error) { s.mu.Lock(); defer s.mu.Unlock(); return s.read() }
func (s *Store) read() (Settings, error) {
	cfg := Defaults()
	data, e := os.ReadFile(s.file)
	if errors.Is(e, os.ErrNotExist) {
		return cfg, nil
	}
	if e != nil {
		return cfg, e
	}
	if e = json.Unmarshal(data, &cfg); e != nil {
		return cfg, e
	}
	return cfg, cfg.Validate()
}
func (s *Store) Save(next Settings) (Settings, error) {
	if next.Nodes == nil {
		next.Nodes = []Node{}
	}
	if e := next.Validate(); e != nil {
		return next, e
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	old, e := s.read()
	if e != nil {
		return next, e
	}
	if old.Revision != next.Revision {
		return next, ErrConflict
	}
	next.Revision++
	tmp, e := os.CreateTemp(filepath.Dir(s.file), ".personal-relays-*")
	if e != nil {
		return next, e
	}
	defer os.Remove(tmp.Name())
	e = json.NewEncoder(tmp).Encode(next)
	if e == nil {
		e = tmp.Sync()
	}
	if ce := tmp.Close(); e == nil {
		e = ce
	}
	if e == nil {
		e = os.Rename(tmp.Name(), s.file)
	}
	return next, e
}
