// Package pake implements the Warmpixel Remote password handshake: a CPace-style
// balanced PAKE over ristretto255. The signaling server only relays the public
// shares, so it never learns the password and cannot test guesses offline. The
// resulting session key is used to MAC both DTLS fingerprints, which binds the
// WebRTC transport to the password and stops a relay from sitting in the middle.
//
// Wire format (must match web/src/net/pake.ts):
//
//	lp(x)  = u16be(len(x)) || x
//	G      = ristretto255.FromUniformBytes(SHA512("WPR-CPACE-v1" || lp(prs) || lp(ci) || lp(sid)))
//	Y      = y·G, y = FromUniformBytes(rand64)
//	K      = y·Y_peer (identity rejected)
//	ISK    = SHA512("WPR-ISK-v1" || lp(sid) || lp(K) || lp(Yctl) || lp(Yhost))[:32]
//	tagH   = HMAC-SHA256(ISK, "host" || Yctl || Yhost)
//	tagC   = HMAC-SHA256(ISK, "ctl"  || Yctl || Yhost)
//	bind   = HMAC-SHA256(ISK, "fp|" || role || "|" || fingerprint)
package pake

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/sha512"
	"encoding/binary"
	"errors"

	"github.com/gtank/ristretto255"
)

var ErrBadShare = errors.New("pake: invalid peer share")

func lp(b []byte) []byte {
	out := make([]byte, 2+len(b))
	binary.BigEndian.PutUint16(out, uint16(len(b)))
	copy(out[2:], b)
	return out
}

// Generator derives the password-dependent base point.
func Generator(prs, ci, sid []byte) *ristretto255.Element {
	h := sha512.New()
	h.Write([]byte("WPR-CPACE-v1"))
	h.Write(lp(prs))
	h.Write(lp(ci))
	h.Write(lp(sid))
	return ristretto255.NewElement().FromUniformBytes(h.Sum(nil))
}

// Party is one side of a single handshake instance.
type Party struct {
	sid    []byte
	scalar *ristretto255.Scalar
	Share  []byte // our public share (32 bytes)
}

// New creates a party for the given password, channel identifier and session id.
func New(prs, ci, sid []byte) (*Party, error) {
	var seed [64]byte
	if _, err := rand.Read(seed[:]); err != nil {
		return nil, err
	}
	s := ristretto255.NewScalar().FromUniformBytes(seed[:])
	g := Generator(prs, ci, sid)
	y := ristretto255.NewElement().ScalarMult(s, g)
	return &Party{sid: append([]byte(nil), sid...), scalar: s, Share: y.Encode(nil)}, nil
}

// Key derives the intermediate session key from the controller and host shares.
// isHost tells which of the two shares is ours.
func (p *Party) Key(peer []byte, isHost bool) ([]byte, error) {
	e := ristretto255.NewElement()
	if err := e.Decode(peer); err != nil {
		return nil, ErrBadShare
	}
	k := ristretto255.NewElement().ScalarMult(p.scalar, e)
	if k.Equal(ristretto255.NewElement().Zero()) == 1 {
		return nil, ErrBadShare
	}
	yc, yh := peer, p.Share
	if !isHost {
		yc, yh = p.Share, peer
	}
	h := sha512.New()
	h.Write([]byte("WPR-ISK-v1"))
	h.Write(lp(p.sid))
	h.Write(lp(k.Encode(nil)))
	h.Write(lp(yc))
	h.Write(lp(yh))
	return h.Sum(nil)[:32], nil
}

func mac(key []byte, parts ...[]byte) []byte {
	m := hmac.New(sha256.New, key)
	for _, p := range parts {
		m.Write(p)
	}
	return m.Sum(nil)
}

// Tag returns the key-confirmation tag for role "host" or "ctl".
func Tag(isk []byte, role string, yctl, yhost []byte) []byte {
	return mac(isk, []byte(role), yctl, yhost)
}

// Bind MACs a DTLS fingerprint so the peer can check the transport is ours.
func Bind(isk []byte, role, fingerprint string) []byte {
	return mac(isk, []byte("fp|"+role+"|"+fingerprint))
}

// Equal is a constant-time compare.
func Equal(a, b []byte) bool { return hmac.Equal(a, b) }
