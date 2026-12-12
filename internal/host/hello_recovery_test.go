package host

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/pion/webrtc/v4"
)

// Exercise the actual negotiated control channel without capturing a desktop.
// A controller missing the initial hello can recover permissions via ping.
func TestHelloRecovery(t *testing.T) {
	t.Run("control", func(t *testing.T) { testHelloRecovery(t, false) })
	t.Run("view", func(t *testing.T) { testHelloRecovery(t, true) })
}

func testHelloRecovery(t *testing.T, view bool) {
	peer := func() *webrtc.PeerConnection {
		pc, err := webrtc.NewPeerConnection(webrtc.Configuration{})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { pc.Close() })
		return pc
	}
	a, b := peer(), peer()
	channel := func(pc *webrtc.PeerConnection) *webrtc.DataChannel {
		yes, id := true, uint16(dcCtl)
		dc, err := pc.CreateDataChannel("ctl", &webrtc.DataChannelInit{Negotiated: &yes, ID: &id})
		if err != nil {
			t.Fatal(err)
		}
		return dc
	}
	host, client := channel(a), channel(b)
	s := &Session{a: &Agent{Cfg: &Config{S: Settings{AllowFiles: true}}}, kind: "temp", dc: map[uint16]*webrtc.DataChannel{dcCtl: host}}
	s.caps.View = view
	host.OnMessage(func(m webrtc.DataChannelMessage) { s.onCtl(m.Data) })
	messages := make(chan []byte, 8)
	client.OnMessage(func(m webrtc.DataChannelMessage) { messages <- m.Data })
	open := make(chan struct{})
	client.OnOpen(func() { close(open) })
	signal := func(from, to *webrtc.PeerConnection, d webrtc.SessionDescription, err error) {
		if err != nil {
			t.Fatal(err)
		}
		done := webrtc.GatheringCompletePromise(from)
		if err = from.SetLocalDescription(d); err != nil {
			t.Fatal(err)
		}
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			t.Fatal("ICE timeout")
		}
		if err = to.SetRemoteDescription(*from.LocalDescription()); err != nil {
			t.Fatal(err)
		}
	}
	offer, err := a.CreateOffer(nil)
	signal(a, b, offer, err)
	answer, err := b.CreateAnswer(nil)
	signal(b, a, answer, err)
	select {
	case <-open:
	case <-time.After(8 * time.Second):
		t.Fatal("open timeout")
	}
	read := func(want string) map[string]bool {
		var msg struct {
			T    string
			Caps map[string]bool
		}
		select {
		case raw := <-messages:
			if json.Unmarshal(raw, &msg) != nil || msg.T != want {
				t.Fatalf("want %s, got %s", want, raw)
			}
		case <-time.After(3 * time.Second):
			t.Fatalf("missing %s", want)
		}
		return msg.Caps
	}
	send := func(body string) {
		if err := client.SendText(body); err != nil {
			t.Fatal(err)
		}
	}
	send(`{"t":"ping"}`)
	read("pong")
	send(`{"t":"ping","needHello":true}`)
	c := read("hello")
	if c["viewOnly"] != view || !c["enforcedView"] || c["files"] == view || c["pair"] == view {
		t.Fatal(c)
	}
	read("pong")
}
