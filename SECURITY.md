# Security Policy

## Supported versions

Only the latest published 1.6.x line is supported with security fixes.

## Reporting a vulnerability

Please report security issues **privately** through GitHub's
[private vulnerability reporting](https://github.com/huxiaolu2011/dsh-man-hua-wall/security/advisories/new)
for this repository. Do not open a public issue containing vulnerability
details, access tokens, cookies, or personal data.

Include a short description, affected version, reproduction steps, and the
impact you expect. Use synthetic test data in proofs of concept. Never send a
real `app.db`, `scheduler.json`, cover-job log, credential, or screenshot that
contains personal preferences or purchase records.

## Scope and design notes

- This project stores its data locally under `$DSH_HOME/man-hua-wall/` (or
  `MANHUA_WALL_DATA_DIR`) and has no service-side account, telemetry, or
  analytics component.
- `/manhua` routes are served by the DSH plugin host; they do not add a second
  network listener or a separate authentication layer. Do not expose a DSH
  instance to an untrusted network.
- `fetch_locg_covers`, LOCG metadata and Midtown scripts make outbound requests
  to the configured public sites. A local HTTP proxy can be supplied through
  the normal system proxy settings.
- Uploaded cover bytes are stored below the data directory; blob keys are
  sanitized and path-checked before use.
- Prefer sandboxed test data directories and never commit a real data folder.
