//go:build !darwin && !windows

package main

// prelaunch: Windows/Linux run the host under a small supervisor (crash and
// post-update restarts); this returns in the supervised child.
func prelaunch(dataDir string, open *bool) { maybeSupervise() }

func runMain(uiURL string, open bool) {
	if open && uiURL != "" {
		openURL(uiURL)
	}
	select {}
}

func platformShowUI() bool { return false }
