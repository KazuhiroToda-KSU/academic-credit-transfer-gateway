# Academic Credit Transfer Gateway — Reference Implementation

TypeScript reference implementation of the inter-institutional credit transfer protocol described in:

> K. Toda, M. Hori, and T. Akiyama, "A VC-Aligned Backend Protocol for Inter-Institutional Credit Transfer," in Proc. IEEE COMPSAC 2026 (SDIM Workshop), 2026.

Two institutions each run a Gateway. The home institution (where the student is enrolled) and the host institution (which offers the course) exchange a small, fixed set of signed messages: enrollment, cancellation, and the grade. Each Gateway converts between its institution's own CSV files and these messages, verifies what it receives, and keeps an append-only audit trail.

## Status and scope

- This is a research prototype that accompanies the paper. It is published so that the design can be inspected and the experiments re-run. It is provided as is, without support.
- The code was written with an AI coding assistant (Claude) and reviewed and tested by the author.
- It is not intended for production use. In particular, the browser UI has no login; it assumes it is reachable only from a trusted network. See [SECURITY.md](SECURITY.md) for the known limitations.
- The walkthrough uses two placeholder institutions: University A (`univ-a`, the home institution) and University B (`univ-b`, the host institution). All students, names, courses, codes and scores in `examples/` and in the tests are fabricated.

### Difference from the version used in the pilot

The protocol was operated in a pilot between two universities. This repository is based on that version of the Gateway. The adapters for the home university's own records-system CSV formats are replaced by adapters for a fictional format, "Sample SIS" ([spec/sample-sis-format.md](spec/sample-sis-format.md)), together with their tests, sample files and sample configuration values. The university-specific formats are not published. Institution names and other deployment-specific values were also replaced by placeholders, and internal development notes and code paths that the pilot configuration did not use were removed. Before publication, fixes from a security review were added and dependencies were updated within their major versions; [SECURITY.md](SECURITY.md) lists the limitations that remain.

The message schemas and the signed messages are those of the pilot version. The other common parts (signing and verification, the receiver-side checks, the workflow state machine, and the configuration mechanism that links the two institutions) are also taken from it, with the fixes above and the change below.

One receiver-side check was tightened after the pilot: a reply or cancellation (check R8) is accepted only from the institution that the workflow was exchanged with, so that with three or more partners one partner cannot answer another partner's workflow. With the two institutions of the pilot, this check gives the same results as before.

## Design in brief

- Layer 2 only. The paper separates the student-facing front end (Layer 1) from the inter-institutional back end (Layer 2). This implementation covers Layer 2.
- Fixed message set. Four core messages (`inquiry_request`, `inquiry_response`, `enrollment_confirmation`, `grade_report`) and two auxiliary ones (`enrollment_cancellation`, `protocol_error`). See [spec/messages.md](spec/messages.md).
- One trust anchor. Messages are JWS (RFC 7515) signed with the institution's key. Each Gateway holds a trust list, owned and edited by its own institution, that names the partner institutions and their keys (inline `jwks`, or `jwks_uri`). The same key, trust list and JWS stack can later be used to issue a credit credential (VC); VC issuance itself is not part of this implementation.
- The receiver decides. Every correctness check runs on the receiving Gateway ([spec/invariants.md](spec/invariants.md)). Checks on the sending side exist only to avoid sending something that would be rejected.
- State is derived from the audit trail. A workflow (one student, one course) is identified by `request_id`; its state is computed from the append-only audit log ([spec/state-management.md](spec/state-management.md)).

## Requirements

