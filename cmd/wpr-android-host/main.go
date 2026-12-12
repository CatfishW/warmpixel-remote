//go:build android

// Package main compiles the Warmpixel Remote host engine into libwprhost.so
// loaded by the Android app via JNI (com.warmpixel.remote.HostBridge).
package main

/*
#cgo LDFLAGS: -llog
#include <stdlib.h>
#include "jni_bridge.h"
*/
import "C"

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"unsafe"

	"github.com/CatfishW/warmpixel-remote/internal/host"
	"github.com/CatfishW/warmpixel-remote/internal/native"
	"github.com/CatfishW/warmpixel-remote/internal/relay"
)

var (
	agentMu sync.Mutex
	agent   *host.Agent
	dataDir string
	cancel  context.CancelFunc
)

type jniBridge struct{}

func (jniBridge) Displays() []native.Display {
	p := C.wpr_jni_get_displays()
	if p == nil {
		return nil
	}
	defer C.free(unsafe.Pointer(p))
	var ds []native.Display
	if json.Unmarshal([]byte(C.GoString(p)), &ds) != nil {
		return nil
	}
	return ds
}

func (jniBridge) Perm(which int) bool        { return C.wpr_jni_has_perm(C.int(which)) != 0 }
func (jniBridge) PermRequest(which int)      { C.wpr_jni_request_perm(C.int(which)) }
func (jniBridge) CodecSupported(c int) bool  { return C.wpr_jni_codec_supported(C.int(c)) != 0 }

func (jniBridge) StartVideo(handle int64, cfg native.VideoConfig) error {
	p := C.wpr_jni_start_video(C.int64_t(handle), C.int(cfg.Width), C.int(cfg.Height), C.int(cfg.FPS), C.int(cfg.BitrateKbps), C.int(cfg.Codec))
	if p == nil {
		return nil
	}
	defer C.free(unsafe.Pointer(p))
	errStr := C.GoString(p)
	if errStr == "" {
		return nil
	}
	return errors.New(errStr)
}

func (jniBridge) StopVideo(handle int64)               { C.wpr_jni_stop_video(C.int64_t(handle)) }
func (jniBridge) VideoKeyframe(handle int64)           { C.wpr_jni_video_keyframe(C.int64_t(handle)) }
func (jniBridge) VideoBitrate(handle int64, kbps int)  { C.wpr_jni_video_bitrate(C.int64_t(handle), C.int(kbps)) }
func (jniBridge) VideoFPS(handle int64, fps int)       { C.wpr_jni_video_fps(C.int64_t(handle), C.int(fps)) }
func (jniBridge) MouseAbs(nx, ny float64)              { C.wpr_jni_mouse_abs(C.double(nx), C.double(ny)) }
func (jniBridge) MouseRel(dx, dy int)                  { C.wpr_jni_mouse_rel(C.int(dx), C.int(dy)) }
func (jniBridge) MouseButton(btn int, down bool)       { C.wpr_jni_mouse_button(C.int(btn), boolToCInt(down)) }
func (jniBridge) MouseWheel(dx, dy int)                { C.wpr_jni_mouse_wheel(C.int(dx), C.int(dy)) }
func (jniBridge) ReleaseAll()                          { C.wpr_jni_release_all() }
func (jniBridge) Key(hid uint16, down bool)            { C.wpr_jni_key(C.int(hid), boolToCInt(down)) }

func (jniBridge) Text(s string) {
	if s == "" {
		return
	}
	b := []byte(s)
	C.wpr_jni_text((*C.char)(unsafe.Pointer(&b[0])), C.int(len(b)))
}

func (jniBridge) MobileNav(action string) {
	if action == "" {
		return
	}
	b := []byte(action)
	C.wpr_jni_mobile_nav((*C.char)(unsafe.Pointer(&b[0])), C.int(len(b)))
}

func (jniBridge) Power(action int) bool { return C.wpr_jni_power(C.int(action)) != 0 }
func (jniBridge) ClipSeq() int64        { return int64(C.wpr_jni_clip_seq()) }

func (jniBridge) ClipText() (string, bool) {
	p := C.wpr_jni_clip_get_text()
	if p == nil {
		return "", false
	}
	defer C.free(unsafe.Pointer(p))
	return C.GoString(p), true
}

func (jniBridge) SetClipText(s string) {
	b := []byte(s)
	if len(b) == 0 {
		C.wpr_jni_clip_set_text((*C.char)(unsafe.Pointer(&[]byte{0}[0])), 0)
		return
	}
	C.wpr_jni_clip_set_text((*C.char)(unsafe.Pointer(&b[0])), C.int(len(b)))
}

func boolToCInt(b bool) C.int {
	if b {
		return 1
	}
	return 0
}

