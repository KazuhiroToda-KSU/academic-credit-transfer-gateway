# Layer 2 Message Specifications

This document specifies the four core messages and two auxiliary messages of the Layer 2 inter-institutional credit transfer workflow, the JWS envelope that carries them, the checks a receiving Gateway applies, and the per-workflow states.

The source of truth is the code: the Zod schemas in `src/messages/*.ts`, signing and verification in `src/jws/sign.ts` and `src/jws/verify.ts`, the receive handler in `src/gateway/server.ts`, and the state functions in `src/workflow/state.ts`. This document mirrors them for human readers. Decoded examples of each message are in [`examples/payloads/`](../examples/payloads/).

A JSON Schema (draft 2020-12) of the message payloads is in [`schemas/messages.schema.json`](schemas/messages.schema.json), for implementations in other languages. It is generated from the Zod schemas by `pnpm generate-json-schema` and is not a second source of truth: where the two differ, the Zod schemas apply. The JSON Schema leaves `additionalProperties` open, which accepts the same payloads as the Zod parsing described under [Verification](#verification), and expresses the `email` and `uuid` checks with the `format` keyword, which some validators do not enforce. The `uuid` check also carries a `pattern` equal to the one Zod uses. Tests in `src/messages/json-schema.test.ts` fail while the committed file differs from the generated one, and check with a JSON Schema validator (Ajv) that the payloads in `examples/payloads/` and a set of invalid payloads get the same result from both.

"The paper" below refers to K. Toda, M. Hori, T. Akiyama, "A VC-Aligned Backend Protocol for Inter-Institutional Credit Transfer", COMPSAC 2026 (SDIM Workshop).

Roles used throughout:

| Role | Meaning | Example identifier |
|---|---|---|
| home | The institution where the student is enrolled (University A in the examples). | `https://univ-a.example` |
| host | The institution that offers the course (University B in the examples). | `https://univ-b.example` |

## Envelope

Every message is a JSON object signed as a JWS in compact serialization (RFC 7515 §3.1). The JSON object is flat: the common header fields and the message-specific fields sit side by side in the JWS payload.

A message is delivered with `POST /messages` on the recipient Gateway, with content type `application/jose` and the compact JWS as the request body. Replies in the workflow (for example `inquiry_response` or `grade_report`) are separate POST requests in the opposite direction, not HTTP responses.

The signature attests attribution: this institution sent this content at this time. Correctness of the content (for example, whether a score is accurate) is the responsibility of the sending institution under the inter-institutional agreement, not of the protocol.

### Protected header

`src/jws/sign.ts` sets exactly three protected header parameters.

| Parameter | Value |
|---|---|
| `alg` | The `alg` of the sender's private JWK. Keys produced by `pnpm generate-keys` are ECDSA P-256 keys with `alg` = `ES256`, and `ES256` is the fallback when the JWK declares no `alg`. |
| `kid` | The `kid` of the sender's private JWK (for example `gw-2026-01`). Signing fails if the JWK has no `kid`. |
| `typ` | `JWT` |

The payload is the message object as is. The implementation adds no further registered claims (no `exp`, `nbf` or `jti`).

### Verification

`src/jws/verify.ts` verifies an incoming JWS against the receiver's own trust list (the list of institutions it has an agreement with).

1. Read `iss` from the not yet verified payload. A missing `iss` fails.
2. Look up `iss` in the trust list. An unknown `iss` fails.
3. Resolve that member's keys. If the member declares `jwks_uri`, the JWKS is fetched from that URL and cached per URL for five minutes. Otherwise the inline `jwks` is used.
4. Select candidate keys. If the protected header has a `kid`, only keys with that `kid` are candidates. If it has none, all of the member's keys are candidates. No candidate fails.
5. Verify the signature with each candidate in turn, allowing only that key's `alg` (`ES256` when the key declares none). The first success wins.
6. Validate the verified payload against the message schema.

The trust anchor is the trust list. `kid` only narrows the choice among keys the list already assigns to the sender.

`iat` must be a non-negative integer, but it is not compared with the receiver's clock. There is no maximum age and messages do not expire. Protection against retransmission comes from the duplicate checks described under [Receiver checks](#receiver-checks). The design discussion on expiry is in [`state-management.md`](state-management.md) §11.

### Unknown fields

The schemas are not strict. A field that the schema of that message type does not declare is dropped when the payload is parsed, so it is not part of the message object that the Gateway stores and processes. The original compact JWS is stored next to the parsed message in the audit trail. Rejecting messages that carry undeclared fields is not implemented.

## Common header

All five fields are required in every message.

| Field | Type | Description |
|---|---|---|
| `iss` | string, non-empty | Sender institution identifier. It must equal the `iss` of the sender's entry in the receiver's trust list. |
| `aud` | string, non-empty | Recipient institution identifier. The receiver accepts the message only if `aud` equals its own `iss`. A message signed for one institution therefore cannot be forwarded to another. |
| `iat` | integer, 0 or greater | Signing time in Unix epoch seconds (RFC 7519 `iat`). |
| `request_id` | UUID string | Workflow correlation ID. One workflow is one student taking one course. The sender of the first message of a workflow generates it, and every later message of that workflow carries the same value. |
| `msg_type` | enum | One of `inquiry_request`, `inquiry_response`, `enrollment_confirmation`, `grade_report`, `enrollment_cancellation`, `protocol_error`. |

## Workflow phases

| Phase | Step (Fig. 2 of the paper) | Messages |
|---|---|---|
| Phase 1: inquiry and enrollment | 3–5 | `inquiry_request` → `inquiry_response` → `enrollment_confirmation` |
| Phase 2: course period | 7 | Outside this protocol. `enrollment_cancellation` may be sent in this period. |
| Phase 3: grade reporting | 8 | `grade_report` |

A Gateway can be configured to accept a subset of the message types (`enabled_msg_types` in the Gateway config). The sample configs in `examples/configs/` run with `enrollment_confirmation`, `grade_report` and `enrollment_cancellation` only. In that configuration `enrollment_confirmation` is the first message of a workflow. A receiver also accepts an `enrollment_confirmation` whose `request_id` it has not seen before when the inquiry messages are enabled.

## 1. `inquiry_request` (home → host, Step 3)

Asks whether an applicant can be accepted for a course at the host institution.

This message carries no student identifier. The student is first identified to the host in `enrollment_confirmation`.

| Field | Required | Type | Description |
|---|---|---|---|
| `target_course_id` | yes | string, non-empty | Course identifier at the host institution. |
| `target_term` | yes | string, non-empty | Term identifier as defined by the agreement (the sample course map uses `2026`). |
| `prerequisites_completed` | no | array of non-empty strings | Course identifiers at the home institution that the applicant has already completed. The identifiers are in the home institution's vocabulary. Deciding whether they satisfy the prerequisites of `target_course_id` is up to the host. An omitted field is read as an empty array, and an empty array means there are no completions to report. |

## 2. `inquiry_response` (host → home, Step 4)

Carries the host's decision on an inquiry. It is sent as an independent POST to the home Gateway once the host has decided.

| Field | Required | Type | Description |
|---|---|---|---|
| `status` | yes | enum | `acceptable` or `not_acceptable`. |
| `reason` | no | string | Human-readable detail, typically given with `not_acceptable`. |

## 3. `enrollment_confirmation` (home → host, Step 5)

Registers a student for a course at the host institution. This is the first message that identifies the student.

| Field | Required | Type | Description |
|---|---|---|---|
| `student_shared_id` | yes | string, non-empty | The shared student identifier defined by the agreement. Which attribute it carries, and how pseudonymous it is, is decided per agreement. The examples use an ePPN-style value such as `u24k0001@univ-a.example`. |
| `target_course_id` | yes | string, non-empty | Course identifier at the host institution, as used by the host's LMS. |
| `target_term` | yes | string, non-empty | Term identifier. |
| `student_email` | no | string, email format | Contact email, for agreements that require it. |
| `student_display_name` | no | string, non-empty | Display name, for example `山田 太郎`. A sending Gateway includes it only when its config sets `send_student_name` to `true`. The default is `false`, in which case no student name is transmitted. Receivers treat it as display data. |

`student_shared_id`, `target_course_id` and `target_term` together form the correlation key of an enrollment. The receiver uses this key, scoped to the sending institution, to refuse a second active enrollment for the same student, course and term (see [Receiver checks](#receiver-checks)).

## 4. `grade_report` (host → home, Step 8)

Reports the result of the course as a raw score. The signed `grade_report` is the provenance evidence that a Credit VC issued later by the home institution can reference.

The message carries the raw score only. It has no fields for a pass or fail outcome, for a letter grade, for the number of credit units, or for an evaluation date. Converting the score and recognizing the course is done by the home institution under the agreement. The signing time `iat` records when the host attested the score.

| Field | Required | Type | Description |
|---|---|---|---|
| `score` | yes | number, 0 to 100 inclusive | Raw score awarded by the host institution. Decimals are allowed (for example `87.5`). |
| `target_course_id` | yes | string, non-empty | Course identifier at the host institution. |
| `target_term` | yes | string, non-empty | Term identifier. |
| `student_shared_id` | no | string, non-empty | The shared student identifier. When present, the grade can be attributed to a student without looking up the enrollment by `request_id`. The Moodle adapter always sets it. The generic grade CSV path does not. |
| `badge_name` | no | string | Badge name, when the host issues an Open Badge alongside. Carried as is. |
| `feedback` | no | string | Free-text feedback from the instructor. Carried as is. |
| `hash` | no | string | An implementation-defined hash value taken from the host's CSV. Carried as is and not interpreted. |

## Auxiliary: `enrollment_cancellation` (either direction)

Withdraws an enrollment before a grade is reported. Either the home or the host institution may send it. It carries the `request_id` of the workflow being cancelled, so the course and the student are not repeated.

| Field | Required | Type | Description |
|---|---|---|---|
| `reason` | yes | string, non-empty | Human-readable reason. |

A cancelled workflow is closed. Registering the same student for the same course again starts a new workflow with a new `request_id`.

## Auxiliary: `protocol_error`

Signals a protocol violation to the peer as a message.

| Field | Required | Type | Description |
|---|---|---|---|
| `error_code` | yes | enum | `invalid_signature`, `unknown_request_id`, `invalid_state_transition`, `unsupported_message` or `internal_error`. |
| `error_message` | no | string | Human-readable detail. |
| `related_request_id` | no | UUID string | The `request_id` of the offending message, if known. The `request_id` in the common header is generated by the side that raises the error. |

The schema defines this message and a receiver accepts it in any workflow state. The Gateway in this repository does not send it: it reports a rejected message in the HTTP response to the POST, as listed in the next section.

## Receiver checks

`POST /messages` in `src/gateway/server.ts` runs the following checks in this order. The first failing check ends processing: nothing is appended to the audit trail and the HTTP response carries the result. Error responses are JSON objects with an `error` member. The order numbers are the same as in [`state-management.md`](state-management.md) §3, and the last column gives the identifier of the check in [`invariants.md`](invariants.md).

| Order | Check | Applies to | Response | ID |
|---|---|---|---|---|
| 1 | Signature, trust list and schema (see [Verification](#verification)). | all | 400, `error` is a text message | R1 |
| 2 | `aud` equals the receiver's own `iss`. | all | 400 `aud_mismatch` | R2 |
| 3 | `target_course_id` and `target_term` appear in the receiver's list of offered courses. Runs only when the receiver has such a list configured. | `enrollment_confirmation` | 400 `course_not_offered` | R6 |
| 4 | `msg_type` is in `enabled_msg_types`. Runs only when that setting is present. | all | 400 `msg_type_disabled` | R3 |
| 5 | No message with the same `request_id` and `msg_type` has been received before. | all | 409 `duplicate_message` | R4 |
| 6 | No enrollment with the same `student_shared_id`, `target_course_id` and `target_term` from the same sender has been received, unless that enrollment has since been cancelled. The `request_id` is not part of the comparison. | `enrollment_confirmation` | 409 `duplicate_enrollment` | R5 |
| 7 | The workflow is known to the receiver and was exchanged with the sender (the verified `iss`). `inquiry_response` requires that the receiver sent an `inquiry_request` with this `request_id` to the sender. `grade_report` requires that the receiver sent an `enrollment_confirmation` with this `request_id` to the sender. `enrollment_cancellation` requires an earlier audit entry with this `request_id` that the receiver sent to the sender or received from it. "Sent to" is the `aud` of the sent message. | `inquiry_response`, `grade_report`, `enrollment_cancellation` | 400 `no_matching_outgoing` | R8 |
| 8 | The message is allowed in the current state of the workflow (see [States and transitions](#states-and-transitions)). | all | 400 `invalid_state_transition` | R7 |

A request with an empty body is refused with 400 before check 1. A message that passes all checks is appended to the audit trail and answered with 200 and `{ "ok": true, "request_id": ..., "msg_type": ... }`. The response carries no student data; the receiver's local student ID for the workflow stays in its own audit trail (`local_context`). An unexpected failure inside the handler is answered with 500.

[`invariants.md`](invariants.md) lists the same checks next to the checks made on the sending side. [`state-management.md`](state-management.md) explains the design behind each check.

## States and transitions

A Gateway does not store a state per workflow. `deriveWorkflowState` in `src/workflow/state.ts` derives it by reading, in order, the audit trail entries that carry the `request_id`, both sent and received. Both institutions use the same function on their own audit trail.

There are five states.

| State | Entered when the audit trail contains | Terminal |
|---|---|---|
| `INIT` | No entry that changes the state. This is the state of a new `request_id`, and it does not change on `inquiry_request` or on an `inquiry_response` with `status` = `acceptable`. | no |
| `INQUIRY_REJECTED` | An `inquiry_response` with `status` = `not_acceptable`. | yes |
| `ENROLLED` | An `enrollment_confirmation`. | no |
| `COMPLETED` | A `grade_report`. | yes |
| `CANCELLED` | An `enrollment_cancellation`. | yes |

```
        enrollment_confirmation            grade_report
 INIT ───────────────────────────► ENROLLED ───────────────► COMPLETED
  │ │                                 │
  │ │  enrollment_cancellation        │  enrollment_cancellation
  │ └─────────────────────────────────┴────────────────────► CANCELLED
  │
  │  inquiry_response (status = not_acceptable)
  └────────────────────────────────────────────────────────► INQUIRY_REJECTED
```

`isValidTransition` decides whether an incoming message is allowed in the current state (check 8 above).

| Incoming `msg_type` | Allowed in state | State afterwards |
|---|---|---|
| `inquiry_request` | `INIT` | `INIT` |
| `inquiry_response` | `INIT`, `INQUIRY_REJECTED` | `INIT` when `acceptable`, `INQUIRY_REJECTED` when `not_acceptable` |
| `enrollment_confirmation` | `INIT` | `ENROLLED` |
| `grade_report` | `ENROLLED` | `COMPLETED` |
| `enrollment_cancellation` | `INIT`, `ENROLLED` | `CANCELLED` |
| `protocol_error` | any | unchanged |

Consequences of this table:

- An `enrollment_confirmation` is refused once the inquiry for the same `request_id` was answered with `not_acceptable`.
- A `grade_report` is refused for a workflow that was cancelled, and an `enrollment_cancellation` is refused for a workflow that already has a grade.
- An `enrollment_confirmation` that arrives before the `inquiry_response` of the same workflow moves the workflow to `ENROLLED`, and the later `inquiry_response` is then refused. The generic CSV import therefore holds back an enrollment whose inquiry has not been answered yet (see [`csv-formats.md`](csv-formats.md) §3 and [`state-management.md`](state-management.md) §3.5).

The dashboard uses a second, role-aware classification of workflows (`src/workflow/category.ts`) to show which side has to act next. It is a display aid and plays no part in accepting or refusing messages. It is described in [`state-management.md`](state-management.md) §2.2.
