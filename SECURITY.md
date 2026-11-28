# Security

This repository is a research prototype that accompanies a paper. It is not hardened for production use. This file lists the limitations that anyone running it should know about, and how to report a problem.

## Reporting a vulnerability

Report a vulnerability privately through GitHub: open the **Security** tab of this repository and choose **Report a vulnerability** (GitHub private vulnerability reporting). Please do not open a public issue for a vulnerability.

This is a research prototype maintained by its author, and reports are handled on a best-effort basis.

Please do not include personal data of real students in a report.

## What the implementation protects

- Message authenticity. Every message is a JWS signed with the sending institution's key. The receiver verifies the signature against the keys of that institution in its own trust list, with the algorithm fixed to the one declared for the key. A message from an institution that is not in the trust list is rejected.
- Recipient binding. The signed `aud` must name the receiving institution, so a validly signed message cannot be forwarded to a different institution.
- Workflow consistency. The receiver rejects duplicates, messages that do not answer anything it sent, replies and cancellations from an institution other than the one the workflow was exchanged with, and transitions that are invalid in the current state ([spec/invariants.md](spec/invariants.md)).
- Transport between Gateways. With TLS configured, `/messages` is served on a separate listener that requires a client certificate matching a partner in the trust list.

## Known limitations

Operator UI

- The browser UI has no login. Anyone who can reach the UI port can read the audit trail (which contains student identifiers, names when name sharing is enabled, and scores), download CSV files, sign and send messages with the institution's key, and reset the logs.
- Protection against cross-site requests is limited to an origin check on state-changing requests. There are no per-form tokens.
- Two export links (`GET /ui/pilot/export/*`) record the exported rows as downloaded, so a GET request changes state. The origin check also covers these two routes.
- Run the UI only on a trusted network: bind it to the loopback interface (`ui_host`), or put it behind a reverse proxy that authenticates users and restricts source addresses. Set `ui_enabled: false` on a Gateway that should only receive messages.

Protocol and verification

- There is no freshness check on `iat`. Replay protection relies on the duplicate check against the audit trail; if the audit trail is lost or reset, previously accepted messages would be accepted again.
- Workflow state is keyed by `request_id`. Replies and cancellations are checked against the partner the workflow was exchanged with (check R8), but a message that has no preceding message to match, such as an `enrollment_confirmation` received by the host, is not tied to the partner that sent the earlier `inquiry_request` with the same `request_id`. With three or more institutions, a partner that learns another partner's `request_id` could add such a message to that workflow. A `request_id` is a random UUID, and it is not sent to other partners.
- The TLS client certificate is checked against the set of partner certificates, but it is not tied to the `iss` of the message carried over that connection. Authenticity of the message rests on the JWS signature.
- A partner without `tls_cert_pem` in the trust list is contacted without mutual TLS, and `gateway_url` may be an `http://` URL. Check the trust list when personal data must not travel in clear text.
- Fetching `jwks_uri` has a timeout and does not follow redirects. It accepts `http://` URLs and does not cache failures.

Files and logs

- The audit trail stores the full signed messages and is personal data. The metrics log is designed to contain no personal data, but it records course identifiers and error codes as received from the partner without restricting them to known values.
- The scan order of the checks and the append to the audit trail are not atomic. Two identical messages arriving at the same instant could both be recorded.
- CSV exports contain values chosen by the partner institution. Cells that a spreadsheet program would interpret as a formula are prefixed with a single quote.

Uploads and availability

- There is no rate limiting and no limit on the number of CSV rows. Each request reads the whole audit trail. The implementation is sized for the volume of a pilot, not for load.

Runtime

- The Gateway serves HTTPS and authenticates partners with TLS client certificates. Run it on a Node.js release that includes the fixes of the [2026-11-11 Node.js security release](https://nodejs.org/en/blog/vulnerability/november-2026-security-releases): 22.23.5 or later in the 22 line, 24.22.3 or later, or 26.13.1 or later. `package.json` (`engines`, enforced through `.npmrc`), `.nvmrc` and the Dockerfile require these versions. End-of-life lines such as 23.x receive no fixes.

Docker

- The sample image runs as root, includes development dependencies (the Gateway is started with `tsx`), and uses a base image tag that is not pinned by digest.
- The sample certificates are self-signed, valid for five years, and shared between the UI listener and the mutual-TLS listener.

Dependencies

- `pnpm audit` reports known vulnerabilities in several dependencies at the versions pinned in `pnpm-lock.yaml`. Run `pnpm audit` to see the current state, and update the dependencies before any use beyond experimentation.
