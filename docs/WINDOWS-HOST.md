# Windows host (native layer)

The Windows implementation of `internal/native/native.h`. Same contract and
behaviour as the macOS layer: on-demand keyframes (including re-encoding the
last frame when the screen is static), low-latency encoder settings, Annex-B
output with parameter sets on every keyframe, tagged injected input so "block
input" lets our own events through, and privacy shields hidden from capture.

| File | Contents |
|---|---|
| `internal/native/cgo_windows.go` | `#cgo windows` flags and libraries |
| `internal/native/wpr_windows.h` | Internal helpers shared by the two C files |
| `internal/native/native_windows.c` | Init, displays, audio, cursor, input, privacy, block input, power, clipboard |
| `internal/native/video_windows.c` | Desktop Duplication, D3D11 video processor and the Media Foundation encoder |

Plain C (`COBJMACROS`/`CINTERFACE`). APIs that depend on the Windows version
are looked up at runtime: DPI awareness, `MFTEnum2`, `d3dcompiler_47`, `avrt`,
`winmm`, `powrprof`, `sas.dll` and the D3DKMT GPU priority. The binary therefore
still loads on older builds. The intended target is Windows 10 2004 or later
(19041+) and Windows 11.

## Build (cross-compiling from macOS)

```sh
brew install zig     # if ~/.local/bin/brew is a symlink, call /opt/homebrew/bin/brew directly
cd warmpixel-remote
CGO_ENABLED=1 GOOS=windows GOARCH=amd64 CC="zig cc -target x86_64-windows-gnu" \
  go build -o bin/wpr-probe.exe ./cmd/wpr-probe
CGO_ENABLED=1 GOOS=windows GOARCH=arm64 CC="zig cc -target aarch64-windows-gnu" \
  go build -o bin/wpr-probe-arm64.exe ./cmd/wpr-probe
```

Zig links its compiler runtime statically and uses the UCRT, so the `.exe` has
no MinGW DLL dependencies. Imports (`llvm-objdump -p`): `KERNEL32`, `USER32`,
`GDI32`, `ADVAPI32`, `ole32`, `OLEAUT32`, `d3d11`, `dxgi`, `MFPlat` and the
`api-ms-win-crt-*` UCRT forwarders, which ship with Windows 10. A MinGW gcc
build (`CC=x86_64-w64-mingw32-gcc`) should also work. With that toolchain, add
`-static` to the external linker flags so `libgcc`/`libwinpthread` are not
needed at runtime.

`go build ./...` for Windows also compiles `internal/opus`. That package expects
prebuilt static Opus libraries under `third_party/opus/windows-*`, which are not
part of the native layer.

## Pipeline and latency choices

```
AcquireNextFrame ─CopyResource─▶ desk (BGRA) ─[cursor quad]─▶ comp
      ─VideoProcessorBlt (BGRA→NV12, scale, letterbox, rotate)─▶ NV12 ring (6)
      ─ProcessInput─▶ hardware MFT (async, D3D11) ─HaveOutput event─▶ Annex-B ─▶ wprOnVideo
```

- **Everything stays on the GPU that owns the output.** The D3D11 device is
  created on the adapter that owns the duplicated output. On hybrid laptops,
  if duplication returns `DXGI_ERROR_UNSUPPORTED`, the other adapters that list
  the same `\\.\DISPLAYn` are tried. The encoder is chosen by `MFTEnum2` with
  that adapter's LUID; on older systems, `MFTEnumEx` is filtered by
  `MFT_ENUM_ADAPTER_LUID`. Encoder input is the NV12 texture itself through an
  `IMFDXGIDeviceManager`, so there is no CPU copy.
- **Dedicated capture thread** (MMCSS "Capture", or `THREAD_PRIORITY_HIGHEST`)
  with `timeBeginPeriod(1)`. This thread owns duplication, the video processor
  and `ProcessInput`. Async MFT events are handled on a **second thread**, so a
  finished frame reaches `wprOnVideo` straight away instead of on the next
  capture tick.
