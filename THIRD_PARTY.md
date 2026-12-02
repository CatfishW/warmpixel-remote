# Third-party notices

| Component | Use | Upstream terms |
| --- | --- | --- |
| Fusion Pixel Font | Bundled pixel typeface | [SIL Open Font License 1.1](web/public/fonts/FUSION-PIXEL-OFL.txt) |
| Opus | Desktop audio encoding | [Bundled Opus license](third_party/opus/COPYING) |
| Gradle wrapper | Android builds | [Apache License 2.0](https://github.com/gradle/gradle/blob/master/LICENSE) |
| Pion | Host WebRTC, RTP, ICE and TURN | [Pion WebRTC license](https://github.com/pion/webrtc/blob/master/LICENSE) |
| curve25519-dalek and ed25519-dalek | Rust authentication and update verification | [curve25519-dalek project licenses](https://github.com/dalek-cryptography/curve25519-dalek) |
| wasm-bindgen | Rust bindings to WebRTC and WebAssembly | [wasm-bindgen licenses](https://github.com/wasm-bindgen/wasm-bindgen) |
| Preact and xterm.js | Interface and terminal display | [Preact license](https://github.com/preactjs/preact/blob/main/LICENSE) · [xterm.js license](https://github.com/xtermjs/xterm.js/blob/master/LICENSE) |

Cargo.lock, go.mod, go.sum and web/package-lock.json identify the exact dependency versions. Linux dynamically links the multimedia and X11 libraries installed by the operating system.
