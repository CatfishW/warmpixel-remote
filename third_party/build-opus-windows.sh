#!/bin/bash
# Cross-compiles libopus 1.5.2 (float, no SIMD RTCD) for Windows with zig.
set -euo pipefail
cd "$(dirname "$0")"
SRC=src/opus-1.5.2
if [[ ! -f "$SRC/opus_sources.mk" ]]; then
  mkdir -p src
  curl -fLsS https://downloads.xiph.org/releases/opus/opus-1.5.2.tar.gz -o src/opus-1.5.2.tar.gz
  echo "65c1d2f78b9f2fb20082c38cbe47c951ad5839345876e46941612ee87f9a7ce1  src/opus-1.5.2.tar.gz" | shasum -a 256 -c -
  tar -C src -xzf src/opus-1.5.2.tar.gz
fi
for ARCH in x86_64 aarch64; do
  OUT=opus/windows-$ARCH; OBJ=$(mktemp -d)
  mkdir -p $OUT/lib $OUT/include/opus
  list() { sed -n "/^$1 *=/,/^$/p" $SRC/$2 | tr -d '\\' | tr ' ' '\n' | grep '\.c$' || true; }
  FILES="$(list CELT_SOURCES celt_sources.mk) $(list SILK_SOURCES silk_sources.mk) $(list SILK_SOURCES_FLOAT silk_sources.mk) $(list OPUS_SOURCES opus_sources.mk) $(list OPUS_SOURCES_FLOAT opus_sources.mk)"
  pids=()
  for f in $FILES; do
    o=$OBJ/$(echo $f | tr / _).o
    zig cc -target $ARCH-windows-gnu -O2 -DOPUS_BUILD -DUSE_ALLOCA -DHAVE_LRINTF -DHAVE_LRINT -DNDEBUG \
      -I$SRC/include -I$SRC/celt -I$SRC/silk -I$SRC/silk/float -I$SRC -c $SRC/$f -o $o &
    pids+=("$!"); if [[ ${#pids[@]} -eq 8 ]]; then for p in "${pids[@]}"; do wait "$p"; done; pids=(); fi
  done
  for p in "${pids[@]}"; do wait "$p"; done
  zig ar rcs $OUT/lib/libopus.a $OBJ/*.o
  cp $SRC/include/*.h $OUT/include/opus/
  echo "$ARCH: $(ls $OBJ/*.o | wc -l) objects -> $(du -h $OUT/lib/libopus.a | cut -f1)"
  rm -rf $OBJ
done