- **Pacing**: frames are encoded as soon as they arrive if at least 97% of
  `1/fps` has passed since the previous encode. Earlier frames are held and the
  newest one is encoded at the next slot, so content is never stale and the
  stream never goes above `fps`. Frames are never queued behind the encoder:
  when it has no input credit, only the latest desktop image is kept.
- **Encoder settings** (through `ICodecAPI`, set before and after the media
  types):
  - `AVLowLatencyMode=TRUE`, plus `MF_LOW_LATENCY` on the MFT.
  - CBR; falls back to LowDelayVBR, then PeakConstrainedVBR at 1.5× peak.
  - `AVEncMPVDefaultBPictureCount=0`.
  - GOP = `cfg->gop`, or effectively infinite (2³¹−1, then 65535, then one
    hour of frames).
  - CABAC on for H.264; profile High → Main → Base. HEVC uses Main.
  - `AVEncCommonQualityVsSpeed=33` (override with `WPR_QVS`).
  - Live bitrate via `AVEncCommonMeanBitRate`.
  - Keyframes via `AVEncVideoForceKeyFrame`. If the encoder rejects that, the
    encoder alone is restarted, and its first output is an IDR.
- **Static-screen keyframes**: `wpr_video_keyframe` records the request time.
  If no new desktop frame arrives within 40 ms, the last texture is encoded
  again (with the cursor composited, if enabled). This also works while
  duplication is unavailable, for example on the secure desktop.
- **Annex-B**: every NAL gets a 4-byte start code. Keyframes come from the NAL
  types (H.264 IDR=5, HEVC IRAP 16–21). The SPS/PPS(/VPS) of the most recent
  frame that carried them are cached. On a keyframe without them, the cache
  (or `MF_MT_MPEG_SEQUENCE_HEADER`, in Annex-B or avcC/hvcC form) is inserted
  after the AUD. Length-prefixed encoder output is converted.
- **Timestamps**: `capture_us` = `wpr_now_us()` (QPC) at the moment
  `AcquireNextFrame` returned the frame. `enc_us` = time from `ProcessInput` to
  output. The MF sample time is `capture_us*10`, and that is how outputs are
  matched back to their capture metadata.
- **GPU priority**: `IDXGIDevice::SetGPUThreadPriority(7)` and
  `D3DKMTSetProcessSchedulingPriorityClass(HIGH)`. Both are ignored if not
  permitted, and `WPR_NO_GPU_PRIORITY=1` disables them. They keep capture and
  encode ahead of a game that saturates the GPU.
- **Cursor compositing** (`show_cursor=1`): the pointer shape and position come
  from Desktop Duplication and are drawn with a single quad on the GPU:
  - colour cursors: premultiplied alpha;
  - monochrome and masked-colour cursors: an AND pass and then an exact XOR
    pass (`INV_DEST_COLOR` / `INV_SRC_COLOR`).
  The shaders are compiled once at runtime with `d3dcompiler_47.dll`, which
  ships with Windows 8.1 and later. With `show_cursor=0` the pointer is not in
  the frame, because Desktop Duplication never includes the hardware cursor.
- **Rotated displays**: the video processor rotates the stream if the driver
  reports `FEATURE_CAPS_ROTATION`. The cursor quad is placed and its texture
  mapped in surface space, so it appears upright.
- **Fallbacks**:
  - No usable hardware MFT: Microsoft's software H.264 MFT (synchronous). The
    video processor converts to NV12 and the result is read back through a
    staging texture.
  - No video processor at all (e.g. VMs on the Basic Render Driver): copy to a
    BGRA staging texture and convert to BT.709 limited-range NV12 on the CPU,
    with scaling, letterboxing and rotation.
  - HEVC requires a hardware encoder; otherwise `wpr_video_start` fails with a
    clear error.
- **Recovery**:
  - `DXGI_ERROR_ACCESS_LOST` (mode change, UAC, desktop switch, full-screen
    exclusive): re-attach to the input desktop and recreate the duplication.
    A changed surface size or rotation rebuilds the video processor; the
    encoded size stays fixed.
  - Device removed/reset/hung, or more than 30 consecutive encode failures:
    the whole pipeline is torn down and rebuilt. If the monitor disappeared,
    the primary display is used instead.

## Other subsystems

