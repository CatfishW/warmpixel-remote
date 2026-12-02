//go:build darwin || linux

package host

import (
	"context"
	"net"
	"syscall"
)

func broadcastConn() (net.PacketConn, error) {
	lc := net.ListenConfig{Control: func(_, _ string, c syscall.RawConn) error {
		var serr error
		c.Control(func(fd uintptr) { serr = syscall.SetsockoptInt(int(fd), syscall.SOL_SOCKET, syscall.SO_BROADCAST, 1) })
		return serr
	}}
	return lc.ListenPacket(context.Background(), "udp4", ":0")
}