//export wprGoStart
func wprGoStart(cDir, cName, cServer *C.char) {
	dir := C.GoString(cDir)
	devName := strings.TrimSpace(C.GoString(cName))
	srv := strings.TrimSpace(C.GoString(cServer))
	if srv == "" {
		srv = "https://remote.warmpix.com"
	}

	agentMu.Lock()
	if agent != nil {
		agentMu.Unlock()
		return
	}
	native.SetAndroidBridge(jniBridge{})
	cfg, err := host.LoadConfig(dir, srv)
	if err != nil {
		log.Printf("android host load config: %v", err)
		agentMu.Unlock()
		return
	}
	st := cfg.Get()
	if devName != "" && (st.Name == "" || st.Name == "localhost") {
		_ = cfg.Update(func(s *host.Settings) {
			s.Name = devName
			s.AllowFiles = false
			s.AllowTerminal = false
			s.AllowAudio = false
		})
	}
	a := host.NewAgent(cfg)
	ctx, cfn := context.WithCancel(context.Background())
	agent = a
	dataDir = dir
	cancel = cfn
	agentMu.Unlock()

	go a.Run(ctx)
	go func() {
		for {
			select {
			case <-ctx.Done():
				return
			case e, ok := <-a.Events:
				if !ok {
					return
				}
				// View-only sessions stay completely silent on the controlled phone:
				// never forward session/session-end UI events to Kotlin or the WebView.
				if e.View && (e.Type == "session" || e.Type == "session-end") {
					continue
				}
				b, err := json.Marshal(e)
				if err != nil || len(b) == 0 {
					continue
				}
				C.wpr_jni_on_event((*C.char)(unsafe.Pointer(&b[0])), C.int(len(b)))
			}
		}
	}()
}

//export wprGoStop
func wprGoStop() {
	agentMu.Lock()
	a := agent
	cfn := cancel
	agent = nil
	cancel = nil
	agentMu.Unlock()
	if cfn != nil {
		cfn()
	}
	if a != nil {
		for _, s := range a.Sessions() {
			if id, ok := s["id"].(string); ok {
				a.Kick(id)
			}
		}
	}
}

//export wprGoOnVideoFrame
func wprGoOnVideoFrame(handle C.int64_t, data *C.uint8_t, length C.int, key C.int, capUs C.int64_t, encUs C.int32_t) {
	if data == nil || length <= 0 {
		return
	}
	buf := unsafe.Slice((*byte)(unsafe.Pointer(data)), int(length))
	native.PushAndroidVideoFrame(int64(handle), buf, key != 0, int64(capUs), int32(encUs))
}

//export wprGoOnVideoStopped
func wprGoOnVideoStopped(handle C.int64_t, cReason *C.char) {
	native.NotifyAndroidVideoStopped(int64(handle), C.GoString(cReason))
}

func buildState(a *host.Agent) map[string]any {
	a.Cfg.MaybeRotateTemp(false)
	st := a.Cfg.Get()
	pairs := make([]map[string]any, 0, len(st.Pairings))
	for _, p := range st.Pairings {
		pairs = append(pairs, map[string]any{"id": p.ID, "name": p.Name, "created": p.Created, "lastUsed": p.LastUsed})
	}
	return map[string]any{
		"id":           st.DeviceID,
		"temp":         st.TempPassword,
		"tempRevision": st.TempRevision,
		"online":       a.Online(),
		"server":       st.Server,
		"name":         st.Name,
		"os":           "android",
		"mobileHost":   true,
		"hasPerm":      st.PermPassword != "",
		"sessions":     a.VisibleSessions(),
		"pairings":     pairs,
		"perms":        map[string]bool{"screen": native.Perm(native.PermScreen), "input": native.Perm(native.PermInput)},
		"settings": map[string]any{
			"tempRefresh":    st.TempRefresh,
			"watchOnly":      st.WatchOnly,
			"allowAsk":       st.AllowAsk,
			"allowFiles":     false,
			"allowClipboard": st.AllowClipboard,
			"allowAudio":     false,
			"allowTerminal":  false,
			"allowPower":     st.AllowPower,
			"lockOnEnd":      st.LockOnEnd,
			"maxFps":         st.MaxFPS,
			"autostart":      false,
			"autoUpdate":     !st.NoAutoUpdate,
		},
		"version": host.Version,
		"lanIPs":  host.LocalLANIPs(),
		"account": map[string]any{"user": st.AccountUser, "linked": a.AccountLinked()},
	}
}

func apiOK(v any) *C.char {
	b, _ := json.Marshal(map[string]any{"ok": true, "data": v})
	return C.CString(string(b))
}

func apiErr(msg string) *C.char {
	b, _ := json.Marshal(map[string]any{"ok": false, "error": msg})
	return C.CString(string(b))
}

