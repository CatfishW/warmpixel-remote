package host

import (
	"os"
	"path/filepath"
	"testing"
)

func TestRotationIsDurableAndDistinct(t *testing.T) {
	dir := t.TempDir()
	c, e := LoadConfig(dir, "https://fixture.invalid")
	if e != nil {
		t.Fatal(e)
	}
	old := c.Get()
	if e = c.RotateTemp(); e != nil {
		t.Fatal(e)
	}
	next := c.Get()
	reopened, e := LoadConfig(dir, "https://fixture.invalid")
	if e != nil {
		t.Fatal(e)
	}
	if old.TempPassword == next.TempPassword || next.TempRevision != old.TempRevision+1 || reopened.Get().TempPassword != next.TempPassword {
		t.Fatal("rotation did not replace and persist the code")
	}
	// A failed replacement must leave the previously displayed code usable.
	c.path = filepath.Join(dir, "not-a-directory", "host.json")
	if e = os.WriteFile(filepath.Dir(c.path), []byte("fixture"), 0600); e != nil {
		t.Fatal(e)
	}
	if c.RotateTemp() == nil || c.Get().TempPassword != next.TempPassword || c.Get().TempRevision != next.TempRevision {
		t.Fatal("failed save changed active code")
	}
}