- **Displays**: `id = (adapterIndex << 8) | outputIndex` from
  `IDXGIFactory1::EnumAdapters1/EnumOutputs`, attached outputs only.
  Duplicates are dropped: the same GDI device seen through two adapters, or
  clone mode. `x/y/w/h` and `pw/ph` are desktop pixels; the process is
  per-monitor-v2 DPI aware (`wpr_init`). The name is the monitor's friendly
  name (`QueryDisplayConfig`), "Built-in Display" for internal panels, or the
  `EnumDisplayDevices` string. The refresh rate comes from the active path's
  rational rate, rounded (59.94 → 60, 143.9 → 144).
- **Audio**: WASAPI loopback on the default render endpoint, requested
  directly as 48 kHz stereo float32 with
  `LOOPBACK|AUTOCONVERTPCM|SRC_DEFAULT_QUALITY`. It is event-driven when the
  OS signals loopback events; otherwise it polls every 10 ms with the same
  code. If the engine refuses conversion, the mix format is taken instead
  (float/PCM16/24/32, any channel count) and downmixed to stereo and linearly
  resampled to 48 kHz in-process. Packets flagged silent are delivered as
  zeros. When nothing plays, Windows sends no packets and nothing is
  delivered. The thread reopens on device invalidation or a change of default
  device (checked each second).
- **Cursor**: `GetCursorInfo` at 30 Hz. When the `HCURSOR` changes, the cursor
  is converted with `GetIconInfo` and `GetDIBits` to straight RGBA and
  deduplicated by hash:
  - colour cursors: alpha channel, or the AND mask when there is no alpha;
  - monochrome cursors: AND/XOR. "Invert" pixels (for example the I-beam)
    become black with a white outline so they stay visible on any background.
  Animated cursors report their first frame.
- **Input**: callers only enqueue (a ring of 4096 events), so calls return in
  microseconds. One thread calls `SendInput`, coalescing backlogs of
  consecutive moves. Every event carries `dwExtraInfo = 0x57505221`.
  - Absolute moves: `MOUSEEVENTF_ABSOLUTE|VIRTUALDESK`, aimed at pixel centres
    across the virtual screen.
  - Relative moves: `MOUSEEVENTF_MOVE`; the user's pointer acceleration
    applies, while raw-input games see raw deltas.
  - Buttons: left, right, middle and X1/X2.
  - Wheel: 120 units per 100 px, fractional remainders accumulated, `HWHEEL`
    for horizontal; DOM `dy>0` gives a negative wheel value.
  - Keys: `KEYEVENTF_SCANCODE`, plus `EXTENDEDKEY` for `0xE0xx`. `0xE11D` is
    sent as `VK_PAUSE`, and `0xF1`/`0xF2` as `VK_HANJA`/`VK_HANGUL`.
  - Text: `KEYEVENTF_UNICODE`, with surrogate pairs kept in one batch;
    `\n`, `\r\n` and `\t` are sent as Enter/Tab.
  - Pressed keys and buttons are tracked for `wpr_release_all`.
  - When `SendInput` is rejected, the thread switches to the current input
    desktop and retries.
- **Privacy** (`wpr_privacy`): one black, borderless, topmost, click-through
  window per monitor (`WS_EX_LAYERED|TRANSPARENT|NOACTIVATE|TOOLWINDOW`). The
  windows show a grey "Warmpixel Remote · 隐私屏已开启" label, live on a UI
  thread with a message loop, and are re-asserted topmost every 500 ms and
  rebuilt on `WM_DISPLAYCHANGE`. `SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE)`
  hides them from Desktop Duplication. The function returns 0 on builds before
  19041, or if the affinity cannot be set and verified.
- **Block input** (`wpr_block_input`): `WH_KEYBOARD_LL` and `WH_MOUSE_LL` run on
  their own time-critical message-loop thread, installed only while blocking.
  They drop events that are neither `LLKHF_INJECTED`/`LLMHF_INJECTED` nor
  tagged `0x57505221`. Ctrl+Alt+Del (SAS) cannot be blocked by any user-mode
  hook.
