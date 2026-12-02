// Package secureurl enforces authenticated public transports while keeping
// loopback development servers usable.
package secureurl

import (
	"errors"
	"net"
	"net/http"
	"net/url"
	"strings"
)

func Allowed(raw string) bool {
	u, err := url.Parse(raw)
	if err != nil || u.Hostname() == "" || u.User != nil || u.Fragment != "" {
		return false
	}
	switch u.Scheme {
	case "https", "wss":
		return true
	case "http", "ws":
		return u.Hostname() == "localhost" || net.ParseIP(u.Hostname()).IsLoopback()
	}
	return false
}
func Signaling(raw string) (string, error) {
	u, err := url.Parse(strings.TrimRight(raw, "/"))
	if err != nil || !Allowed(raw) || u.RawQuery != "" {
		return "", errors.New("public signaling requires HTTPS/WSS")
	}
	if u.Scheme == "https" {
		u.Scheme = "wss"
	} else if u.Scheme == "http" {
		u.Scheme = "ws"
	}
	if !strings.HasSuffix(u.Path, "/ws") {
		u.Path += "/ws"
	}
	return u.String(), nil
}
func Redirect(req *http.Request, via []*http.Request) error {
	if len(via) > 5 || !Allowed(req.URL.String()) || (len(via) > 0 && via[0].URL.Scheme == "https" && req.URL.Scheme != "https") {
		return errors.New("insecure redirect")
	}
	return nil
}
