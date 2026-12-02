# Self-hosting

Build the web client and the rendezvous service as described in the README. Terminate TLS in a reverse proxy and bind the Go HTTP listener to loopback. Forward WebSocket upgrades on `/ws` and ordinary HTTP on `/`. Set `X-Real-IP` from the actual peer at your trusted ingress and discard client-supplied forwarding headers. If a separate HTTPS origin serves your frontend, list its exact origin in `WPR_WEB_ORIGINS` (comma-separated).

For an internet-facing TURN node, set `WPR_TURN_SECRET` to a cryptographically random shared value (at least 32 bytes recommended). Pass the public IPv4 address via `-public-ip`; expose UDP and TCP on 3478 and the UDP allocation range (default 49160–49359). The entry in the relay registry uses this structure.

```json
[{"id":"region-1","name":"My relay","host":"turn.example.com","port":3478,"tcp":true,"region":"primary"}]
```

Use `-mode primary` for the device registry. Edge nodes use `-mode edge -primary https://your-primary.example` and the same shared secret. Install `deploy/warmpixel-remote.service` and `deploy/systemd/limits.conf` as a drop-in in its service directory. The service's environment file supplies the options and secret.

To verify actual data delivery, run `go run ./cmd/wpr-netcheck -regions https://your-primary.example`. The diagnostic obtains temporary credentials from a normal controller registration and checks two allocations with a fresh payload over each advertised UDP/TCP listener.

For a personal node with enrollment tokens and its own temporary credential issuer, see [personal relays](PERSONAL-RELAYS.md).
