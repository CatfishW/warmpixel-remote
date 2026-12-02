// wpr-agent: Warmpixel Remote host (被控端) + local UI backend.
package main

import (
	"context"
	"flag"
	"fmt"
	"log"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/CatfishW/warmpixel-remote/internal/autostart"
	"github.com/CatfishW/warmpixel-remote/internal/host"
	"github.com/CatfishW/warmpixel-remote/internal/native"
)

var defaultServer = "https://remote.warmpix.com"

func main() {
	if len(os.Args) > 1 && os.Args[1] == "tunnel" {
		runTunnel(os.Args[2:])
		return
	}
	if len(os.Args) > 1 && os.Args[1] == "term" {
		runTerm(os.Args[2:])
		return
	}
	server := flag.String("server", "", "rendezvous server URL (default from config, else "+defaultServer+")")
	dataDir := flag.String("data", host.DataDir(), "config directory")
	ui := flag.String("ui", "127.0.0.1:47470", "local UI listen address (empty = no UI); a fixed port keeps the UI's saved state")
	webDir := flag.String("web", "", "serve the web client from this directory (dev)")
	openUI := flag.Bool("open", true, "open the local UI window on start")
	setPass := flag.String("set-password", "", "set the permanent (unattended) password and exit")
	showVersion := flag.Bool("version", false, "print the version and exit (the updater's pre-launch check)")
	flag.Parse()
	if *showVersion {
		fmt.Println(host.Version)
		return
	}
	desktop := *ui != "" && *setPass == ""
	if desktop {
		// macOS: hand the run over to launchd (crash restart); Windows/Linux:
		// become the supervisor of a child host. Returns in the process that hosts.
		prelaunch(*dataDir, openUI)
	}
	if !acquireSingleInstanceWait() {
		if desktop && *openUI && showRunning(*dataDir) {
			os.Exit(0)
		}
		fmt.Fprintln(os.Stderr, "Warmpixel Remote is already running for this user (set WPR_ALLOW_MULTI=1 to override).")
		os.Exit(0)
	}
	if err := native.Init(); err != nil {
		log.Fatal(err)
	}
	cfg, err := host.LoadConfig(*dataDir, defaultServer)
	if err != nil {
		log.Fatal(err)
	}
	if *server != "" {
		cfg.Update(func(s *host.Settings) { s.Server = *server })
	}
	if *setPass != "" {
		cfg.Update(func(s *host.Settings) { s.PermPassword = *setPass })
		fmt.Println("permanent password updated")
		return
	}
	// With a UI, the home screen shows authorisation buttons; only prompt directly when headless.
	if !native.Perm(native.PermScreen) {
		log.Printf("screen capture permission missing")
		if *ui == "" {
			native.PermRequest(native.PermScreen)
		}
	}
	if !native.Perm(native.PermInput) {
		log.Printf("input (Accessibility) permission missing — remote mouse/keyboard will not work until granted")
		if *ui == "" {
			native.PermRequest(native.PermInput)
		}
	}

	if desktop {
		ensureAutostart(cfg)
	}

	a := host.NewAgent(cfg)
	ctx, cancel := context.WithCancel(context.Background())
	go a.Run(ctx)
	upd := newUpdater(a, *dataDir)
	go upd.run(ctx)

	var uiURL string
	if *ui != "" {
		uiURL, err = startUI(ctx, a, upd, *ui, *webDir, *dataDir)
		if err != nil {
			log.Printf("ui: %v", err)
		} else {
			log.Printf("local UI listening")
		}
	}
	go func() {
		for e := range a.Events {
			uiBroadcast(e)
			switch e.Type {
			case "status":
				platformStatus(cfg.Get(), e.Online)
				if e.Online && !desktop {
					st := cfg.Get()
					fmt.Printf("\n  Warmpixel Remote 已上线\n  设备代码: %s\n  临时密码: %s\n\n", formatID(st.DeviceID), st.TempPassword)
				}
			case "request":
				log.Printf("connection request from %q (%s, %s) — accept it in the UI", e.Name, e.OS, e.IP)
				if e.View {
					platformNotify("观看请求", e.Name+" 请求观看本机")
				} else {
					platformNotify("远控请求", e.Name+" 请求控制本机")
				}
			case "session":
				log.Printf("controlled by %q (%s) via %s", e.Name, e.IP, e.Detail)
				platformSessions(len(a.Sessions()), true)
			case "session-end":
				log.Printf("session with %q ended", e.Name)
				platformSessions(len(a.Sessions()), a.Online())
			}
		}
	}()

	go func() {
		for {
			platformStatus(cfg.Get(), a.Online())
			platformSessions(len(a.Sessions()), a.Online())
			time.Sleep(2 * time.Second)
		}
	}()
	go func() {
		ch := make(chan os.Signal, 1)
		signal.Notify(ch, syscall.SIGINT, syscall.SIGTERM)
		<-ch
		cancel()
		for _, s := range a.Sessions() {
			a.Kick(s["id"].(string))
		}
		os.Exit(0)
	}()
	runMain(uiURL, *openUI)
}

// ensureAutostart switches start-at-login on once (first run of a build that
// has it) and afterwards keeps the entry pointing at the current executable.
func ensureAutostart(cfg *host.Config) {
	st := cfg.Get()
	if !st.AutostartInit || autostart.Enabled() {
		if err := autostart.Set(true); err != nil {
			log.Printf("autostart: %v", err)
			return
		}
	}
	if !st.AutostartInit {
		cfg.Update(func(s *host.Settings) { s.AutostartInit = true })
	}
}

// acquireSingleInstanceWait: right after an update the previous copy may still
// be exiting, so the replacement waits for the lock instead of giving up.
func acquireSingleInstanceWait() bool {
	if acquireSingleInstance() {
		return true
	}
	if os.Getenv("WPR_WAIT_SINGLE") != "1" {
		return false
	}
	for end := time.Now().Add(20 * time.Second); time.Now().Before(end); {
		time.Sleep(300 * time.Millisecond)
		if acquireSingleInstance() {
			return true
		}
	}
	return false
}

// showRunning asks the already-running copy to show its window (second launch
// from the Start menu / desktop). The UI address is kept in the data folder.
func showRunning(dataDir string) bool {
	b, err := os.ReadFile(filepath.Join(dataDir, "ui.url"))
	if err != nil || !strings.HasPrefix(string(b), "http://127.0.0.1:") {
		return false
	}
	openURL(strings.TrimSpace(string(b)))
	return true
}

func formatID(id string) string {
	if len(id) != 9 {
		return id
	}
	return id[:3] + " " + id[3:6] + " " + id[6:]
}
