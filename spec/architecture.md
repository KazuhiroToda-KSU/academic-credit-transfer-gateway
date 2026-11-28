# Architecture

This document puts on one page the overall architecture of this repository, the design decisions that have been adopted, and the future work that is not yet implemented. This repository is the reference implementation of Layer 2 (the inter-institutional backend protocol) of the following paper.

> K. Toda, M. Hori, T. Akiyama, "A VC-Aligned Backend Protocol for Inter-Institutional Credit Transfer", COMPSAC 2026 (SDIM Workshop).

In this document, "paper §…" and "Fig. …" refer to the sections and figures of this paper. It is written as a map of the design, to be read first by someone reading the code for the first time.

## 1. Overview

| Item | Value |
|---|---|
| Scope | **Layer 2** of the paper (inter-institutional backend protocol) only |
| Out of scope | Layer 1 (the student-facing side), the I-H-V scenario, Credit VC issuance |
| Language / runtime | TypeScript / Node.js ≥ 22 |
| Assumed setup | The home institution (where the student is enrolled, home) and the host institution (which offers the course, host) each run one Gateway |
| Included example | University A (`univ-a`, `https://univ-a.example`, home) and University B (`univ-b`, `https://univ-b.example`, host). Both are fictional institutions |

## 2. Layer scope

```
┌──────────────────────────────────────────────────────────┐
│  Layer 1 (student ↔ home / host institution LMS)         │  ← out of scope for this repository
│   - the student registers at the home institution and    │
│     takes the course on the host institution's LMS       │
│   - no wallet is needed to take the course               │
└──────────────────────────────────────────────────────────┘
┌──────────────────────────────────────────────────────────┐
│  Layer 2 (inter-institutional backend)                   │  ← this repository
│   - JWS exchange of 4 messages + 2 auxiliary messages    │
│   - I-V model (no student in between)                    │
└──────────────────────────────────────────────────────────┘
```

Both layers are designed to rest on **the same trust anchor** (the same institution keys, the same trust list / key distribution infrastructure). The essence of the paper's **VC-aligned signature design** is that one institutional key infrastructure (trust list / JWKS / key management) is enough to support both the Layer 2 workflow and Credit VCs (detailed in §3.2 / §3.3).

## 3. Adopted design decisions (with rationale)

### 3.1 Two-Layer Architecture

