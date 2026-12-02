# Security

Report a suspected issue through the repository's **Security → Report a vulnerability** entry. Include the platform, release and the security property affected. Omit device codes, passwords, account tokens and screen recordings containing personal data.

## Session trust

Public signaling uses HTTPS/WSS. When a session starts with a verification code, password, saved pairing or account access key, the peers derive a session key through the project's Ristretto255 password handshake. Each peer verifies a SHA-256 DTLS certificate fingerprint for every negotiated media section. DTLS-SRTP protects media and DTLS protects the data channels across direct and TURN paths. Local approval for a password-free request relies on the host operator identifying the request. The signing and handshake design has not had an independent cryptographic audit.

## Relay service

Both UDP and TCP listeners require expiring TURN credentials for media allocations. TURN excludes private, loopback, multicast, link-local and reserved destinations. Same-node hairpin traffic is confined to the configured media pool. The defaults cap concurrent reservations at eight per credential, 24 per source IP and 160 per relay, subject to the size of its port pool. TCP admission and UDP control requests have separate limits. Fixed-size rate-limiter tables bound memory under address churn.

A local reverse proxy terminates TLS. It must overwrite client-supplied forwarding headers and bind the backend to loopback. Run the service under the included systemd unit and drop-in. These controls protect local services and bound process resources. Volumetric attacks that fill the upstream link require mitigation by its network provider.

## Updates

Desktop clients and the current Android app verify a detached Ed25519 signature over the exact manifest bytes, then check the listed package size and SHA-256 digest. macOS also verifies the previous install's team and bundle identifier. Android checks the APK signer during installation and shows the installer confirmation required by the OS. iOS native distribution uses Apple signing and TestFlight or the App Store. Operator keys are stored outside the repository.
