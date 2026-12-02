package pake

import (
	"encoding/hex"
	"strings"
)

// Fingerprint requires the same SHA-256 certificate on every media transport.
// A session-level fingerprint covers each m= section unless overridden.
func Fingerprint(sdp string) string {
	if len(sdp) > 128<<10 {
		return ""
	}
	var identity string
	var media, session, covered bool
	for _, raw := range strings.Split(sdp, "\n") {
		line := strings.TrimSpace(raw)
		if strings.HasPrefix(line, "m=") {
			if media && !covered {
				return ""
			}
			media, covered = true, session
			continue
		}
		v, ok := strings.CutPrefix(line, "a=fingerprint:")
		if !ok {
			continue
		}
		fields := strings.Fields(v)
		if len(fields) != 2 || !strings.EqualFold(fields[0], "sha-256") || len(fields[1]) != 95 {
			return ""
		}
		octets := strings.Split(fields[1], ":")
		if len(octets) != 32 {
			return ""
		}
		for _, part := range octets {
			if len(part) != 2 {
				return ""
			}
			if _, err := hex.DecodeString(part); err != nil {
				return ""
			}
		}
		normalized := "sha-256 " + strings.ToLower(fields[1])
		if identity != "" && identity != normalized {
			return ""
		}
		identity, covered = normalized, true
		if !media {
			session = true
		}
	}
	if !media || !covered {
		return ""
	}
	return identity
}
