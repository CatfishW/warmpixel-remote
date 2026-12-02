// icongen renders the Warmpixel mark as a pixel-art app icon at any size.
//
//	go run ./tools/icongen out.png 1024
package main

import (
	"image"
	"image/color"
	"image/png"
	"os"
	"strconv"
)

var rows = []string{
	"................",
	"................",
	"..kkkkkkkkkkkk..",
	"..kssssssssssk..",
	"..ksssssssyysk..",
	"..kssssssyyyyk..",
	"..ksssssssyysk..",
	"..kSSSsssssssk..",
	"..kSSSSSsssSSk..",
	"..kSSSSSSSSSSk..",
	"..kkkkkkkkkkkk..",
	"........kk......",
	"......kkkkkk....",
	"................",
	"................",
	"................",
}

func main() {
	out := os.Args[1]
	size, _ := strconv.Atoi(os.Args[2])
	pal := map[byte]color.NRGBA{
		'k': {0x2a, 0x25, 0x20, 255}, 's': {0x7e, 0x9e, 0x76, 255}, 'S': {0x62, 0x82, 0x5c, 255}, 'y': {0xf1, 0xc7, 0x5b, 255},
	}
	bg := color.NRGBA{0xf3, 0xea, 0xd8, 255}
	edge := color.NRGBA{0x2a, 0x25, 0x20, 255}
	img := image.NewNRGBA(image.Rect(0, 0, size, size))
	opaque := len(os.Args) > 3 && os.Args[3] == "opaque"
	if opaque { // iOS / Android: no transparency, the OS applies its own mask
		for i := 0; i < len(img.Pix); i += 4 {
			img.Pix[i], img.Pix[i+1], img.Pix[i+2], img.Pix[i+3] = 0xf3, 0xea, 0xd8, 255
		}
		inset := size / 6
		_ = inset
	}
	// macOS icon grid: content square inset ~10%, notched pixel corners.
	inset := size / 10
	if size < 128 {
		inset = 0 // tiny sizes: use the full grid so each cell stays a whole pixel
	}
	inner := size - 2*inset
	cell := inner / 16
	off := inset + (inner-cell*16)/2
	for y := 0; y < size; y++ {
		for x := 0; x < size; x++ {
			gx, gy := (x-off)/cell, (y-off)/cell
			if x < off || y < off || gx > 15 || gy > 15 {
				continue
			}
			// notched card: corner pixel missing, 1-cell ink frame
			corner := (gx == 0 || gx == 15) && (gy == 0 || gy == 15)
			if corner && !opaque {
				continue
			}
			if opaque && (gx == 0 || gx == 15 || gy == 0 || gy == 15) {
				continue // full-bleed: drop the frame, keep the paper
			}
			c := bg
			if gx == 0 || gx == 15 || gy == 0 || gy == 15 {
				c = edge
			}
			if p, ok := pal[rows[gy][gx]]; ok {
				c = p
			}
			img.SetNRGBA(x, y, c)
		}
	}
	f, _ := os.Create(out)
	defer f.Close()
	png.Encode(f, img)
}
