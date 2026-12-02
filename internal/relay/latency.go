package relay

import (
	"context"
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
			if strings.HasPrefix(u, "stun:") || strings.HasPrefix(u, "stuns:") {
				urls = append(urls, u)
			}
		}
		if len(urls) > 0 {
			out = append(out, webrtc.ICEServer{URLs: urls})
		}
	}
	return out
}

func (r *SystemRoutes) Select(ctx context.Context, servers []webrtc.ICEServer, fresh bool) []webrtc.ICEServer {
	if len(servers) < 2 || len(servers) > 8 {
		return servers
	}
	var key strings.Builder
	for _, s := range servers {
		key.WriteString(strings.Join(s.URLs, "\x00"))
		key.WriteByte('\n')
	}
	k := key.String()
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
		ok    bool
	}
	results := make(chan result, len(servers))
	for i, server := range servers {
		go func() {
			results <- result{i, probe(check, []webrtc.ICEServer{server}) == nil}
		}()
	}
	start := time.Now()
	var near []int
	var window <-chan time.Time
	var timer *time.Timer
collect:
	for remaining := len(servers); remaining > 0; remaining-- {
		select {
		case hit := <-results:
			if !hit.ok {
				continue
			}
			near = append(near, hit.index)
			if len(near) == 1 {
				timer = time.NewTimer(min(140*time.Millisecond, max(50*time.Millisecond, time.Since(start)/2)))
				defer timer.Stop()
				window = timer.C
			}
			if len(near) == 2 {
				break collect
			}
		case <-window:
			break collect
		case <-check.Done():
			break collect
		}
	}
	r.mu.Lock()
	pending.fast = near
	if r.pending == pending {
		r.pending = nil
		if len(near) > 0 {
			r.key = k
			r.preferred = near
			r.until = time.Now().Add(2 * time.Minute)
		}
	}
	close(pending.done)
	r.mu.Unlock()
	return systemChoices(servers, near)
}
