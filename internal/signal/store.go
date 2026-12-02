package signal

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"math/big"
	"time"

	bolt "go.etcd.io/bbolt"
)

var bDevices = []byte("devices")

// NIC is a wake-capable interface reported by a host (for Wake-on-LAN).
type NIC struct {
	MAC   string `json:"mac"`
	Bcast string `json:"bcast"`
}

type deviceRec struct {
	NICs       []NIC  `json:"m,omitempty"`
	IP         string `json:"ip,omitempty"`
	SecretHash string `json:"h"`
	Name       string `json:"n"`
	OS         string `json:"o"`
	Created    int64  `json:"c"`
	LastSeen   int64  `json:"s"`
}

// Store keeps the device-id registry. Only a hash of each device secret is kept.
type Store struct{ db *bolt.DB }

func OpenStore(path string) (*Store, error) {
	db, err := bolt.Open(path, 0o600, &bolt.Options{Timeout: 2 * time.Second})
	if err != nil {
		return nil, err
	}
	err = db.Update(func(tx *bolt.Tx) error {
		_, err := tx.CreateBucketIfNotExists(bDevices)
		return err
	})
	return &Store{db: db}, err
}

func hashSecret(s string) string {
	h := sha256.Sum256([]byte("wpr-device|" + s))
	return hex.EncodeToString(h[:])
}

func newDeviceID() string {
	// 9 digits, first digit 1-9, avoids "000" style ids.
	n, _ := rand.Int(rand.Reader, big.NewInt(900_000_000))
	return big.NewInt(n.Int64() + 100_000_000).String()
}

// Authenticate returns the device id and, for a freshly allocated device, its new secret.
func (s *Store) Authenticate(id, secret, name, osName, ip string, nics []NIC) (string, string, error) {
	now := time.Now().Unix()
	var outID, outSecret string
	err := s.db.Update(func(tx *bolt.Tx) error {
		b := tx.Bucket(bDevices)
		id = normID(id)
		if id != "" && len(id) == 9 && secret != "" {
			raw := b.Get([]byte(id))
			if raw != nil {
				var r deviceRec
				if json.Unmarshal(raw, &r) != nil {
					return errors.New("corrupt")
				}
				if subtle.ConstantTimeCompare([]byte(r.SecretHash), []byte(hashSecret(secret))) != 1 {
					return errAuth
				}
				r.Name, r.OS, r.LastSeen, r.IP = name, osName, now, ip
				if len(nics) > 0 {
					r.NICs = nics
				}
				v, _ := json.Marshal(r)
				outID = id
				return b.Put([]byte(id), v)
			}
			// Unknown id with a secret (e.g. registry restored elsewhere): adopt it.
			v, _ := json.Marshal(deviceRec{SecretHash: hashSecret(secret), Name: name, OS: osName, Created: now, LastSeen: now, IP: ip, NICs: nics})
			outID = id
			return b.Put([]byte(id), v)
		}
		for i := 0; i < 20; i++ {
			cand := newDeviceID()
			if b.Get([]byte(cand)) != nil {
				continue
			}
			outSecret = randToken(32)
			v, _ := json.Marshal(deviceRec{SecretHash: hashSecret(outSecret), Name: name, OS: osName, Created: now, LastSeen: now, IP: ip, NICs: nics})
			outID = cand
			return b.Put([]byte(cand), v)
		}
		return errors.New("id space exhausted")
	})
	return outID, outSecret, err
}

func (s *Store) Touch(id string) {
	_ = s.db.Update(func(tx *bolt.Tx) error {
		b := tx.Bucket(bDevices)
		raw := b.Get([]byte(id))
		if raw == nil {
			return nil
		}
		var r deviceRec
		if json.Unmarshal(raw, &r) != nil {
			return nil
		}
		r.LastSeen = time.Now().Unix()
		v, _ := json.Marshal(r)
		return b.Put([]byte(id), v)
	})
}

func (s *Store) Count() int {
	n := 0
	_ = s.db.View(func(tx *bolt.Tx) error { n = tx.Bucket(bDevices).Stats().KeyN; return nil })
	return n
}

func (s *Store) Close() error { return s.db.Close() }

// WakeInfo returns the NICs and last public IP of a device (for Wake-on-LAN).
func (s *Store) WakeInfo(id string) ([]NIC, string) {
	var r deviceRec
	_ = s.db.View(func(tx *bolt.Tx) error {
		if raw := tx.Bucket(bDevices).Get([]byte(id)); raw != nil {
			json.Unmarshal(raw, &r)
		}
		return nil
	})
	return r.NICs, r.IP
}
