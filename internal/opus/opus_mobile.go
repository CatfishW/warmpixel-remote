//go:build android || ios

package opus

import "errors"

const (
	FrameSamples = 480
	SampleRate   = 48000
)

type Encoder struct{}

func New(bitrate int) (*Encoder, error) {
	return nil, errors.New("opus unavailable on mobile host")
}

func (enc *Encoder) Encode(pcm []float32) ([]byte, error) {
	return nil, errors.New("opus unavailable on mobile host")
}

func (enc *Encoder) Close() {}
