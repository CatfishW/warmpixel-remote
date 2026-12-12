#!/usr/bin/env bash
# Compare spatial detail at identical instants (30 fps in both outputs).
# This measures compression, not network latency or motion smoothness.
set -euo pipefail
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
trajectory() {
  printf "testsrc2=size=2200x1460:rate=%s,trim=end_frame=1,loop=loop=-1:size=1:start=0,setpts=N,rotate='0.35*sin(3*n/%s)':bilinear=1,crop=1990:1242,format=yuv420p" "$1" "$1"
}
for fps in 240 90; do
  # Move a high-detail chart at the same angular speed in both streams.
  source=$(trajectory "$fps")
  ffmpeg -nostdin -loglevel error -f lavfi -i "$source" -frames:v "$((2*fps))" -fps_mode passthrough \
    -c:v libx264 -preset veryfast -threads 4 -tune zerolatency -g "$((2*fps))" \
    -b:v 18500k -maxrate 18500k -bufsize 1850k -x264-params 'scenecut=0:nal-hrd=cbr' "$dir/$fps.mp4"
  printf '%s fps: ' "$fps"
  ffprobe -v error -select_streams v:0 -show_entries stream=width,height,nb_frames,bit_rate,duration -of csv=p=0 "$dir/$fps.mp4"
  # Regenerate 60 uncompressed 30 Hz samples of the same trajectory.
  reference=$(trajectory 30)
  ffmpeg -nostdin -i "$dir/$fps.mp4" -f lavfi -i "$reference" -filter_complex \
    "[0:v]select='not(mod(n,$((fps/30))))',settb=1/30,setpts=N[test];[1:v]settb=1/30,setpts=N[ref];[test][ref]ssim=shortest=1" \
    -frames:v 60 -f null - 2>&1 | grep 'SSIM Y:'
done