- **Power**:
  | Action | Call |
  |---|---|
  | 0 | `LockWorkStation` |
  | 1 | `ExitWindowsEx(EWX_LOGOFF)` |
  | 2 / 3 | `ExitWindowsEx(REBOOT / POWEROFF \| FORCEIFHUNG)` with `SE_SHUTDOWN_NAME` enabled; `InitiateSystemShutdownEx` as fallback |
  | 4 | `SetSuspendState` on a helper thread (it only returns after resume) |
  | 5 | `SendSAS` from `sas.dll`; returns 0 if the DLL is missing |

  `SendSAS` needs SYSTEM, or the "Disable or enable software Secure Attention
  Sequence" policy (`SoftwareSASGeneration`) for user processes.
- **Clipboard**:
  - The owner is a message-only window on the UI thread, so other apps never
    block on us.
  - `GetClipboardSequenceNumber` is used for change tracking.
  - Text: `CF_UNICODETEXT` ↔ UTF-8; CRLF becomes LF on read, LF becomes CRLF
    on write.
  - Reading images: the registered `"PNG"` (or `"image/png"`) format, trimmed
    to `IEND`. Otherwise `CF_DIBV5`/`CF_DIB` are wrapped as a BMP, decoded with
    WIC and encoded to PNG. An all-zero alpha channel is made opaque.
  - Writing images: `"PNG"` (raw bytes) plus `CF_DIB` (32 bpp, composited over
    white for apps that ignore alpha).

## When the picture works but input does not

Check the session badge and test a normal window such as Notepad first.
A controller waiting for permissions requests another hello on its next
ping. A persistently unavailable control channel triggers the existing
connection recovery path. A view-only session stays view-only.

If only elevated windows fail, use **以管理员身份重启** in the Windows
host settings. Approve the Windows prompt locally with the same account,
then reconnect. This elevates the whole host, including enabled file and
terminal features. Use it only with trusted controllers. Quit from settings
and launch normally to return to standard privileges. No elevated startup
task is installed. Cancelling the prompt leaves the existing host running.

Windows can reject input without reporting why. The host counts delivery
failures across its shared input worker and warns recently active controllers
without recording input contents. A warning does not prove a permission
mismatch. Some applications ignore synthetic input even when Windows accepts
it. Secure desktop prompts still require local interaction.

## Environment variables

| Variable | Effect |
|---|---|
| `WPR_DEBUG=1` | Diagnostic log on stderr: adapter, encoder name, media types, codecapi results, 5-second fps/encode-time stats |
| `WPR_FORCE_SW=1` | Skip hardware encoders (tests the software/CPU path) |
| `WPR_QVS=0..100` | `AVEncCommonQualityVsSpeed` (default 33; lower is faster) |
| `WPR_NO_GPU_PRIORITY=1` | Do not raise GPU scheduling priority |

## Limitations and things to verify on real hardware

The x64 noninteractive tests cover rejected input, the same-account restart
handoff and permission replay. Interactive applications, the UAC prompt and
ARM64 still need manual verification. Highest-risk items first:

1. **Hardware MFT quirks.** Each vendor MFT (NVIDIA, AMD, Intel) needs checking
   for:
   - in-band SPS/PPS: they are inserted from the cache or the sequence header
     either way;
   - acceptance of `D3D11_BIND_VIDEO_ENCODER` NV12 textures: falls back to
     render-target only;
   - honouring `ForceKeyFrame` and live `MeanBitRate`;
   - whether any expect 16-aligned frame sizes (only even sizes are enforced).
2. **First frame on a fully static desktop.** Duplication normally delivers the
   current image right after `DuplicateOutput`. If a driver does not, the
   first keyframe waits for the first screen change.
3. **`WDA_EXCLUDEFROMCAPTURE` versus Desktop Duplication.** Documented to
   exclude the window from all capture APIs on 2004+. Confirm the stream shows
   the real desktop while the physical screen is black.
4. **Secure desktop and elevation.**
   - Run as a normal user, the agent cannot capture or inject on the UAC
     prompt, lock screen or Ctrl+Alt+Del screen. Video freezes on the last
     frame and resumes when the user desktop returns.
   - Covering those screens needs the agent to run as SYSTEM in the user's
     session; `OpenInputDesktop`/`SetThreadDesktop` is already in place for
     that.
   - UIPI also blocks injection into elevated windows unless the agent is
     elevated or `uiAccess`.
