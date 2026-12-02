# Real-session benchmark

The fixture launches a disposable X display, draws moving X11 windows continuously, opens a fresh local device registry and drives the real connection form in Chromium. Device codes and credentials are generated for each run. The host and controller negotiate H.264 over WebRTC. Chromium's inbound counters supply FPS and decode time. Host RSS and Chromium process-tree PSS come from procfs.

Run inside an isolated Linux container with a private bridge interface, Xvfb, Chrome, Python 3, python3-websocket, a C compiler and libX11 development headers. Pion needs a non-loopback ICE interface. The high-refresh variant also needs Xorg and the dummy video driver. The checkout's `cmd/wpr-server` can be built without cgo.

Mount the fixture at `/qa` with the following contents. Put the two release binaries and corresponding bundled web assets in `old` and `new`.

```text
/qa/
  bench.py  motion.c  dummy.conf
  server
  old/warmpixel-remote    old/web/
  new/warmpixel-remote    new/web/
```

```sh
cd /qa
cc -O2 motion.c -lX11 -o motion
python3 bench.py old old
python3 bench.py new new
HIGH_HZ=1 python3 bench.py old old
HIGH_HZ=1 python3 bench.py new new
```

The first argument selects the host, the second the controller. Allow each run to finish before starting another in the same namespace. The test uses a fresh temporary profile. The published high-refresh runs used a 3440×1440 virtual mode at 120 Hz. They exclude physical display scanout and input-device latency.
