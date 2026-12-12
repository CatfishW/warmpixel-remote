package relay

import (
	"encoding/json"
	"net"
	"strconv"
	"strings"

	"github.com/pion/webrtc/v4"
)

// Region takes only a registry ID from the controller. URLs and credentials
// always come from the host's own signaling service. Keep STUN from all sites.
func Region(servers []webrtc.ICEServer, registry json.RawMessage, id string) []webrtc.ICEServer {
	var sites []struct {
		ID, Host string
		Port     int
	}
	if id == "" || len(id) > 64 || json.Unmarshal(registry, &sites) != nil {
		return servers
	}
	for _, site := range sites {
		if site.ID != id {
			continue
		}
		addr := net.JoinHostPort(site.Host, strconv.Itoa(site.Port))
		for i, s := range servers {
			for _, url := range s.URLs {
				if strings.SplitN(url, "?", 2)[0] == "turn:"+addr {
					return systemChoices(servers, []int{i})
				}
			}
		}
	}
	return servers
}
