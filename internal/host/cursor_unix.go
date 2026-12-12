//go:build darwin || (linux && !android)

package host

// cursorScale: macOS renders cursor images at 2x, Linux upscales to match; Windows reports native-size cursors.
const cursorScale = 2