5. **AV1** is reported unsupported, and `wpr_video_start` rejects it. **HEVC**
   requires a hardware encoder.
6. **Cursor compositing** needs `d3dcompiler_47.dll` and feature level 10+;
   without them the frame is sent without the pointer. Rotated outputs need the
   video processor's rotation capability.
7. **HDR desktops** are captured through `DuplicateOutput1` with a BGRA format
   list, so the OS tone-maps them to SDR.

## Manual test plan (on a Windows 10 2004+ / 11 PC)

Copy `bin/wpr-probe.exe` (or `wpr-probe-arm64.exe` on Windows on ARM) and run
it from `cmd` or PowerShell. Add `set WPR_DEBUG=1` (cmd) or `$env:WPR_DEBUG=1`
(PowerShell) for diagnostics.

1. **Displays, codecs and cursor position**: `wpr-probe.exe`

   ```
   os=windows/amd64 screen-perm=true input-perm=true h264=true hevc=true av1=false
   display id=0 "DELL U2720Q" pos=0,0 size=3840x2160 pixels=3840x2160 hz=60 primary=true
   display id=1 "Built-in Display" pos=3840,0 size=2560x1600 pixels=2560x1600 hz=120 primary=false
   cursor at 1234,567 visible=true
   ```

   - Sizes are physical pixels even at 150% scaling.
   - IDs are `adapter<<8 | output`, for example 256 for adapter 1, output 0.
   - `hevc=false` is expected on GPUs without an HEVC encoder.

2. **H.264 capture**: `wpr-probe.exe -capture 5 -o out.h264`

   While it runs, move windows around and, for a second test, leave the
   screen idle.
   - Expect: `video: N frames (K key) …`. K should be at least 2: the first
     frame plus the mid-run forced keyframe, which still arrives on a static
     screen.
   - Encode times should be around 1–5 ms p50 on NVIDIA/AMD/Intel hardware.
   - `capture->encoded` should be a few ms.
   - Play it with `ffplay out.h264` or `ffprobe -show_frames out.h264`. The
     stream should start with SPS/PPS and an IDR, have no B-frames, and use
     BT.709 limited range.
3. **Scaling and fps**: `wpr-probe.exe -capture 5 -o s.h264 -w 1280 -h 720 -fps 30`
   gives about 30 fps (or less when idle) at 1280×720. A 16:10 panel should
   show letterbox bars.
4. **HEVC**: `wpr-probe.exe -capture 5 -codec hevc -o out.h265`. Expect it to
   play, with VPS/SPS/PPS before each IRAP. On GPUs without HEVC, expect a
   clear error.
5. **Software path**: `set WPR_FORCE_SW=1` and repeat test 2. Expect higher
   encode times, but a valid stream.
6. **Second monitor**: repeat test 2 with `-display <id>` using the other
   display's id.
7. **Audio**: play music, then run `wpr-probe.exe -audio 3`. Expect
   `audio: ~144000 frames (48000/s), peak 0.xxx`. With nothing playing, expect
   0 frames or zeros, which is fine.
8. **Cursor shapes**: `wpr-probe.exe -cursor 5` while hovering a text field
   (I-beam), a link (hand) and a window edge (resize). Each change prints
   `cursor shape WxH hot=x,y bytes=W*H*4`, typically 32×32 at 100% scaling and
   48×48 at 150%.
9. **Mode change and UAC**: during test 2, change the resolution or trigger a
   UAC prompt. Capture should resume afterwards; with `WPR_DEBUG`, look for an
   `AcquireNextFrame 0x887a0026` line followed by `duplicating …`.
10. **Through the agent**: check remote mouse and keyboard, including
    Pause/PrintScreen/Win, numpad and media keys, IME text, clipboard text and
    images both ways, the privacy screen (local monitors black, stream normal,
    clicks pass through), block input (local mouse and keyboard dead, remote
    still works), and lock/sleep from the client.