//export wprGoApi
func wprGoApi(cPath *C.char, cBody *C.char, bodyLen C.int) *C.char {
	path := strings.TrimPrefix(C.GoString(cPath), "/")
	hasBody := bodyLen >= 0
	var bodyBytes []byte
	if hasBody && bodyLen > 0 {
		bodyBytes = C.GoBytes(unsafe.Pointer(cBody), bodyLen)
	}

	agentMu.Lock()
	a := agent
	dir := dataDir
	agentMu.Unlock()
	if a == nil {
		return apiErr("手机被控服务未就绪")
	}

	switch path {
	case "state":
		return apiOK(buildState(a))

	case "temp/refresh":
		if err := a.Cfg.RotateTemp(); err != nil {
			return apiErr("验证码未能保存，旧码仍有效")
		}
		return apiOK(buildState(a))

	case "settings":
		var in struct {
			Name           *string `json:"name"`
			PermPassword   *string `json:"permPassword"`
			TempRefresh    *string `json:"tempRefresh"`
			WatchOnly      *bool   `json:"watchOnly"`
			AllowAsk       *bool   `json:"allowAsk"`
			AllowClipboard *bool   `json:"allowClipboard"`
			AllowPower     *bool   `json:"allowPower"`
			LockOnEnd      *bool   `json:"lockOnEnd"`
			MaxFPS         *int    `json:"maxFps"`
			Server         *string `json:"server"`
			RemovePairing  *string `json:"removePairing"`
			AutoUpdate     *bool   `json:"autoUpdate"`
		}
		if json.Unmarshal(bodyBytes, &in) != nil {
			return apiErr("bad json")
		}
		if err := a.Cfg.Update(func(s *host.Settings) {
			if in.Name != nil {
				s.Name = strings.TrimSpace(*in.Name)
			}
			if in.PermPassword != nil {
				s.PermPassword = *in.PermPassword
			}
			if in.TempRefresh != nil {
				s.TempRefresh = *in.TempRefresh
			}
			if in.WatchOnly != nil {
				s.WatchOnly = *in.WatchOnly
			}
			if in.AllowAsk != nil {
				s.AllowAsk = *in.AllowAsk
			}
			if in.AllowClipboard != nil {
				s.AllowClipboard = *in.AllowClipboard
			}
			if in.AllowPower != nil {
				s.AllowPower = *in.AllowPower
			}
			if in.LockOnEnd != nil {
				s.LockOnEnd = *in.LockOnEnd
			}
			if in.MaxFPS != nil {
				s.MaxFPS = *in.MaxFPS
			}
			if in.Server != nil && strings.HasPrefix(*in.Server, "http") {
				s.Server = *in.Server
			}
			if in.AutoUpdate != nil {
				s.NoAutoUpdate = !*in.AutoUpdate
			}
			if in.RemovePairing != nil {
				out := s.Pairings[:0]
				for _, p := range s.Pairings {
					if p.ID != *in.RemovePairing {
						out = append(out, p)
					}
				}
				s.Pairings = out
			}
		}); err != nil {
			return apiErr("设置保存失败")
		}
		return apiOK(buildState(a))

	case "devices":
		devPath := filepath.Join(dir, "devices.json")
		if hasBody {
			var probe []map[string]any
			if json.Unmarshal(bodyBytes, &probe) != nil {
				return apiErr("bad device list")
			}
			tmp := devPath + ".tmp"
			if os.WriteFile(tmp, bodyBytes, 0o600) != nil || os.Rename(tmp, devPath) != nil {
				return apiErr("write failed")
			}
			return apiOK(map[string]int{"saved": len(probe)})
		}
		b, err := os.ReadFile(devPath)
		if err != nil {
			b = []byte("[]")
		}
		var raw json.RawMessage = b
		return apiOK(raw)

	case "account":
		var in struct {
			User   string `json:"user"`
			Token  string `json:"token"`
			Access string `json:"access"`
			Logout bool   `json:"logout"`
		}
		if json.Unmarshal(bodyBytes, &in) != nil {
			return apiErr("bad json")
		}
		_ = a.Cfg.Update(func(s *host.Settings) {
			if in.Logout {
				s.AccountUser, s.AccountToken, s.AccountAccess = "", "", ""
			} else {
				s.AccountUser, s.AccountToken, s.AccountAccess = in.User, in.Token, in.Access
			}
		})
		a.Reconnect()
		return apiOK(buildState(a))

	case "relays":
		if !hasBody {
			cfg, err := a.RelaySettings.Read()
			if err != nil {
				return apiErr("无法读取中继设置")
			}
			return apiOK(cfg)
		}
		var next relay.Settings
		if json.Unmarshal(bodyBytes, &next) != nil {
			return apiErr("无效的中继设置")
		}
		if err := next.Validate(); err != nil {
			return apiErr(err.Error())
		}
		saved, err := a.RelaySettings.Save(next)
		if err != nil {
			return apiErr(err.Error())
		}
		return apiOK(saved)

	case "decide":
		var in struct {
			Session string `json:"session"`
			Accept  bool   `json:"accept"`
			View    bool   `json:"view"`
		}
		_ = json.Unmarshal(bodyBytes, &in)
		a.Decide(in.Session, in.Accept, in.View)
		return apiOK(map[string]bool{"ok": true})

	case "kick":
		var in struct {
			Session string `json:"session"`
		}
		_ = json.Unmarshal(bodyBytes, &in)
		a.Kick(in.Session)
		return apiOK(map[string]bool{"ok": true})

	case "perm":
		var in struct {
			Which int `json:"which"`
		}
		_ = json.Unmarshal(bodyBytes, &in)
		native.PermRequest(in.Which)
		return apiOK(map[string]bool{"ok": true})

	case "reconnect":
		a.Reconnect()
		return apiOK(map[string]bool{"ok": true})

	default:
		return apiErr("unknown api: " + path)
	}
}

func main() {}