- Node.js 22.23.5 or later in the 22 line (or 24.22.3 or later, or 26.13.1 or later). Earlier releases, and end-of-life lines such as 23.x, are affected by the [Node.js security release of 2026-11-11](https://nodejs.org/en/blog/vulnerability/november-2026-security-releases). `.nvmrc` pins 22.23.5, and `.npmrc` makes `pnpm install` refuse other versions.
- pnpm 10 (`corepack enable` is the simplest way to get it)

## Quick start: two Gateways on one machine

```bash
git clone https://github.com/KazuhiroToda-KSU/academic-credit-transfer-gateway.git
cd academic-credit-transfer-gateway
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test

# One ES256 key pair (message signing) and one self-signed X.509
# certificate (mTLS between Gateways) per institution. Both land under
# keys/<slug>/, which is gitignored.
pnpm generate-keys univ-a gw-2026-01
pnpm generate-keys univ-b gw-2026-01
pnpm generate-tls-cert univ-a --iss https://univ-a.example --hostname univ-a
pnpm generate-tls-cert univ-b --iss https://univ-b.example --hostname univ-b

# Rewrite the bundled example trust lists so that they carry the public
# keys and certificates you just generated. Required on a fresh clone:
# the bundled lists refer to keys that are not in the repository.
pnpm regenerate-trust-lists-example
```

Start the two Gateways in separate terminals:

```bash
# home (univ-a): UI on https://localhost:8080, /messages on :8443 (mTLS)
pnpm gateway examples/configs/univ-a.example.json

# host (univ-b): UI on https://localhost:8081, /messages on :8444 (mTLS)
pnpm gateway examples/configs/univ-b.example.json
```

Each Gateway opens two listeners: the UI (`port`, TLS) for the operator's browser, and `/messages` (`messages_port`, mutual TLS) for the partner Gateway. The browser will warn about the self-signed certificate. Removing `tls_key_path`, `tls_cert_path` and `messages_port` from a config makes the Gateway serve plain HTTP on a single port.

Endpoints:

- `GET /` and `/ui/*`: browser UI (dashboard, CSV import and export, workflow list, audit viewer, trust list)
- `GET /health`: liveness check
- `POST /messages`: receives a JWS compact serialization (`Content-Type: application/jose`), verifies it, runs the receiver-side checks, and appends it to the audit trail. Returns `200`, `400` or `409`.

The audit trail is written to the `audit_trail_path` of each config (`data/<slug>/audit.jsonl` in the examples).

## Sample scenarios

`examples/csv/scenarios/sample-sis/` contains four scenarios ([RUNBOOK](examples/csv/scenarios/sample-sis/RUNBOOK.md)). The home side reads Sample SIS files; the host side reads Moodle grade exports. With both Gateways running:

```bash
S=examples/csv/scenarios/sample-sis
A=examples/configs/univ-a.example.json
B=examples/configs/univ-b.example.json

# 1) home: send enrollments from the roster (60 students, 3 courses).
#    Recipient, course and term come from the course map.
pnpm pilot-csv enroll "$S/scenario-a-backfill/履修者一覧_60名.csv" $A

#    Submitting the same roster again sends nothing: rows already sent
#    and not cancelled are skipped.
pnpm pilot-csv enroll "$S/scenario-a-backfill/履修者一覧_60名.csv" $A

# 2) host: export the received students as a Moodle user-upload CSV
pnpm pilot-csv export-moodle-users data/univ-b/moodle-users.csv $B

# 3) host: send grades from a Moodle grade export. The course is inferred
#    by matching the file against the received enrollments.
pnpm pilot-csv grades "$S/scenario-a-backfill/Moodle評定_データ活用入門.csv" $B

# 4) home: write the received grades as a Sample SIS grade-import CSV
pnpm pilot-csv export-sis-grades data/univ-a/sis-grades.csv $A

# Cancellation (scenario C): enroll 10, cancel 2, then send grades.
# The two cancelled students are excluded when the grades are sent.
pnpm pilot-csv enroll "$S/scenario-c-cancel/履修者一覧_10名.csv" $A
pnpm pilot-csv cancel "$S/scenario-c-cancel/履修取消一覧_2名.csv" $A
pnpm pilot-csv grades "$S/scenario-c-cancel/Moodle評定_10名.csv" $B
```

Add `--dry-run` to see what would be sent. The same operations are available in the browser UI under `/ui/csv`. Scenario B covers split rosters and late grades; scenario D covers error cases (a course key missing from the course map, a course the host does not offer, out-of-range scores, boundary scores).

`pnpm pilot-stats data/univ-a/metrics.jsonl data/univ-b/metrics.jsonl` summarizes the run from the metrics logs, which contain no personal data.

## Docker Compose

Node.js and pnpm are not needed on the host. An `init` service generates the keys, certificates and Docker-variant trust lists on first start.

```bash
docker compose up --build                                   # both Gateways on one machine
docker compose -f docker-compose.univ-a.yml up --build      # univ-a alone
docker compose -f docker-compose.univ-b.yml up --build      # univ-b alone
```

Open `https://localhost:8080/` (univ-a) or `https://localhost:8081/` (univ-b). Keys are written to `./keys/<slug>/` on the host and reused across restarts. Audit trails are kept in named volumes (`univ-a-data`, `univ-b-data`).

```bash
docker compose exec univ-a pnpm pilot-csv enroll \
  "examples/csv/scenarios/sample-sis/scenario-a-backfill/履修者一覧_60名.csv" \
  examples/configs/univ-a.docker.json
```

## Connecting two actual institutions

On each institution's own server, `pnpm setup-gateway` generates the key pair, the Gateway config, and a trust list that contains only that institution:

```bash
pnpm setup-gateway \
  --slug <your-slug> \
  --iss <your-iss-url> \
  --name "<Your Institution>" \
  --gateway-url <your-gateway-url> \
  --port 8080 --host 0.0.0.0
```

[spec/operations.md](spec/operations.md#1-initial-gateway-setup) describes how partners exchange keys, how to add and remove a partner with `pnpm trust-list`, and how to rotate keys. The files that link the two institutions (course map, offered-course list, identifier rules) are described in [examples/course-maps/README.md](examples/course-maps/README.md).

## Programmatic API

```ts
import {
  type AgreementList,
  type EnrollmentConfirmation,
  generateInstitutionKey,
  signMessage,
  verifyMessage,
} from "academic-credit-transfer-gateway";

const homeKey = await generateInstitutionKey("gw-2026-01");

const message: EnrollmentConfirmation = {
  iss: "https://univ-a.example",
  aud: "https://univ-b.example",
  iat: Math.floor(Date.now() / 1000),
  request_id: crypto.randomUUID(),
  msg_type: "enrollment_confirmation",
  student_shared_id: "u24k0001@univ-a.example",
  target_course_id: "データ活用入門",
  target_term: "2026",
};

const jws = await signMessage(message, homeKey.privateJwk);

const list: AgreementList = {
  version: 1,
  members: [
    {
      iss: "https://univ-a.example",
      name: "University A",
      gateway_url: "http://localhost:8080",
      jwks: { keys: [homeKey.publicJwk] },
    },
  ],
};

const { message: verified } = await verifyMessage(jws, list);
```

## Commands

| Command | What it does |
|---|---|
| `pnpm gateway <config>` | Start a Gateway |
| `pnpm setup-gateway` | Bootstrap a Gateway for one institution (keys, config, initial trust list) |
| `pnpm trust-list list\|add\|remove <path>` | Show or edit a trust list |
| `pnpm jwk-thumbprint <path>` | Print the SHA-256 thumbprint of a JWK, JWKS or trust list |
| `pnpm generate-keys <slug> [kid]` | Generate an ES256 key pair for message signing |
| `pnpm generate-tls-cert <slug> --iss <iss> [--hostname <h>]...` | Generate a self-signed certificate for mTLS |
| `pnpm pilot-csv enroll\|cancel\|grades\|export-moodle-users\|export-sis-grades` | Institution-format CSV adapters (Sample SIS on the home side, Moodle on the host side) |
| `pnpm csv-import <kind> <csv> <config>` | Sign and send rows of the Gateway's generic CSV formats ([spec/csv-formats.md](spec/csv-formats.md)); `<kind>` is `inquiry-request`, `inquiry-response`, `enrollment`, `enrollment-cancellation` or `grade` |
| `pnpm csv-export <kind> <out> <config>` | Write received messages as a generic CSV |
| `pnpm audit-replay <config> [--peer <iss>] [--since <epoch>] [--dry-run]` | Re-send this Gateway's own outgoing audit entries to a partner (recovery) |
| `pnpm pilot-stats <metrics.jsonl>...` | Aggregate the metrics logs (no personal data) |
| `pnpm generate-pilot-2026` | Regenerate the sample scenario CSVs |
| `pnpm regenerate-trust-lists-example` / `-docker` | Rewrite the bundled trust lists from the current keys (demo helper) |
| `pnpm test` / `pnpm typecheck` / `pnpm lint` | Tests, type check, lint |

## Where to find things in the code

The receiver-side checks all run in the `POST /messages` handler of [src/gateway/server.ts](src/gateway/server.ts), in the order listed. The identifiers R1 to R8 are those of [spec/invariants.md](spec/invariants.md).

| Check (in order of evaluation) | Response | Code | Tests |
|---|---|---|---|
| R1 Signature, sender in the trust list, message schema | `400` | `src/jws/verify.ts` | `src/jws/jws.test.ts` ("JWS verify failure modes"); `src/gateway/server.test.ts` "rejects a body whose signature does not match any agreement-list key" |
| R2 Recipient binding: `aud` names this institution | `400 aud_mismatch` | `server.ts` | `server.test.ts` "rejects a message whose aud names another institution (400 aud_mismatch)" |
| R6 Course and term are in the host's offered-course list | `400 course_not_offered` | `server.ts` | `server.test.ts` "rejects an enrollment for a course/term not in the offered list" |
| R3 Message type is enabled on this Gateway | `400 msg_type_disabled` | `server.ts` | `server.test.ts` "enabled_msg_types — rejects an inquiry_request when not in the allowlist" |
| R4 Same `request_id` and message type already received | `409 duplicate_message` | `isDuplicateMessage` in `src/workflow/state.ts` | `server.test.ts` "rejects a duplicate enrollment_confirmation with 409"; `src/workflow/state.test.ts` |
| R5 An enrollment for the same student, course, term and sender is already active | `409 duplicate_enrollment` | `findActiveEnrollment` in `src/workflow/category.ts` | `server.test.ts` "同一 学生×コース×年度 の受講登録は request_id が違っても 409 duplicate_enrollment、取消後は再登録できる" |
| R8 The message this one answers exists and was exchanged with the sender | `400 no_matching_outgoing` | `hasMatchingOutgoing` in `state.ts` | `server.test.ts` "rejects a grade_report when no prior enrollment_confirmation exists", "rejects a grade_report signed by a partner other than the one the enrollment was sent to"; `state.test.ts` |
| R7 The transition is valid in the current state | `400 invalid_state_transition` | `isValidTransition` in `state.ts` | `server.test.ts` "(d) rejects enrollment_cancellation against a COMPLETED workflow"; `state.test.ts` |

Other parts of the design:

| Topic | Code | Tests |
|---|---|---|
| Message schemas | `src/messages/*.ts` | `src/messages/messages.test.ts` |
| JSON Schema export of the message schemas (generated, not normative) | `src/messages/json-schema.ts`, output `spec/schemas/messages.schema.json` | `src/messages/json-schema.test.ts` |
| Signing and verification, `jwks_uri` | `src/jws/sign.ts`, `src/jws/verify.ts` | `src/jws/jws.test.ts` |
| Workflow states (`INIT`, `INQUIRY_REJECTED`, `ENROLLED`, `COMPLETED`, `CANCELLED`) and transitions | `deriveWorkflowState`, `isValidTransition` in `src/workflow/state.ts` | `src/workflow/state.test.ts` |
| Cancellation: accepted while enrolled, rejected after the grade, rejected twice, rejected for an unknown workflow | `server.ts`, `state.ts` | `server.test.ts` cases (a) to (d) of `enrollment_cancellation` |
| Cancellation on the sending side: correlate each row to the enrollment already sent and reuse its `request_id` | `planCancellations` in `src/csv/adapters/sample-sis-cancellation.ts` | `src/csv/adapters/adapters.test.ts` "planCancellations" |
| Re-submitting a roster: rows already sent and not cancelled are skipped; cancelled ones can be sent again | `planEnrollmentSend` in `src/csv/adapters/sample-sis-enrollment.ts` | `adapters.test.ts` "送信済み(未取消)の重複は duplicate、取消済み・送信失敗分は send"; `src/ui/pilot-routes.test.ts` "同じ受講登録 CSV の再プレビューは全行 送信済みスキップ+送信ボタン無効" |
| Sending grades: course inference from the received enrollments, students outside the roster skipped, ungraded rows skipped | `src/csv/adapters/moodle-grades.ts` | `adapters.test.ts` "Moodle 評定アダプタ" |
| Mutual TLS between Gateways | `src/cli/start-gateway.ts`, `src/gateway/client.ts` | `server.test.ts` "Gateway end-to-end (mTLS)" |
| Metrics log without personal data | `src/audit/metrics.ts`, `src/cli/pilot-stats.ts` | `src/cli/pilot-stats.test.ts` |

## Repository layout

```
src/
  audit/       Append-only JSONL logs (audit trail, operations, metrics, downloads)
  cli/         Command-line entry points
  csv/         Generic CSV formats and row-to-message mapping
  csv/adapters Institution-format adapters (Sample SIS, Moodle)
  gateway/     HTTP server, client, configuration
  jws/         JWS signing and verification
  keys/        Key pairs, trust-list schema, certificates, thumbprints
  messages/    Message schemas
  ui/          Browser UI
  workflow/    State derivation, duplicate and correlation checks
spec/
  architecture.md       Design decisions
  messages.md           Message specification
  schemas/              JSON Schema generated from the message schemas
  invariants.md         Checks by message, direction and layer
  state-management.md   States, transitions, cancellation, recovery
  csv-formats.md        Generic CSV formats
  sample-sis-format.md  The fictional records-system format used by the adapters
  operations.md         Setting up a Gateway, partners, key rotation
examples/
  configs/       Sample Gateway configs (local and Docker variants)
  course-maps/   Sample course map and offered-course list
  csv/           Sample scenario CSVs
  payloads/      Decoded examples of each message
  trust-lists/   Sample trust lists
```

### Code size by part

Most of the code is the tooling that let staff run the pilot from CSV files and a browser. The protocol itself (message schemas, signing and verification, trust list, the receive and send paths, workflow state and the audit trail) is about one sixth of it.

| Part | Where | Lines |
|---|---|---:|
| Protocol and Gateway: message schemas, JWS signing and verification, trust list and keys, receive and send paths, workflow state, audit logs | `src/messages` (except `json-schema.ts`), `src/jws`, `src/keys`, `src/gateway`, `src/workflow` (except `category.ts`), `src/audit` | 2,377 |
| CSV integration with institutional systems: generic formats, Sample SIS and Moodle adapters | `src/csv` | 1,660 |
| Browser UI used to operate the pilot, including the dashboard's workflow categories | `src/ui`, `src/workflow/category.ts` | 6,667 |
| Command-line tools: setup, keys and certificates, CSV import and export, scenario generation, statistics, JSON Schema export | `src/cli`, `src/messages/json-schema.ts` | 3,718 |
| Package entry point | `src/index.ts` | 15 |
| Total | | 14,437 |

Counted with `wc -l` (comments and blank lines included) over `src/**/*.ts`, excluding tests. The tests are a further 5,950 lines in 21 files.

## License

Apache License 2.0. See [LICENSE](LICENSE).

## Citation

Please cite the paper above. See [CITATION.cff](CITATION.cff).
