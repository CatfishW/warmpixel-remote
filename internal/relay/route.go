package relay

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/coder/websocket"
	"github.com/pion/webrtc/v4"

	"github.com/CatfishW/warmpixel-remote/internal/secureurl"
)

var ErrUnavailable = errors.New("所选中继不可用，且已关闭系统备用")

type Route struct {
	Servers      []webrtc.ICEServer
	Policy       webrtc.ICETransportPolicy
	Name         string
	UsedFallback bool
}

func discover(ctx context.Context, n Node) ([]webrtc.ICEServer, error) {
	if n.Kind == "turn" {
		return []webrtc.ICEServer{{URLs: []string{n.Address}, Username: n.Username, Credential: n.Password}}, nil
	}
	endpoint, e := secureurl.Signaling(n.Address)
	if e != nil {
		return nil, e
	}
	client := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	var data []byte
	if n.JoinToken != "" {
		base := strings.TrimSuffix(strings.Replace(endpoint, "ws", "http", 1), "/ws")
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, base+"/api/relay/credentials", nil)
		if err != nil {
			return nil, errors.New("无效的私有节点地址")
		}
		req.Header.Set("Authorization", "Bearer "+n.JoinToken)
		resp, err := client.Do(req)
		if err != nil {
			return nil, errors.New("无法连接到私有节点")
		}
		defer resp.Body.Close()
		if resp.StatusCode != 200 {
			return nil, errors.New("私有节点未签发凭据，请检查加入码")
		}
		data, e = io.ReadAll(io.LimitReader(resp.Body, (64<<10)+1))
		if e != nil || len(data) > 64<<10 {
			return nil, errors.New("私有节点响应无效")
		}
	} else {
		ws, _, e := websocket.Dial(ctx, endpoint, &websocket.DialOptions{HTTPClient: client})
		if e != nil {
			return nil, errors.New("无法连接到 Warmpixel 节点")
		}
		defer ws.CloseNow()
		ws.SetReadLimit(64 << 10)
		// Discovery uses no account token, device code, machine name or access key.
		if e = ws.Write(ctx, websocket.MessageText, []byte(`{"t":"ctl","name":"Warmpixel Relay","os":"client"}`)); e != nil {
			return nil, e
		}
		_, data, e = ws.Read(ctx)
		if e != nil {
			return nil, e
		}
	}
	var m struct {
		T   string
		ICE []struct {
			URLs                 []string
			Username, Credential string
		}
	}
	if json.Unmarshal(data, &m) != nil || (n.JoinToken == "" && m.T != "welcome") {
		return nil, errors.New("节点没有返回有效的中继信息")
	}
	var servers []webrtc.ICEServer
	for _, srv := range m.ICE {
		if srv.Username == "" || srv.Credential == "" || len(srv.Username) > 512 || len(srv.Credential) > 1024 {
			continue
		}
		var urls []string
		for _, u := range srv.URLs {
			if validTurn(u) {
				urls = append(urls, u)
			}
			if len(urls) == 3 {
				break
			}
		}
		if len(urls) > 0 {
			servers = append(servers, webrtc.ICEServer{URLs: urls, Username: srv.Username, Credential: srv.Credential})
		}
		if len(servers) == 4 {
			break
		}
	}
	if len(servers) == 0 {
		return nil, errors.New("该站点没有提供 TURN 中继")
	}
	return servers, nil
}

// A relay candidate proves a real authenticated allocation, including TCP/TLS.
// The temporary peer has no media or remote description and is always closed.
func probeDetail(ctx context.Context, servers []webrtc.ICEServer) (time.Duration, bool, error) {
	start := time.Now()
	pc, e := webrtc.NewPeerConnection(webrtc.Configuration{ICEServers: servers, ICETransportPolicy: webrtc.ICETransportPolicyRelay})
	if e != nil {
		return 0, false, e
	}
	defer pc.Close()
	type outcome struct {
		ok  bool
		udp bool
	}
	result := make(chan outcome, 1)
	pc.OnICECandidate(func(c *webrtc.ICECandidate) {
		if c == nil || c.Typ == webrtc.ICECandidateTypeRelay {
			select {
			case result <- outcome{ok: c != nil, udp: c != nil && c.Protocol == webrtc.ICEProtocolUDP}:
			default:
			}
		}
	})
	if _, e = pc.CreateDataChannel("check", nil); e != nil {
		return 0, false, e
	}
	offer, e := pc.CreateOffer(nil)
	if e != nil {
		return 0, false, e
	}
	if e = pc.SetLocalDescription(offer); e != nil {
		return 0, false, e
	}
	select {
	case out := <-result:
		if out.ok {
			return time.Since(start), out.udp, nil
		}
	case <-ctx.Done():
	}
	return 0, false, errors.New("TURN 分配未成功")
}

func probe(ctx context.Context, servers []webrtc.ICEServer) error {
	_, _, err := probeDetail(ctx, servers)
	return err
}

func systemRoute(route Route) (Route, error) {
	if route.Policy == webrtc.ICETransportPolicyRelay {
		for _, server := range route.Servers {
			for _, u := range server.URLs {
				if validTurn(u) {
					return route, nil
				}
			}
		}
		return Route{}, ErrUnavailable
	}
	return route, nil
}

func Resolve(ctx context.Context, cfg Settings, system []webrtc.ICEServer) (Route, error) {
	route := Route{Servers: system, Policy: webrtc.ICETransportPolicyAll}
	if cfg.Force {
		route.Policy = webrtc.ICETransportPolicyRelay
	}
	n := cfg.Selected()
	if n == nil {
		return systemRoute(route)
	}
	lookup, cancel := context.WithTimeout(ctx, 4*time.Second)
	custom, e := discover(lookup, *n)
	cancel()
	if e == nil && (cfg.Fallback || cfg.Force) {
		check, cancel := context.WithTimeout(ctx, 4*time.Second)
		e = probe(check, custom)
		cancel()
	}
	if ctx.Err() != nil {
		return Route{}, ctx.Err()
	}
	if e != nil {
		if cfg.Fallback {
			route.UsedFallback = true
			return systemRoute(route)
		}
		if cfg.Force {
			return Route{}, ErrUnavailable
		}
		// Direct candidates can still connect when the operator chose direct-first.
		route.Servers = nil
		return route, nil
	}
	route.Servers = custom
	route.Name = n.Name
	return route, nil
}