The student front end (Layer 1) is separated from the inter-institutional backend (Layer 2). This repository implements Layer 2 only. Reasons:
- In credit transfer, the student delegates the procedure to the home institution, so relaying through a wallet does not fit
- The basis of trust can be placed on institutional responsibility alone (it does not depend on the student's wallet key management)

### 3.2 VC-aligned signature design — Shared trust anchor

The claim of this design is that **the Layer 2 workflow and Credit VCs can share the same trust anchor (the institution key + the trust list / key distribution infrastructure)**.

> **Design note**: "The same JWS envelope" alone is not a basis for VC compatibility. For example, HTTP Message Signatures (RFC 9421) can also contain a JWS, but the key to compatibility is **which key signed the message and how that key is distributed**. The basis on which this design aligns with the VC ecosystem lies in §3.3 (per-institution trust list) and §6 (key distribution infrastructure such as jwks_uri / the GakuNin federation / OpenID Federation). The JWS envelope is adopted for its advantages as an implementation means (below), not as the essence of compatibility.

Reasons for adopting JWS (RFC 7515) as the implementation means:
- The same key can sign both the workflow communication and Credit VCs (SD-JWT VC) → **a single key management line is enough**
- The verification library (`jose`) can be shared
- There is no need to maintain two parallel stacks
- The signed object is not tied to the HTTP layer (envelope-in-body), so the same signature can be re-verified in a queue, a file replay or audit-replay (RFC 9421 is bound to the HTTP message, so this works less well there)

### 3.3 Per-institution trust list (**the essence of VC compatibility**)

Each institution holds its own trust list (list of partner institutions) **independently**. In this repository:
- `examples/trust-lists/univ-a.{example,docker}.json` (example for the home institution)
- `examples/trust-lists/univ-b.{example,docker}.json` (example for the host institution)

In the two-institution example the contents are identical, but **the files are separate** and each institution has the right to edit its own. Reasons:
- Sovereignty principle: "whose signatures to trust" is each institution's local policy (paper §III-C: each institution holds its own list of issuers and key endpoints)
- Avoiding conflicts from concurrent editing
- Tolerance of future asymmetry (for example, home institution A also partners with another institution X, while host institution B does not)
- Migratability to the federated trust infrastructure of the VC ecosystem

### 3.4 mTLS for Gateway ↔ Gateway transport

The `/messages` transport between Gateways uses **mTLS** (mutually authenticated TLS). Each institution generates its own **X.509 cert**, embeds the partner institution's cert in `tls_cert_pem` of the trust list, and trusts it directly as a CA. Reasons:

- In a **closed federation** (a small number of institutions that have an agreement), a public CA such as Let's Encrypt is too weak for client auth (anyone who has a domain can obtain a cert). Direct trust based on a common trust framework is consistent with the "shared trust list" of paper §III-C
- JWS (message-level auth) and mTLS (connection-level auth) have **different roles**: JWS gives tamper resistance of the payload + an auditable signature, and mTLS gives peer authentication at the handshake stage and transport encryption of PII (covering SP3)
- **The dashboard is separated**: the operator's browser is not asked for mTLS (no cert needs to be installed). The Gateway has two listeners: the UI port uses plain TLS and the `/messages` port uses mTLS. For startup and connectivity checks see `spec/operations.md` §1.3, and for exchanging certificates see §1.4b of the same document

Implementation decisions:

- Self-signed certificates (per-institution self-signed) are used, so no CA infrastructure is needed
- The TLS key is held separately from the JWS signing key. The JWS signing key is ES256 (EC P-256), and the TLS certificate is self-signed RSA 2048 / SHA-256 with a default validity period of 5 years (`src/keys/certificate.ts`)
- `tls_cert_pem` is an optional per-member field of the trust list. When sending, if the partner's `tls_cert_pem` is not registered, the Gateway does not use mTLS and sends over plain HTTP(S) (`src/gateway/client.ts`)
- mTLS is enabled when both `tls_key_path` and `tls_cert_path` are set in the Gateway config, and a listener for `/messages` opens on `messages_port` (default 8443). If neither is set, a single listener receives both the UI and `/messages` over HTTP (`src/cli/start-gateway.ts`)
- The receiving listener requires a client certificate, using the `tls_cert_pem` of the other institutions in the trust list as CAs (`requestCert` / `rejectUnauthorized`)
- The sending side (`csv-import` / `pilot-csv` / `audit-replay` / UI) sends through an undici Agent, using the recipient's `tls_cert_pem` as the CA and its own cert as the client cert

### 3.5 JSONL audit trail (append-only)

Each Gateway records the messages it has received and sent in `data/<institution>/audit.jsonl`, append only. Reasons:
- Append-only, which excludes destructive changes (forensic reliability)
- File-based, so it is portable, diffable and greppable
- It meets, at minimal cost, the requirement of paper §III-A to "keep messages as an audit trail" (the premise of SP2 in §IV-B)
- Migration to SQLite or object storage in the future is easy

### 3.6 Workflow state derivation (not stored separately)

The workflow state per `request_id` is **not kept in a separate file or DB; it is derived by replaying the audit trail**. Reasons:
- A single source (the audit trail), so consistency does not break
- No persistence layer is needed for state management
- During an audit, the state transitions are visible as they are, in time order
- At PoC scale (up to a few thousand request_ids), the cost of replay is not an issue

For details of the state machine and the checks on receipt, see `spec/state-management.md`.

### 3.7 CSV i/o boundary

The connection to the student information system / LMS is limited to **CSV**. Reasons:
- It removes the need to add APIs to, or modify, the existing student information systems (the Gateway design of paper §III-C)
- Moodle, which is assumed as the host institution's LMS, can do bulk user upload and grade export with CSV

There are two CSV layers.

- Generic CSV (`src/csv/*.ts`, CLI: `pnpm csv-import` / `pnpm csv-export`). It has one column layout per message type. The definitions are in `spec/csv-formats.md`
- University-specific adapters (`src/csv/adapters/`, CLI: `pnpm pilot-csv`). They convert the CSV that each institution's system outputs into the common messages, and write received messages to CSV that each institution's system can import

The included adapters are as follows.

| Side | Adapter | Role |
|---|---|---|
| home | `sample-sis-enrollment.ts` | Import of the roster (`pnpm pilot-csv enroll`) |
| home | `sample-sis-cancellation.ts` | Import of the cancellation list (`pnpm pilot-csv cancel`) |
| home | `sample-sis-grades-out.ts` | Output of the grade import CSV (`pnpm pilot-csv export-sis-grades`) |
| host | `moodle-user-upload.ts` | Output of the Moodle bulk user upload CSV (`pnpm pilot-csv export-moodle-users`) |
| host | `moodle-grades.ts` | Import of the Moodle grade export (`pnpm pilot-csv grades`) |

The "Sample SIS" on the home side is a fictional student information system defined for this repository, not the format of a real system. The format is defined in [`spec/sample-sis-format.md`](sample-sis-format.md), and sample CSVs are in `examples/csv/scenarios/sample-sis/`. For use at a real institution, replace it with an adapter that matches that institution's student information system.

The mapping between the home vocabulary (`course_key`) and the host vocabulary (the LMS course identifier) is resolved by the home-side course map (`course_map_path`). Each row has `course_key, course1, provider_iss, term, course_code, course_title, term_code`; `course1` becomes `target_course_id`, `term` becomes `target_term`, and `provider_iss` becomes the destination (`aud`). The host side has an offered-course list (`offered_courses_path`, each row has `course1, term`) and checks received enrollments against it. The samples are `examples/course-maps/course-map.sample.json` and `examples/course-maps/offered-courses.sample.json`, and each configuration item is described in `examples/course-maps/README.md`.

Uploads from the UI and `pnpm pilot-csv` detect the character encoding of the input CSV automatically (in the order UTF-8 BOM, UTF-8, Shift_JIS; `src/csv/encoding.ts`). `pnpm csv-import` reads its input as UTF-8. The character encoding of the CSV that the university-specific adapters output is selected with `csv_output_encoding` (`shift_jis` / `utf8` / `utf8_bom`).

Student information in the protocol payload is kept to a minimum.

- `inquiry_request` contains no information that identifies the student
- `enrollment_confirmation` contains the common student ID (`student_shared_id`). The name (`student_display_name`) is included only when the sender's setting `send_student_name` is enabled (disabled by default)
- The original form of the home student number is only recorded in `local_context.学生ID` (student ID) of the audit entry at send time, and is not included in the payload. However, the Sample SIS adapter builds the local part of the common student ID from the student number (§3.10), so in that case the converted value is included in the payload

### 3.8 Browser UI bundled with the Gateway

The web UI for operators (dashboard, CSV import / export, workflow list, audit trail viewer, trust list view) is mounted in the same process as the Gateway. The UI paths are `/` `/ui/*` `/ui/static/*`. With mTLS enabled, the UI is on `port` and `/messages` is on `messages_port`, as separate listeners (§3.4). Without mTLS, a single listener separates them by path. Reasons:

- Deployment and configuration are complete in a single process (no additional docker-compose service)
- Direct access to the audit trail, keys and trust list (no additional RPC)
- It can be turned off in production with `ui_enabled: false` (in production, only machine-to-machine communication is exposed)

Because the UI **exposes PII** (the audit contents) and **provides the ability to send**, binding it to an intranet / VPN only is assumed in production. An authentication layer (Basic Auth / OIDC) is future work.

### 3.9 ES256 / EC P-256 as the single algorithm

Key generation supports ES256 (ECDSA P-256) only (`src/keys/keypair.ts`). Signing and verification follow the `alg` of the JWK, and treat a JWK without `alg` as ES256 (`src/jws/sign.ts`, `src/jws/verify.ts`). Reasons:
- It is the default recommended algorithm of SD-JWT VC
- The key size is small, which makes JWKS easy to handle
- The structure allows branching on the `alg` field if RS256 / EdDSA are added in the future

### 3.10 Destination binding (`aud`) and the common student ID

The common header of all messages carries the recipient institution identifier `aud` as a required field (`src/messages/common.ts`). After the signature verification succeeds, the receiver checks whether `aud` matches its own `iss`, and rejects the message with 400 `aud_mismatch` if it does not (`src/gateway/server.ts`). Reasons:

- mTLS authenticates the peer of the connection, but it cannot prevent a signed message from being forwarded to a third institution. Including the destination in the signed content means that a message addressed to another institution is not accepted
- The sender determines `aud` from `provider_iss` in the course map (university-specific adapters) or from the `相手機関` (partner institution) column of the CSV (generic CSV)

Students are identified by the common student ID (`student_shared_id`) defined in the agreement. Which attribute is used (ePPN, ePTID, pairwise-id, etc.) is decided per agreement. The included example uses the ePPN format: `shared_id_local_rule` (e.g. `{prefix: "u", lowercase: true}`) is applied to the student number and `shared_id_domain` is appended (`24K0001` → `u24k0001@univ-a.example`). `domain_normalization` (e.g. `mail.univ-a.example` → `univ-a.example`) normalizes the domain of the email addresses that appear in the LMS export to the domain of the agreement.

The university-specific adapters match cancellations and grades to an enrollment by the tuple (common student ID × `target_course_id` × `target_term`), and send them with that enrollment's `request_id` carried over. This tuple does not depend on the order of processing. The host-side `local_context.学生ID` is also determined from the local part of the common student ID, so it does not depend on a sequence number in order of receipt. Only for a workflow that starts with a message that does not contain the common student ID (`inquiry_request`) does the host assign a temporary student ID (`temp_student_id_prefix` and a sequence number) (`src/workflow/state.ts`).

If the receiver has already received from the same sender an enrollment with the same tuple that has not been cancelled, it rejects the message with 409 `duplicate_enrollment` (`spec/state-management.md` §3).

## 4. Module map

```
src/
  messages/    zod schemas of the Layer 2 messages (4 main + 2 auxiliary, discriminated union)
  jws/         JWS sign / verify, JWKS cache
  keys/        key generation (JWK + X.509), trust list schema, JWK thumbprint
  audit/       JSONL audit trail (append + readAll), CSV download history, operation log, metrics log
  workflow/    state machine (INIT/INQUIRY_REJECTED/ENROLLED/COMPLETED/CANCELLED) and operational stage classification
  csv/         generic CSV parsing / serialization + bidirectional Message ↔ row mapping, character encoding detection
  csv/adapters/  university-specific adapters (Sample SIS, Moodle)
  gateway/     Fastify HTTP server, sendMessage client, config loader, audit-replay
  ui/          browser UI (dashboard / csv / workflow / audit / trust-list, layout + escape + static/style.css)
  cli/         CLI entry points (setup-gateway / gateway / trust-list / jwk-thumbprint / generate-keys / generate-tls-cert / csv-import / csv-export / pilot-csv / audit-replay / pilot-stats / generate-pilot-2026 / generate-grades-from-audit / regenerate-trust-lists-example / regenerate-trust-lists-docker)

spec/        this set of documents (architecture, operations, messages, csv-formats, sample-sis-format, state-management, invariants)
examples/    runnable configuration examples (configs / trust-lists / course-maps / payloads / csv/scenarios/sample-sis)
keys/        gitignored (location of private keys)
data/        gitignored (audit trail and working files)
```

## 5. Main data flows

### 5.1 CSV import → JWS → POST

The flow when a university-specific adapter (the Sample SIS roster) is used.

```
home institution student information system
   ↓ roster CSV
[Gateway A] pilot-csv enroll: parseSisEnrollmentCsv() → buildEnrollmentsFromSisRows()
   ↓ derive target_course_id / target_term / aud from course_key with the course map
   ↓ planEnrollmentSend(): skip rows already sent and not cancelled
[Gateway A] signMessage() → JWS compact
   ↓ POST /messages (application/jose, mTLS)
[Gateway B] addContentTypeParser → verifyMessage()
   ↓ AgreementList lookup → JWKS resolve → jose.jwtVerify → schema validation
[Gateway B] aud check → offered-course check → message type permission
   ↓
[Gateway B] duplicate check → presence of a matching send → state check (deriveWorkflowState + isValidTransition)
   ↓
[Gateway B] audit.append(direction: "incoming")
   ↓
HTTP 200
```

When the generic CSV is used, `csv-import` converts a row to a message with `rowToEnrollmentConfirmation()`, and from there the same path is followed. For the order of the receiver checks and the response codes, see `spec/state-management.md` §3.

### 5.2 CSV export ← audit replay

```
[Gateway B] pilot-csv export-moodle-users: audit.readAll()
   ↓ filter direction=incoming, msg_type=enrollment_confirmation
[Gateway B] buildMoodleUserRows() → serializeMoodleUserCsv()
   ↓
Moodle bulk user upload CSV → handed to the host institution's LMS staff
```

Writing out grades on the home side (`pilot-csv export-sis-grades`) has the same shape: received `grade_report` messages are converted to rows with `buildSisGradeRows()`. Export of the generic CSV is done by `csv-export`.

### 5.3 JWKS resolution (via the trust list)

```
verifyMessage(jws, agreementList)
   ↓ findMember(iss)
   ↓ if AgreementMember.jwks_uri is set:
        fetch(jwks_uri)  // HTTPS, transport authenticity via TLS
        in-memory TTL cache
   else if AgreementMember.jwks (inline):
        keys[]
   ↓
JWS signature verify
```

## 6. Future Work (not yet implemented)

### 6.1 Trust list URL fetch

**Current**: Each institution keeps its trust list file locally and specifies its path in `agreement_list_path` of the Gateway config (§3.3). The Gateway reads this file once at startup (`loadAgreementList`, `src/gateway/config.ts`).

**Future**: Evolve to a form in which a central trust authority (NII / the GakuNin operator, or a federation operator common to the R&E sector) distributes the trust list by URL and each institution's Gateway fetches it from there.

Assumed patterns (details in §7):
- Variant 1 (TLS only): simple, suited to N=3–5
- Variant 2 (signed by the authority): resistant to TLS compromise, suited to N=5 to a few dozen
- Variant 3 (OpenID Federation style): large scale

This is the goal of paper §III-C, "a design that can be moved onto a Federated Trust Infrastructure".

**Criterion for starting the implementation**: when the participating institutions grow to N=3 or more. To implement it, add fetching from a URL and caching at the point where the trust list is read.

### 6.2 Extending mTLS trust

mTLS itself is implemented, and each institution's self-signed certificate is trusted directly through the trust list (§3.4). If the number of institutions grows, the open issues are the interconnection of each institution's private PKI, and integration into a federated trust infrastructure through attributes such as the JWS `x5c` (paper §III-C).

### 6.3 Credit VC issuance with OID4VCI (paper Fig.2 Step 10)

I-H-V issuance from the home institution → the student wallet. It is not implemented in this repository. It is intended to be deployed on **the same institution key and the same trust list** as the Layer 2 messages (§3.2 / §3.3).

### 6.4 UI authentication (Basic Auth / OIDC)

The UI of §3.8 currently has **no authentication** (binding to an intranet / VPN only is assumed). For production deployment, stepwise hardening is needed: IP allowlist → Basic Auth → GakuNin OIDC integration. The option of turning the UI off completely with `ui_enabled: false` is also kept.

### 6.4.1 Reset function for testing

A "送受信ステータスを全リセット" (reset all send/receive status) button is placed in a `<details>` block at the end of the dashboard (`POST /ui/admin/reset`). It empties `audit.jsonl`, `downloads.jsonl` and the operation log (`operations.jsonl`). It does not change keys, configuration or the trust list. It is a test function for redoing functional checks.

Currently there is no setting that disables only this function (it becomes unavailable if the whole UI is disabled with `ui_enabled: false`). Before production operation, it needs to be guarded, either by removing the function or by making it disabled by default through a setting. It is a destructive change to the append-only audit trail, so never enable it in production operation.

### 6.5 Long-term non-repudiation

Formats with third-party signatures that carry the signature and validity period of a higher authority, such as an LOTL-based X.509 trust chain or the Subordinate Statement of OpenID Federation (paper §IV-C).

### 6.6 Inquiry phase (course inquiry)

For `inquiry_request` / `inquiry_response`, the schema, the JWS pipeline, the state machine, the CSV layer and the CLI are all implemented (`spec/csv-formats.md` §1–§2, `pnpm csv-import inquiry-request` / `inquiry-response`, etc.).

The included configuration examples (`examples/configs/univ-{a,b}.{example,docker}.json`) limit the accepted messages with `enabled_msg_types` to three types, `enrollment_confirmation` / `grade_report` / `enrollment_cancellation`, and reject inquiry messages with 400 `msg_type_disabled`. If `enabled_msg_types` is removed from the configuration, all types, including inquiry, are accepted. Whether to start with an inquiry or with an enrollment is decided between the institutions that operate the Gateways.

### 6.7 Persistence layer for workflow state

As described in §3.6, the current approach is audit replay. When throughput increases, it is to be switched to SQLite or PostgreSQL, but logically the audit trail is the source of truth.

## 7. Reference: details of the trust list URL fetch patterns

A supplement to the future work mentioned in §6.1. The URLs below are examples and do not exist.

### Variant 1: Simple URL fetch (TLS only)

```jsonc
// Gateway config
{
  "iss": "https://univ-a.example",
  "agreement_list_uri": "https://federation.example/credit-transfer/trust-list.json"
}
```

- Transport authenticity via TLS
- The center (e.g., NII) is a SPOF / SPOA
- Cached with a TTL; when a fetch fails, the last valid version is used
- It can be implemented in the same way as the fetching and caching of `jwks_uri` (`src/jws/verify.ts`)

### Variant 2: Signed trust list (recommended evolution)

```jsonc
// The central authority signs the whole trust list as a JWS
{ "iss": "https://federation.example", "iat": ..., "exp": ..., "members": [...] }
↓ signature: with the authority's key
```

- Tampering can be detected even if TLS is compromised
- "Who issued it, and when" is proven cryptographically
- The authority's public key is distributed separately (typically: the authority's `.well-known/jwks.json`)
- For the Japanese R&E sector, issuance by **NII (the GakuNin operator)** is the natural form

### Variant 3: Federation operator pattern (OpenID Federation)

Split into multiple endpoints (`/list`, `/fetch`, `/.well-known/openid-federation`), with trust chains built from Subordinate Statements. For large-scale federations.
