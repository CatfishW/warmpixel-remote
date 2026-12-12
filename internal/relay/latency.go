package relay

import (
	"context"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/pion/webrtc/v4"
)

// Rank only servers already supplied by this device's signaling registry.
// Keep STUN candidates even when a genuinely slower TURN region is omitted.
type routeProbe struct {
	key  string
	done chan struct{}
	fast []int
}

type SystemRoutes struct {
	pending   *routeProbe
	mu        sync.Mutex
	key       string
	until     time.Time
	preferred []int
}

func systemChoices(servers []webrtc.ICEServer, fast []int) []webrtc.ICEServer {
	return choices(servers, fast, false)
}

// With a small registry, keep UDP alternatives even when they take longer to
// allocate locally. The far peer may sit next to that relay.
func choices(servers []webrtc.ICEServer, fast []int, keepUDP bool) []webrtc.ICEServer {
	if len(fast) == 0 {
		return servers
	}
	keep := make(map[int]bool, len(fast))
	out := make([]webrtc.ICEServer, 0, len(servers))
	for _, i := range fast {
		if i >= 0 && i < len(servers) {
			keep[i] = true
			out = append(out, servers[i])
		}
	}
	for i, s := range servers {
		if keep[i] {
			continue
		}
		var urls []string
		for _, u := range s.URLs {
			if keepUDP && len(servers) <= 4 && strings.HasPrefix(u, "turn:") && !strings.Contains(u, "transport=tcp") {
				urls = append(urls, u)
			} else if strings.HasPrefix(u, "stun:") || strings.HasPrefix(u, "stuns:") {
				urls = append(urls, u)
			}
		}
		if len(urls) > 0 {
			s.URLs = urls
			out = append(out, s)
		}
	}
	return out
}

func routeKey(servers []webrtc.ICEServer) string {
	var key strings.Builder
	for _, s := range servers {
		key.WriteString(strings.Join(s.URLs, "\x00"))
		key.WriteByte('\n')
	}
	return key.String()
}

func (r *SystemRoutes) Select(ctx context.Context, servers []webrtc.ICEServer, fresh bool) []webrtc.ICEServer {
	if len(servers) < 2 || len(servers) > 12 {
		return servers
	}
	k := routeKey(servers)
	r.mu.Lock()
	if !fresh && r.key == k && time.Now().Before(r.until) {
		cached := r.preferred
		r.mu.Unlock()
		return systemChoices(servers, cached)
	}
	if existing := r.pending; existing != nil && existing.key == k {
		r.mu.Unlock()
		select {
		case <-existing.done:
			return systemChoices(servers, existing.fast)
		case <-ctx.Done():
			return servers
		}
	}
	pending := &routeProbe{key: k, done: make(chan struct{})}
	r.pending = pending
	r.mu.Unlock()
	check, cancel := context.WithTimeout(ctx, 1800*time.Millisecond)
	defer cancel()
	type result struct {
		index int
		score time.Duration
		ok    bool
	}
	results := make(chan result, len(servers))
	for i, server := range servers {
		go func(idx int, srv webrtc.ICEServer) {
			hasUDP := false
			for _, u := range srv.URLs {
				lu := strings.ToLower(u)
				if strings.HasPrefix(lu, "turn:") && !strings.Contains(lu, "transport=tcp") {
					hasUDP = true
					break
				}
			}
			rtt, _, err := probeDetail(check, []webrtc.ICEServer{srv})
			score := rtt
			if !hasUDP {
				// Prefer UDP TURN over TCP-only TURN on close RTTs to avoid head-of-line blocking.
				score += 12 * time.Millisecond
			}
			results <- result{index: idx, score: score, ok: err == nil}
		}(i, server)
	}
	start := time.Now()
	var hits []result
	var window <-chan time.Time
	var timer *time.Timer
collect:
	for remaining := len(servers); remaining > 0; remaining-- {
		select {
		case hit := <-results:
			if !hit.ok {
				continue
			}
			hits = append(hits, hit)
			if len(hits) == 1 {
				// Give sibling regional nodes a fair window to reply so the true fastest node wins.
				wait := min(260*time.Millisecond, max(100*time.Millisecond, time.Since(start)*3/2))
				timer = time.NewTimer(wait)
				defer timer.Stop()
				window = timer.C
			}
		case <-window:
			break collect
		case <-check.Done():
			break collect
		}
	}
	sort.Slice(hits, func(i, j int) bool { return hits[i].score < hits[j].score })
	limit := min(3, len(hits))
	near := make([]int, 0, limit)
	for i := 0; i < limit; i++ {
		near = append(near, hits[i].index)
	}
	r.mu.Lock()
	pending.fast = near
	if r.pending == pending {
		r.pending = nil
		if len(near) > 0 {
			r.key = k
			r.preferred = near
			r.until = time.Now().Add(90 * time.Second)
		}
	}
	close(pending.done)
	r.mu.Unlock()
	return systemChoices(servers, near)
}

// ForConnect uses a cached ranking without delaying direct ICE checks. Keep
// every configured fallback on a cache miss, with one shared background probe.
func (r *SystemRoutes) ForConnect(servers []webrtc.ICEServer) []webrtc.ICEServer {
	if len(servers) < 2 || len(servers) > 12 {
		return servers
	}
	k := routeKey(servers)
	r.mu.Lock()
	if r.key == k && time.Now().Before(r.until) {
		cached := r.preferred
		r.mu.Unlock()
		return choices(servers, cached, true)
	}
	pending := r.pending != nil && r.pending.key == k
	r.mu.Unlock()
	if !pending {
		go r.Select(context.Background(), servers, false)
	}
	return servers
}
