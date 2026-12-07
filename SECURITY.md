# Security Policy

## Supported versions

Only the latest published image tags (and `main`) receive updates. For reproducibility pin by digest, or by the per-build image tag `<VERSION>-<chrome-version>` — the project version from [`VERSION`](VERSION) joined with the Chrome for Testing version pinned in the [`Dockerfile`](Dockerfile) (the actual values are in both files). It names exactly that build and is not moved by later Chrome bumps, unlike the floating `<VERSION>` and `latest` tags. Git tags follow the same scheme with a `v` prefix and exist for code releases only (`v<VERSION>`, see AGENTS.md, *Releases*).

## Reporting a vulnerability

Please report vulnerabilities **privately** to the repository owner via
[GitHub security advisories](https://github.com/agentene/browser/security/advisories/new)
("Report a vulnerability"), or email the maintainer if an address is listed on
the GitHub profile. Do **not** open a public issue for security problems.

Include if possible: steps to reproduce, affected versions/tags, impact
assessment, and any mitigations. You should hear back within a week.

## Security posture of the image

Understand this posture **before** exposing any port:

| Surface | Default | Notes |
| --- | --- | --- |
| CDP endpoint (port 9222) | **open until a CDP API key is set** | A configured key is required for HTTP and WebSocket connections in either web login mode. Publish to localhost/trusted networks only. |
| Desktop and console (web ports 80/443) | built-in setup/login (`ENABLE_AUTH=true`) | Create a login and use HTTPS whenever untrusted parties can connect. Setting `ENABLE_AUTH=false` opens web access. |
| TLS | off (`ENABLE_HTTPS=false`); when on, self-signed and generated once unless you bring a pair | Bring your own certificate for anything public. The private key must be unencrypted — the container cannot prompt for a passphrase. |
| Chromium sandbox | `--no-sandbox` | Standard for containerized Chromium; run the container on a host/VM you'd be comfortable exposing a browser to. |
| Container user | PID 1 + nginx master: root (binds ports 80/443); desktop stack + nginx workers: `browser` (uid 1001) | `RUN_USER` picks another user, `RUN_USER=0` keeps everything on root. `--cap-drop=ALL` alone stops the container from starting; add back `CHOWN SETUID SETGID NET_BIND_SERVICE FOWNER DAC_OVERRIDE KILL` (the last three not with `RUN_USER=0`), see the README. |

These are deliberate trade-offs for a single-container developer tool, not
oversights. See [Security considerations](README.md#security-considerations)
for hardening options.
