# Linux host (wpr-agent on Linux)

Status: **X11 (Xorg) sessions are supported.** Wayland sessions are detected and refused for capture with a clear
message (see [Wayland](#wayland)). The implementation lives in `internal/native/*_linux.{c,h}` + `cgo_linux.go`
and implements every function of `internal/native/native.h`.

| Area | Implementation | Status |
|---|---|---|
| Displays | XRandR outputs → CRTC rect, mode refresh, output name; fallback: whole X screen | ✅ |
| Video capture | XShm + XDamage (only dirty row bands are read), dedicated thread paced to `fps` | ✅ |
| Encode | libavcodec: `h264_nvenc` → `h264_vaapi` → `h264_qsv` → `libx264` → `libopenh264` (HEVC/AV1: NVENC → VAAPI → QSV) | ✅ x264 tested; HW paths untested (no GPU in CI) |
| Keyframes | on demand; static screen → last frame re-encoded as IDR immediately (~2-3 ms) | ✅ |
| Live bitrate | NVENC / x264 / QSV reconfigure in place; VAAPI / OpenH264 reopen (≥20 % change, ≤ every 3 s) | ✅ x264 tested |
| Cursor shape | XFixes cursor-change events → straight RGBA (2× upscaled, see below) | ✅ |
| Cursor position | `XQueryPointer` (~7 µs) | ✅ |
| Cursor in video | XFixes image composited only when `show_cursor=1` | ✅ |
| Input | XTest on a private connection, worker thread (calls only enqueue) | ✅ |
| Text input | XKB keysym lookup (+Shift/AltGr), unmapped chars via borrowed spare keycodes | ✅ (äöü €→世界 😀 tested) |
| Input (Wayland) | `/dev/uinput` virtual keyboard/mouse + absolute pointer | ⚠️ implemented, untested |
| Audio | PulseAudio simple API (`@DEFAULT_MONITOR@`, 48 kHz f32 stereo, 10 ms chunks); works on PipeWire via pipewire-pulse; dlopen'ed | ✅ |
| Clipboard | xclip / xsel / wl-clipboard; change detection via XFixes selection events | ✅ text + PNG (xclip) |
| Power | `loginctl` / `systemctl` / DE fallbacks via fork+exec, never blocks | ✅ (not executed in tests) |
| Privacy screen | — | ❌ returns 0 (no X11 way to blank monitors while capturing them) |
| Block local input | — | ❌ returns 0 (see [Unsupported](#unsupported)) |
| Ctrl+Alt+Del (`power 5`) | — | ❌ returns 0 (no SAS on Linux) |

## Build

Go (version from `go.mod`), a C compiler, pkg-config and:

```sh
# Debian / Ubuntu (22.04+, Debian 12+)
sudo apt install build-essential pkg-config libx11-dev libxext-dev libxtst-dev libxfixes-dev \
  libxdamage-dev libxrandr-dev libavcodec-dev libavutil-dev libswscale-dev libopus-dev
# Fedora (RPM Fusion's ffmpeg-devel brings x264 + NVENC; ffmpeg-free has OpenH264 only)
sudo dnf install gcc pkgconf-pkg-config libX11-devel libXext-devel libXtst-devel libXfixes-devel \
  libXdamage-devel libXrandr-devel ffmpeg-free-devel opus-devel
# Arch
sudo pacman -S --needed base-devel libx11 libxext libxtst libxfixes libxdamage libxrandr ffmpeg opus

scripts/linux-build.sh          # -> bin/linux-<arch>/{wpr-agent,wpr-probe}
scripts/linux-build.sh --deps   # prints the install command for this distro
# or by hand:
CGO_ENABLED=1 go build -o wpr-agent ./cmd/wpr-agent && go build -o wpr-probe ./cmd/wpr-probe
```

`libopus-dev` is needed by `internal/opus` (the agent's audio encoder), not by the native layer. PulseAudio is
**not** a build dependency: `libpulse-simple.so.0` is dlopen'ed at run time. Builds and vets cleanly on
`linux/amd64` and `linux/arm64` (Ubuntu 24.04, FFmpeg 6.1 / libavcodec 60).

## Runtime requirements

* An **Xorg session**, and the agent running inside it (`DISPLAY`, `XAUTHORITY`). Extensions used: MIT-SHM,
  DAMAGE, XFIXES, RANDR, XTEST, XKB. All are present in every desktop Xorg, Xvfb, Xvnc/TigerVNC and Xephyr.
* Runtime libraries: `libx11-6 libxext6 libxtst6 libxfixes3 libxdamage1 libxrandr2 libavcodec* libavutil*
  libswscale* libopus0`.
* Optional:
  * `libpulse0` (+ `pipewire-pulse` on PipeWire systems) for audio.
  * `xclip` (recommended; `xsel` = text only) on X11, `wl-clipboard` on Wayland, for the clipboard.
  * Hardware encoding:
    * **NVIDIA**: the proprietary driver (`libnvidia-encode.so.1`, `libcuda.so.1`, loaded by FFmpeg at run time).
      Driver must be new enough for the FFmpeg build's NVENC SDK (FFmpeg 6.1 → driver ≥ 530).
    * **Intel/AMD**: VAAPI driver (`intel-media-va-driver[-non-free]` / `mesa-va-drivers`), user in the
      `render` group (access to `/dev/dri/renderD*`). Intel QSV additionally needs `libvpl2` + the oneVPL runtime.

Run it as a **systemd user service** bound to the graphical session so it restarts with the session (Xlib exits
the process when the X connection dies, e.g. on log-out):

```ini
# ~/.config/systemd/user/wpr-agent.service
[Unit]
Description=Warmpixel Remote agent
PartOf=graphical-session.target
After=graphical-session.target

[Service]
ExecStart=/usr/bin/wpr-agent
Restart=on-failure
RestartSec=2

[Install]
WantedBy=graphical-session.target
```

GNOME/KDE export `DISPLAY`/`XAUTHORITY` to the user manager; on minimal WMs run
`systemctl --user import-environment DISPLAY XAUTHORITY` from the session start-up script (or use an XDG autostart
`.desktop` entry instead).

## How it works (latency notes)

**Capture** (`video_linux.c`). One thread and one X connection per video session. Every tick (cfg fps) it:

1. reads X events: an `XDamageNotify` (level `ReportNonEmpty`) means "something changed";
2. takes the damage region (`XDamageSubtract` → `XFixesFetchRegionAndBounds`), merges it into row bands and
   `XShmGetImage`s only those rows into the persistent full-frame image (a strip `XImage` pointing into the same
   shm segment). A static screen costs nothing: no grab, no convert, no encode;
3. composites the cursor (only for `show_cursor=1`), converts BGRX → YUV420P/NV12 with libswscale
   (BT.709 limited range; scaling happens in the same pass; slice threads scale with frame size);
4. encodes and delivers one Annex-B access unit per frame.

A keyframe request wakes the thread immediately; if nothing changed it re-encodes the last converted frame as an
IDR (measured 1.8-3.2 ms from request to delivery). Ticks are never "caught up" in bursts after a slow frame.

Every ~2 s a full verification grab is compared against the incrementally maintained frame. If differences show
up that no damage event explains (seen with some GL drivers, e.g. the NVIDIA blob), the session switches to
polling (full grab + compare every tick). `RRScreenChangeNotify`/`RRNotify` (mode change, monitor rearranged)
re-reads the CRTC rect and rebuilds the capture images and scaler; the encoder keeps its size, so the stream
continues without a restart (tested 1920×1080 → 1280×720 → 1920×1080 mid-stream).

**Encode.** Encoders are opened without `AV_CODEC_FLAG_GLOBAL_HEADER`, so SPS/PPS(/VPS) are emitted in-band before
every IDR; as a safety net the last parameter sets are cached and prepended to any keyframe that lacks them.
Settings: no B-frames, no lookahead, keyframes only on demand (`gop=0` → infinite GOP; `gop>0` honoured),
forced IDR on request, CBR with a VBV of ~3 frames (`WPR_VBV_MS` overrides) so a frame never occupies the link
for more than a few frame intervals.

| Encoder | Settings |
|---|---|
| `*_nvenc` | `preset=p1 tune=ull rc=cbr zerolatency=1 delay=0 forced-idr=1 no-scenecut=1 rc-lookahead=0`, B-refs off; legacy `preset=llhp` retry for old drivers; NV12 input |
| `*_vaapi` | `rc_mode=CBR async_depth=1` (`low_power=1` with `WPR_VAAPI_LOWPOWER=1`); NV12 uploaded with `av_hwframe_transfer_data`; device = first usable `/dev/dri/renderD128…135` (`WPR_VAAPI_DEVICE`) |
| `*_qsv` | `preset=veryfast async_depth=1 forced_idr=1 look_ahead=0 low_delay_brc=1`; NV12 system memory |
| `libx264` | `preset=superfast` (≥ 8 cores, ≤ 1080p60) else `ultrafast`, `tune=zerolatency`, `scenecut=0`, sliced threads (min(cores, 8)), `forced-idr=1` |
| `libopenh264` | `rc_mode=bitrate allow_skip_frames=0` |

`wpr_codec_supported`: H.264 → always 1 (software fallback). HEVC/AV1 → 1 only if a hardware encoder actually
opens (probed once at 1280×720 and cached); software HEVC/AV1 are too slow for real time and are not used.
AV1 output is the raw OBU temporal-unit stream FFmpeg produces (sequence header on keyframes), which is what
pion's AV1 payloader expects; it is untested here (no AV1-capable GPU).

**Input** (`input_linux.c`). `wpr_*` input calls only append to a queue (sub-µs) and return; one worker thread
replays them with XTest on its own connection and `XFlush`es after each event (like the serial dispatch queue on
macOS). Consecutive motion/wheel events are coalesced if the worker falls behind (a 1000-move burst settled in
< 3 ms). `XTestGrabControl` keeps injection working while another client grabs the server.

* `wpr_mouse_abs` maps into the chosen RandR output's rect; `wpr_mouse_rel` = `XTestFakeRelativeMotionEvent`
  (XI2 raw events too, so games using raw input see it).
* Buttons: left/right/middle → 1/3/2, back/forward → 8/9. Wheel: DOM pixels accumulate into notches
  (`WPR_WHEEL_STEP`, default 100 px) on buttons 4/5 (vertical) and 6/7 (horizontal); remainders are kept and
  dropped on direction change.
* `wpr_key` gets evdev `KEY_*` codes (`keymap_linux.go`), X keycode = code + 8.
* `wpr_text`: each character's keysym is looked up in the current XKB keymap/group; the needed modifiers
  (Shift, AltGr/Level3) are computed from the key type against the live modifier state (Caps Lock aware).
  Characters not on the keymap (CJK, emoji, …) are typed by temporarily binding a spare keycode (one without
  symbols) to the keysym — the xdotool technique. Ten slots are rotated so a slot is never re-bound while a
  client may still be resolving it; they are restored to NoSymbol after 2 s idle. Legacy-keysym layouts
  (e.g. Cyrillic) still work, they just take the remap path.
* Pressed keys/buttons are tracked; `wpr_release_all` releases exactly those.

**Cursor.** The watcher thread selects `XFixesDisplayCursorNotifyMask` and sends a new image only when the
shape actually changes. XFixes delivers premultiplied ARGB in `unsigned long`s; it is converted to straight
RGBA. The image is **upscaled 2× (nearest)** because `internal/host` tags every cursor image with `scale: 2`
(the macOS layer renders @2x); change `WPR_CURSOR_SCALE` in `native_linux.c` to 1 if the agent ever takes the
scale from the native layer. A fully transparent cursor image (apps hiding the pointer) reports `visible=0`
from `wpr_cursor_pos`.

**Audio.** `pa_simple` record stream on `@DEFAULT_MONITOR@` (override with `WPR_AUDIO_SOURCE`), 48 kHz stereo
float32, `fragsize` = 10 ms; delivered in 480-frame chunks. Note: like every Pulse monitor, nothing is delivered
while the sink is suspended/idle (the agent just sends no packets). Stop never blocks more than 0.5 s even if the
sound server hangs.

**Clipboard.** Read/write through `xclip` (X11) / `wl-copy`/`wl-paste` (Wayland) / `xsel` (text only), with
timeouts and size caps. `wpr_clip_seq` counts XFixes `SetSelectionOwner` notifications on `CLIPBOARD` (0.7 µs per
call, no processes); without XFixes it hashes the contents at most every 250 ms. As on macOS, our own
`wpr_clip_set_*` also bumps the sequence.

**Power.** Spawned with `posix_spawn` and reaped by a detached thread; the call returns at once.
0 `loginctl lock-session $XDG_SESSION_ID` → `xdg-screensaver lock` → `dm-tool lock` → …;
1 `loginctl terminate-session $XDG_SESSION_ID` → `gnome-session-quit --logout --no-prompt` → KDE/Xfce;
2 `systemctl reboot`; 3 `systemctl poweroff`; 4 `systemctl suspend` (polkit allows these for the active local
session user; remote/inactive sessions may be denied).

## Environment variables

| Variable | Effect |
|---|---|
| `WPR_DEBUG=1` | log encoder choice, capture mode, per-5 s stage timings, input backend, … to stderr |
| `WPR_ENCODER=<name>` | FFmpeg encoder tried first (`h264_vaapi`, `libx264`, …) |
| `WPR_X264_PRESET` | override the x264 preset (default superfast/ultrafast by core count) |
| `WPR_ENC_THREADS` | software encoder threads (default min(cores, 8)) |
| `WPR_SWS_THREADS` | colour-conversion threads (default ≈ pixels / ¼ 1080p, ≤ cores/2, ≤ 8) |
| `WPR_VBV_MS` | rate-control buffer in ms (default 3 frames) |
| `WPR_VAAPI_DEVICE` | DRM render node (default: first usable `/dev/dri/renderD128…135`) |
| `WPR_VAAPI_LOWPOWER=1` | VAAPI low-power (VDENC) mode |
| `WPR_NO_DAMAGE=1` | always poll + compare instead of XDamage |
| `WPR_NO_SHM=1` | use `XGetImage` instead of MIT-SHM (automatic for remote X servers) |
| `WPR_FORCE_X11=1` | ignore Wayland-session detection (capture XWayland anyway) |
| `WPR_INPUT=xtest\|uinput` | force the input backend |
| `WPR_WHEEL_STEP` | DOM pixels per wheel notch (default 100) |
| `WPR_AUDIO_SOURCE` | Pulse source to record (default `@DEFAULT_MONITOR@`) |

## Testing

```sh
DISPLAY=:0 WPR_DEBUG=1 ./wpr-probe                          # displays, permissions, codecs
DISPLAY=:0 WPR_DEBUG=1 ./wpr-probe -capture 5 -o out.h264    # fps, encode / capture->encoded latency
ffmpeg -i out.h264 -f null - && ffprobe out.h264             # stream decodes
./wpr-probe -cursor 3      # move the mouse over different widgets
./wpr-probe -audio 3       # play something
./wpr-probe -input-test    # hidden Linux self-test: moves the pointer, checks CursorPos, clicks,
                           # scrolls, types "hiA\n" (Key) + "Hello, World! äöü €→世界 😀\n" (Text)
                           # into the window under the screen centre

scripts/linux-test.sh            # all of the above headless on Xvfb (needs xvfb; xterm/mesa-utils/ffmpeg optional)
scripts/linux-test.sh --docker   # same inside a throwaway ubuntu:24.04 container (DOCKER_HOST=ssh://box works)
```

### Measured (2026-12-01)

Ubuntu 24.04 container on a 16-core x86_64 server (cgroup-limited to 8 CPUs), Xvfb, FFmpeg 6.1.1, **software
libx264** (no GPU available), 60 fps target. "capture→enc" is from the moment of the grab to the encoded access
unit being handed to Go.

| Scenario | fps | grab | convert | encode p50 / p90 | capture→enc p50 / p90 |
|---|---|---|---|---|---|
| 1080p, glxgears + updating xterm (partial damage), superfast | 60.1 | 0.5 ms | 0.9 ms | 2.5 / 2.8 ms | 3.9 / 4.3 ms |
| 1080p, full-screen test pattern (every pixel, every frame), ultrafast | 59.9 | — | — | 1.8 / 2.1 ms | 3.8 / 4.1 ms |
| same, superfast (default on this box) | 59.6 | 0.9 ms | 0.8 ms | 2.4 / 3.0 ms | 4.8 / 5.3 ms |
| 1080p → 720p scaled | 59.8 | | | | 3.1 / 3.6 ms |
| 4K native (8 sws threads) | 59.8 | 1.0 ms | 2.3 ms | 4.6 / 5.2 ms | 7.8 / 8.5 ms |
| 4K → 1080p | 60.5 | 1.0 ms | 3.0 ms | 2.4 ms | 6.2 / 6.6 ms |
| 4K, polling mode (full grab + compare each frame) | 59.8 | 3.2 ms | 3.6 ms | 4.7 ms | 11.5 / 12.6 ms |

Other results: keyframe on request (static screen) 1.8-3.2 ms; live x264 bitrate change 4000 → 1000 → 8000
kbps without an IDR (measured 3450 / 933 / 6536 kbit/s on that content); pointer move visible to
`XQueryPointer` < 2.5 ms after `wpr_mouse_abs`; audio steady at exactly 48 000 frames/s in 10 ms chunks (first
chunk ~0.5 s after start on PulseAudio's null sink); clipboard text + PNG round trip OK; static screen = 0 frames.
AddressSanitizer clean over the whole harness plus 20 stress cycles (2 concurrent video sessions + cursor +
audio + input + start/stop each). `linux/arm64` (Ampere Neoverse-N1, 3 shared vCPUs, software x264): builds,
vets, 1080p 32 fps / 720p 45 fps — use a hardware encoder on ARM.

Not covered by automated tests (no hardware): NVENC/VAAPI/QSV, AV1, uinput, multi-monitor RandR layouts, real
GPU Xorg drivers. On real GPUs `XShmGetImage` of the root window is a GPU→CPU readback (glamor/modesetting:
~2-6 ms at 1080p, more at 4K); damage-limited strips keep it small for desktop work.

## Unsupported

* **Privacy screen** — on X11 the root window *is* what the monitors show, so they cannot be blanked while still
  capturing them (no equivalent of ScreenCaptureKit window exclusion). Possible future: DPMS-off + KMS capture.
* **Block local input** — a clean X11 mechanism exists (set the XInput property "Device Enabled" = 0 on the
  physical slave devices; XTEST devices keep working) but it persists if the agent crashes and would lock the
  local user out. It needs a crash-safe watchdog before it can be offered.
* **Secure attention (Ctrl+Alt+Del)** — no SAS concept on Linux.
* **Login screen / no session** — the agent needs a logged-in X session (or point it at the greeter's X server
  with root + its Xauthority; not supported).

## Packaging notes

**.deb** (per distro release — libavcodec's soname differs: 58 on 20.04, 59 on 22.04, 60 on 24.04, 61 on
25.04+): let `dpkg-shlibdeps` compute `Depends:` (libx11-6, libxext6, libxtst6, libxfixes3, libxdamage1,
libxrandr2, libavcodec60, libavutil58, libswscale7, libopus0). `Recommends: xclip, libpulse0 | pipewire-pulse`.
`Suggests: wl-clipboard, intel-media-va-driver-non-free | mesa-va-drivers, libnvidia-encode`. Ship the systemd
user unit above (enable with `systemctl --global enable`). For the uinput backend ship an opt-in udev rule
(`KERNEL=="uinput", GROUP="input", MODE="0660", OPTIONS+="static_node=uinput"`) — note that it lets every process
of users in `input` inject input.

**AppImage / single binary**: don't depend on the host's libavcodec ABI. Build a private FFmpeg (static, into the
binary) with `--enable-nvenc` (ffnvcodec headers; the driver is dlopen'ed at run time), `--enable-vaapi`,
`--enable-libvpl`, and either `--enable-libopenh264` (BSD; keeps the bundle LGPL) or `--enable-libx264
--enable-gpl` (better quality per bit, but the bundle becomes GPL). Use the host's `libva` + VA drivers (never
bundle drivers) and the host's X11 libs; keep libpulse dlopen'ed. Build on the oldest supported glibc (e.g. in a
Debian 11 / Ubuntu 20.04 container) for compatibility. A `.tar.gz` with the static-FFmpeg binary + unit file +
desktop entry is the same thing without the AppImage runtime.

## Wayland

Under Wayland the X connection is XWayland: its root window holds only X clients (the desktop itself is black)
and XTest only reaches X clients. `wpr_perm(0)` therefore returns 0 and `wpr_video_start` fails with
"Wayland session: … needs an Xorg session" (set `WPR_FORCE_X11=1` to capture XWayland anyway). Input can use the
uinput backend if `/dev/uinput` is writable (ASCII text only — the compositor keymap is unknown); clipboard uses
`wl-clipboard` (works with the data-control protocol: KDE, wlroots; GNOME only for focused clients).

**Next step: portal + PipeWire backend** (works on GNOME, KDE and wlroots compositors without root):

1. **Session**: D-Bus to `org.freedesktop.portal.RemoteDesktop` + `ScreenCast` (sd-bus or GDBus, dlopen'ed so
   X11-only hosts don't need it): `CreateSession` → `SelectDevices(keyboard|pointer)` →
   `SelectSources(MONITOR, cursor_mode=METADATA, persist_mode=2)` → `Start`. Store the returned `restore_token`
   so the consent dialog appears only once.
2. **Video**: `OpenPipeWireRemote` → libpipewire `pw_stream` consumer, negotiate BGRx/BGRA with DMA-BUF
   modifiers. DMA-BUF frames go zero-copy into VAAPI (`av_hwframe_map` DRM PRIME → VAAPI surface, VPP
   scale/CSC on the GPU) or CUDA/NVENC (EGL import); shm buffers fall back to the existing swscale path.
   Compositors only send frames on change and attach `SPA_META_VideoDamage`, so the damage/keyframe logic above
   carries over unchanged.
3. **Cursor**: `SPA_META_Cursor` gives position + bitmap → `wprOnCursor` / `wpr_cursor_pos`.
4. **Input**: `NotifyPointerMotionAbsolute(stream, x, y)`, `NotifyPointerButton` (evdev BTN codes),
   `NotifyPointerAxis` (smooth scroll — better than wheel notches), `NotifyKeyboardKeycode` (our evdev codes
   pass straight through), `NotifyKeyboardKeysym` for text; or `ConnectToEIS` + libei on newer portals
   (GNOME 46+, KDE 6.1+) for lower overhead.
5. **Clipboard**: the portal `Clipboard` interface (xdg-desktop-portal ≥ 1.17, tied to the RemoteDesktop session).

Limits of the portal route: a user must be logged in and accept the dialog once; unattended access at the login
screen needs the compositor's own remote-desktop service (gnome-remote-desktop headless / KRdp). A privileged
alternative that works on both X11 and Wayland is KMS capture (DRM `GETFB2` + PRIME export, needs
`CAP_SYS_ADMIN`; NVIDIA needs `nvidia-drm.modeset=1`) — zero-copy and compositor-independent, suited to an
optional root helper.
