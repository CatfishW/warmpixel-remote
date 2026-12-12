//go:build darwin || windows || (linux && !android)

// Package opus is a minimal libopus encoder binding (48 kHz stereo, float input).
package opus

/*
#cgo darwin,arm64 CFLAGS: -I${SRCDIR}/../../target/opus-macos-arm64/include
#cgo darwin,arm64 LDFLAGS: -L${SRCDIR}/../../target/opus-macos-arm64/lib -lopus
#cgo darwin,amd64 CFLAGS: -I${SRCDIR}/../../target/opus-macos-x86_64/include
#cgo darwin,amd64 LDFLAGS: -L${SRCDIR}/../../target/opus-macos-x86_64/lib -lopus
#cgo linux pkg-config: opus
#cgo windows,amd64 CFLAGS: -I${SRCDIR}/../../third_party/opus/windows-x86_64/include
#cgo windows,amd64 LDFLAGS: -L${SRCDIR}/../../third_party/opus/windows-x86_64/lib -lopus
#cgo windows,arm64 CFLAGS: -I${SRCDIR}/../../third_party/opus/windows-aarch64/include
#cgo windows,arm64 LDFLAGS: -L${SRCDIR}/../../third_party/opus/windows-aarch64/lib -lopus
#include <opus/opus.h>
#include <stdlib.h>

static OpusEncoder *wpr_opus_new(int app, int *err) {
	return opus_encoder_create(48000, 2, app, err);
}
static int wpr_opus_ctl_int(OpusEncoder *e, int req, int v) {
	switch (req) {
	case 0: return opus_encoder_ctl(e, OPUS_SET_BITRATE(v));
	case 1: return opus_encoder_ctl(e, OPUS_SET_COMPLEXITY(v));
	case 2: return opus_encoder_ctl(e, OPUS_SET_INBAND_FEC(v));
	case 3: return opus_encoder_ctl(e, OPUS_SET_PACKET_LOSS_PERC(v));
	case 4: return opus_encoder_ctl(e, OPUS_SET_SIGNAL(v));
	}
	return -1;
}
*/
import "C"

import (
	"errors"
	"unsafe"
)

const (
	FrameSamples = 480 // 10 ms at 48 kHz
	SampleRate   = 48000
)

type Encoder struct {
	e   *C.OpusEncoder
	buf [4000]byte
}

// New creates a low-delay music encoder.
func New(bitrate int) (*Encoder, error) {
	var err C.int
	e := C.wpr_opus_new(C.OPUS_APPLICATION_RESTRICTED_LOWDELAY, &err)
	if err != C.OPUS_OK || e == nil {
		return nil, errors.New("opus_encoder_create failed")
	}
	C.wpr_opus_ctl_int(e, 0, C.int(bitrate))
	C.wpr_opus_ctl_int(e, 1, 6)
	C.wpr_opus_ctl_int(e, 4, C.OPUS_SIGNAL_MUSIC)
	return &Encoder{e: e}, nil
}

// Encode encodes exactly FrameSamples stereo frames (len(pcm) == 960).
func (enc *Encoder) Encode(pcm []float32) ([]byte, error) {
	if len(pcm) != FrameSamples*2 {
		return nil, errors.New("opus: bad frame size")
	}
	n := C.opus_encode_float(enc.e, (*C.float)(unsafe.Pointer(&pcm[0])), FrameSamples,
		(*C.uchar)(unsafe.Pointer(&enc.buf[0])), C.opus_int32(len(enc.buf)))
	if n < 0 {
		return nil, errors.New("opus_encode_float failed")
	}
	return enc.buf[:n], nil
}

func (enc *Encoder) Close() {
	if enc.e != nil {
		C.opus_encoder_destroy(enc.e)
		enc.e = nil
	}
}
