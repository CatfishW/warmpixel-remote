package relay

import (
	"testing"
	"time"

	"github.com/pion/webrtc/v4"
)

func TestSessionRegionUsesOnlyRegistryAndPreservesDirectChecks(t *testing.T) {
	sites := []webrtc.ICEServer{
		{URLs: []string{"stun:us.example:3478", "turn:us.example:3478?transport=udp"}, Username: "us"},
		{URLs: []string{"stun:cn.example:3478", "turn:cn.example:3478?transport=udp", "turn:cn.example:3478?transport=tcp"}, Username: "cn"},
	}
	registry := []byte(`[{"id":"cn-cd","host":"cn.example","port":3478}]`)
	got := Region(sites, registry, "cn-cd")
	if len(got) != 2 || got[0].Username != "cn" || len(got[0].URLs) != 3 || len(got[1].URLs) != 1 || got[1].URLs[0] != sites[0].URLs[0] {
		t.Fatalf("region selection: %+v", got)
	}
	if bad := Region(sites, registry, "turn:other.example:3478"); bad[0].Username != "us" || len(bad[0].URLs) != 2 {
		t.Fatal("accepted an arbitrary TURN address")
	}
	r := SystemRoutes{preferred: []int{0}, key: routeKey(sites), until: time.Now().Add(time.Minute)}
	auto := r.ForConnect(sites)
	if len(auto) != 2 || len(auto[1].URLs) != 2 || auto[1].Username != "cn" {
		t.Fatalf("distant UDP lost: %+v", auto)
	}
}
