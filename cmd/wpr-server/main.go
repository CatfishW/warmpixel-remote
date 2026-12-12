// wpr-server: Warmpixel Remote rendezvous + relay node.
//
// Modes:
//
//	primary  signaling + device registry + TURN + web client
//	edge     reverse-proxies /ws and /api to a primary, runs local TURN, serves web client
//	turn     TURN relay only
package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	sig "github.com/CatfishW/warmpixel-remote/internal/signal"
)

var version = "dev"

func main() {
	showVersion := flag.Bool("version", false, "print the server version and exit")
	mode := flag.String("mode", "primary", "primary | edge | turn")
	listen := flag.String("listen", "127.0.0.1:8470", "HTTP listen address (TLS is terminated by nginx)")
	webDir := flag.String("web", "", "directory with the built web client (optional)")
	dbPath := flag.String("db", "wpr.db", "device registry (primary)")
	relaysPath := flag.String("relays", "", "relays.json: regions advertised to clients")
	secret := flag.String("turn-secret", os.Getenv("WPR_TURN_SECRET"), "shared TURN REST secret (same on all nodes)")
	turnListen := flag.String("turn-listen", ":3478", "TURN listen address; empty disables TURN")
	turnTCPOnly := flag.Bool("turn-tcp-only", false, "listen for TURN on TCP only (no UDP 3478 listener)")
	publicIP := flag.String("public-ip", "", "public IPv4 of this node (TURN relay address)")
	minPort := flag.Int("relay-min", 49160, "lowest relay port")
	maxPort := flag.Int("relay-max", 49359, "highest relay port")
	primary := flag.String("primary", "", "edge mode: base URL of the primary, e.g. https://remote.warmpix.com")
	trustProxy := flag.Bool("trust-proxy", true, "trust X-Real-IP from a local reverse proxy")
	flag.Parse()
	if *showVersion {
		fmt.Println(version)
		return
	}

	if *turnListen != "" && *publicIP != "" {
		if *secret == "" {
			log.Fatal("TURN needs -turn-secret or WPR_TURN_SECRET")
		}
		ts, err := sig.StartTURN(sig.TurnConfig{Listen: *turnListen, PublicIP: *publicIP, MinPort: uint16(*minPort), MaxPort: uint16(*maxPort), Secret: *secret, TCPOnly: *turnTCPOnly})
		if err != nil {
			log.Fatalf("turn: %v", err)
		}
		defer ts.Close()
	}

	mux := http.NewServeMux()
	if invite := os.Getenv("WPR_RELAY_JOIN_TOKEN"); invite != "" {
		if *mode != "turn" {
			log.Fatal("WPR_RELAY_JOIN_TOKEN is supported only in standalone -mode turn")
		}
		_, portText, err := net.SplitHostPort(*turnListen)
		if err != nil {
			log.Fatal("invalid TURN listen address")
		}
		port, err := strconv.Atoi(portText)
		if err != nil {
			log.Fatal("invalid TURN listen port")
		}
		handler, err := sig.PrivateRelayCredentials(*publicIP, port, *secret, invite, *trustProxy)
		if err != nil {
			log.Fatal(err)
		}
		mux.Handle("/api/relay/credentials", handler)
	}
	mux.HandleFunc("/api/health", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Cache-Control", "no-store")
		w.Write([]byte(`{"ok":true,"mode":"` + *mode + `"}`))
	})
	// Tiny RTT probe used by clients to rank signaling endpoints / regions.
	mux.HandleFunc("/api/ping", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Cache-Control", "no-store")
		w.Write([]byte("pong"))
	})

	switch *mode {
	case "primary":
		var relays []sig.Relay
		if *relaysPath != "" {
			b, err := os.ReadFile(*relaysPath)
			if err != nil {
				log.Fatal(err)
			}
			if err := json.Unmarshal(b, &relays); err != nil {
				log.Fatalf("relays.json: %v", err)
			}
		}
		st, err := sig.OpenStore(*dbPath)
		if err != nil {
			log.Fatal(err)
		}
		defer st.Close()
		hub := sig.NewHub(sig.Config{Relays: relays, TurnSecret: *secret, Store: st, TrustProxy: *trustProxy})
		mux.HandleFunc("/ws", hub.ServeWS)
		if err := hub.RegisterAccountAPI(mux); err != nil {
			log.Fatalf("accounts: %v", err)
		}
		mux.HandleFunc("/api/relays", func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("Access-Control-Allow-Origin", "*")
			json.NewEncoder(w).Encode(relays)
		})
		log.Printf("primary: %d devices registered, %d relays", st.Count(), len(relays))
	case "edge":
		u, err := url.Parse(*primary)
		if err != nil || u.Host == "" {
			log.Fatal("edge mode needs -primary https://host")
		}
		rp := httputil.NewSingleHostReverseProxy(u)
		base := rp.Director
		rp.Director = func(r *http.Request) {
			ip := r.Header.Get("X-Real-IP")
			if ip == "" {
				if host, _, err := net.SplitHostPort(r.RemoteAddr); err == nil {
					ip = host
				} else {
					ip = r.RemoteAddr
				}
			}
			base(r)
			r.Host = u.Host
			r.Header.Set("X-Real-IP", ip)
		}
		rp.ModifyResponse = func(resp *http.Response) error {
			for _, hdr := range []string{"Access-Control-Allow-Origin", "X-Content-Type-Options"} {
				if vals := resp.Header.Values(hdr); len(vals) > 1 {
					resp.Header.Set(hdr, vals[0])
				}
			}
			return nil
		}
		rp.FlushInterval = -1
		mux.Handle("/ws", rp)
		mux.Handle("/api/relays", rp)
		mux.Handle("/api/account/", rp)
	case "turn":
	default:
		log.Fatalf("unknown mode %q", *mode)
	}

	if *webDir != "" && *mode != "turn" {
		mux.Handle("/", spa(*webDir))
	}

	srv := &http.Server{Addr: *listen, Handler: mux, ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 20 * time.Second, IdleTimeout: 65 * time.Second, MaxHeaderBytes: 32 << 10}
	go func() {
		log.Printf("http: %s mode on %s", *mode, *listen)
		if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			log.Fatal(err)
		}
	}()
	ch := make(chan os.Signal, 1)
	signal.Notify(ch, syscall.SIGINT, syscall.SIGTERM)
	<-ch
	srv.Close()
}

// spa serves static files and falls back to index.html for client routes.
func spa(dir string) http.Handler {
	fs := http.FileServer(http.Dir(dir))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p := filepath.Join(dir, filepath.Clean("/"+r.URL.Path))
		st, err := os.Stat(p)
		if err == nil && st.IsDir() {
			// A real directory with its own page (e.g. /download/) is served as-is.
			if _, e := os.Stat(filepath.Join(p, "index.html")); e == nil {
				if !strings.HasSuffix(r.URL.Path, "/") {
					http.Redirect(w, r, r.URL.Path+"/", http.StatusMovedPermanently)
					return
				}
				err, st = nil, nil
			}
		}
		if err != nil || (st != nil && st.IsDir() && r.URL.Path != "/") {
			if strings.HasPrefix(r.URL.Path, "/assets/") {
				http.NotFound(w, r)
				return
			}
			r.URL.Path = "/"
		}
		if strings.HasPrefix(r.URL.Path, "/assets/") {
			w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
		} else {
			w.Header().Set("Cache-Control", "no-cache")
		}
		fs.ServeHTTP(w, r)
	})
}
