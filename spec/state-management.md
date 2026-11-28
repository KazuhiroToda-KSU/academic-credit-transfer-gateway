# State Management & Cancellation Design

This document covers, in one place, state transitions on message receipt,
cancellation handling, observation queries and reset behavior. The
implementation is spread across `src/workflow/state.ts`, `src/workflow/category.ts`,
`src/gateway/server.ts` and `src/audit/jsonl.ts`. This document explains them
together. Where it differs from the code, the code applies.

The home institution (where the student is enrolled) is written as home, and
the host institution (which offers the course) as host. The list of checks is
in `spec/invariants.md`, and the message definitions are in `spec/messages.md`.

---

## 1. Design principles

### 1.1 Single source of truth: append-only audit JSONL

Each Gateway holds **only `audit.jsonl` (append-only) as persistent state**.
There is no separate state file, DB or cache. State is defined as a
deterministic function that replays the audit trail.

Consequences:

- The only operation that destroys state is a physical truncation of the audit trail (test reset, §7)
- State checks can be expressed with `filter` + `find` over the audit trail
- **When a Gateway restarts, its state is fully restored from the audit trail**
- The same audit trail always yields the same state (idempotent)

### 1.2 Reversal-entry pattern

As with a reversal entry in accounting, **editing or deleting existing entries
is prohibited**. A "cancellation of X" is expressed by **adding** a separate
signed message.

Example (audit trail on the home side):

```
audit.jsonl:
  [t0]  outgoing  enrollment_confirmation   request_id=R1   (u24k0001@univ-a.example / COURSE-101 / 2026)
  [t1]  outgoing  enrollment_cancellation   request_id=R1   (reason: 学生本人の申し出, the student's own request)
                                                ↑ here the history is "appended to", not "overwritten"
  [t2]  outgoing  enrollment_confirmation   request_id=R2   (re-enrollment of the same student, course and term)
```

On replay:

- t0: state of R1 = ENROLLED
- t1: state of R1 = CANCELLED  ← final state of R1
- t2: state of R2 = ENROLLED. A cancelled enrollment is excluded from the
  duplicate check, so the same student, course and term can be enrolled again
  with a new `request_id` (check 6 in §3)

Benefits:

- The full history remains in the audit log, so later investigation is possible (who, when, why)
- The cancellation message itself is JWS-signed, so attribution (who
  cancelled) is cryptographically guaranteed
- Checking "whether it was cancelled later" also takes a single replay

---

## 2. Two-level status structure

The implementation has **two independent status classifications**. Their roles
differ, so both exist side by side.

### 2.1 Protocol-level state machine (`workflow/state.ts`)

**Purpose**: deciding whether a received wire message may be appended to the
audit trail (the receive gate).

**States**:

```
INIT → ENROLLED → COMPLETED
  ↓        ↓
  CANCELLED ←(enrollment_cancellation)
  ↓
  INQUIRY_REJECTED  (inquiry_response status=not_acceptable)
```

The state is determined by reading the audit entries of that `request_id` in
order (`deriveWorkflowState`). Sent and received messages are not distinguished.

| State              | Entered when                                         | Terminal? |
|--------------------|------------------------------------------------------|-------|
| `INIT`             | None of the four below applies (including a new request_id and the stage where only inquiry messages have been exchanged) | No    |
| `INQUIRY_REJECTED` | `inquiry_response status=not_acceptable` is in the audit trail | Yes   |
| `ENROLLED`         | `enrollment_confirmation` is in the audit trail      | No    |
| `COMPLETED`        | `grade_report` is in the audit trail                 | Yes   |
| `CANCELLED`        | `enrollment_cancellation` is in the audit trail      | Yes   |

**Transition rules** (`isValidTransition`):

| Received msg_type         | Allowed current state               |
|---------------------------|-------------------------------------|
| `inquiry_request`         | INIT only                           |
| `inquiry_response`        | INIT or INQUIRY_REJECTED            |
| `enrollment_confirmation` | INIT only                           |
| `grade_report`            | ENROLLED only                       |
| `enrollment_cancellation` | INIT or ENROLLED                    |
| `protocol_error`          | All states                          |

**Symmetry**: home and host use the same state machine. The same audit trail
yields the same state. The difference in role (sender / receiver) is handled by
the next-stage table (§2.2).

### 2.2 Operational stage classification (`workflow/category.ts`)

**Purpose**: a classification **per role**, used by the dashboard and the
workflow page to show "who has to do what next". It is not used to decide
whether to accept a message.

| Stage                | Meaning                                                | Role         |
|----------------------|--------------------------------------------------------|--------------|
| `inquiry_pending`    | Inquiry sent, waiting for the response                 | home         |
| `inquiry_to_reply`   | Inquiry received, response not sent                    | host         |
| `enroll_to_send`     | Inquiry response acceptable received, enrollment not sent | home      |
| `enroll_to_receive`  | Inquiry response acceptable sent, enrollment not received | host      |
| `grade_pending`      | Enrollment sent, grade report not received             | home         |
| `grade_to_send`      | Enrollment received, grade report not sent             | host         |
| `completed`          | Grade report exchange complete                         | both         |
| `cancelled`          | Ended by enrollment cancellation                       | both         |
| `rejected`           | Ended by inquiry response not_acceptable               | both         |

**Determination**: `computeStage(request_id, audit, iss)` determines the role
with `detectRole` and derives the stage from the combination of msg_types
present in the audit trail. The role is determined from the direction (outgoing
or incoming) of the inquiry, enrollment, inquiry response and grade report.
`enrollment_cancellation` can be sent from either side, so it is not used to
determine the role.

### 2.3 Relationship between the two layers

| WorkflowState     | Corresponding Stage (home view / host view)        |
|-------------------|----------------------------------------------------|
| INIT              | inquiry_pending / inquiry_to_reply / enroll_to_send / enroll_to_receive |
| INQUIRY_REJECTED  | rejected / rejected                                |
| ENROLLED          | grade_pending / grade_to_send                     |
| COMPLETED         | completed / completed                              |
| CANCELLED         | cancelled / cancelled (§5.3)                       |

The state machine is the protocol layer, and the stage is the UI / operations
layer. They are independent derived functions, each computed from the same
audit trail.

---

## 3. Preconditions on message receipt

The `POST /messages` handler (`gateway/server.ts`) runs the following checks
from top to bottom. Processing ends at the first check that fails: nothing is
appended to the audit trail and an HTTP error is returned. Only a message that
passes all checks is appended to the audit trail, and 200 is returned. The
receiver table in `spec/invariants.md` lists the same checks.

| # | Check | Applies to | Response on failure |
|---|---|---|---|
| 1 | JWS signature and schema verification (`verifyMessage`) | All types | 400 (`error` is a text message) |
| 2 | Recipient match (`aud` equals the receiver's own `iss`) | All types | 400 `aud_mismatch` |
| 3 | Offered-course match (only on Gateways with `offered_courses_path` set) | `enrollment_confirmation` | 400 `course_not_offered` |
| 4 | Message type allowed (only on Gateways with `enabled_msg_types` set) | All types | 400 `msg_type_disabled` |
| 5 | Re-receipt of the same message (`isDuplicateMessage`) | All types | 409 `duplicate_message` |
| 6 | Duplicate enrollment (`findActiveEnrollment`) | `enrollment_confirmation` | 409 `duplicate_enrollment` |
| 7 | Existence of the corresponding earlier message (`hasMatchingOutgoing`) | `inquiry_response`, `grade_report`, `enrollment_cancellation` | 400 `no_matching_outgoing` |
| 8 | State transition (`isValidTransition`) | All types | 400 `invalid_state_transition` |
| 9 | Resolving the local context and appending to the audit trail | All types | 200 |

A request with an empty body is refused with 400 before check 1. An unexpected
failure inside the handler returns 500. On a Gateway with mTLS enabled, the
client certificate is verified in the TLS handshake before these checks
(`spec/architecture.md` §3.4).

### Check 1: JWS signature verification (`verifyMessage`)

The `iss` of the payload is looked up in the trust list (agreement list), and
the signature is verified with that institution's public key. The payload is
then validated with the zod schema. If `iss` is not in the trust list
(`unknown iss`), if no key is found, if the signature does not match, or if the
payload does not match the schema, 400 is returned in each case. `aud` is a
required field in all messages, so a message without `aud` is refused at this
stage.

### Check 2: Recipient match (`aud`)

If the signed `aud` does not equal the receiver's own `iss`, the result is 400
`aud_mismatch`. A message signed for another institution is not accepted, even
if its signature is valid. mTLS authenticates the connection peer, but it
cannot prevent a received message from being forwarded to a third institution,
so the recipient is included in what is signed and is checked here.

### Check 3: Offered-course match

If the host Gateway has an offered-course list (`offered_courses_path`)
configured and the `(target_course_id, target_term)` of a received
`enrollment_confirmation` is not in the list, the result is 400
`course_not_offered`. This check detects errors in the home side's course map
at the time of receipt. A Gateway without the list configured does not run
this check.

### Check 4: Message type allowed (`enabled_msg_types`)

A Gateway with `enabled_msg_types` set refuses messages of types not in the
list with 400 `msg_type_disabled`. The bundled sample configs limit it to three
types: `enrollment_confirmation` / `grade_report` / `enrollment_cancellation`.
Without the setting, all types are accepted. `protocol_error` cannot be
specified in `enabled_msg_types`, so a Gateway with this setting also refuses
`protocol_error`.

### Check 5: Duplicate detection (`isDuplicateMessage`)

If the triple `(request_id, msg_type, "incoming")` is already in the audit
trail, the result is 409 `duplicate_message`. The payload contents are not
compared (both a resend and a modified resend are rejected with 409).

> **Operational rule**: 409 `duplicate_message` means that the receiver has
> already recorded a message with that `request_id` and `msg_type`. The sender
> checks its own audit trail. If it was a resend, nothing needs to be done.
> Known entries returning 409 during an audit resend (§7.4) are also due to
> this check.

### Check 6: Duplicate enrollment (`findActiveEnrollment`)

If an enrollment from the same sender with the same
`(student_shared_id, target_course_id, target_term)` as the received
`enrollment_confirmation` has already been received and has not been
cancelled, the result is 409 `duplicate_enrollment`. `request_id` is not
compared.

- Check 5 can detect only a resend with the same `request_id`. An enrollment is
  a message that starts a workflow and can carry a new `request_id` each time
  it is sent, so a separate check by correlation key is in place
- Cancelled enrollments are excluded. Re-enrolling after a cancellation is a
  legitimate operation
- Check 5 runs first, so a resend of the same JWS results in
  `duplicate_message`, not `duplicate_enrollment`

### Check 7: Matching outgoing verification (`hasMatchingOutgoing`)

Responses and cancellations require the corresponding workflow in the
receiver's own audit trail:

| Received msg_type         | Required audit entry                |
|---------------------------|-------------------------------------|
| `inquiry_response`        | An outgoing `inquiry_request` with the same request_id, sent to the sender |
| `grade_report`            | An outgoing `enrollment_confirmation` with the same request_id, sent to the sender |
| `enrollment_cancellation` | An entry with the same request_id that was sent to or received from the sender (of any type) |
| `inquiry_request`         | Not required (first message of the workflow) |
| `enrollment_confirmation` | Not required (enrollment without an inquiry is allowed) |
| `protocol_error`          | Not required                        |

Failure → 400 `no_matching_outgoing`. This rejects fake responses to a
request_id we did not send an inquiry for, fake grades for a request_id we did
not enroll, and cancellations for an unknown request_id (replay / misdelivery
defense). "Sent to the sender" is determined by the `aud` of the sent message.
With three or more institutions, this also rejects a partner institution
responding to a workflow with another institution.

### Check 8: State transition verification (`isValidTransition`)

As in the transition table of §2.1. Failure → 400 `invalid_state_transition`.

### Check 9: Local context resolution + audit append

`resolveLocalContextForIncoming` determines the Gateway-internal student ID
recorded in the audit trail (`local_context.学生ID`) in the following order.

1. If an outgoing entry with the same request_id has `local_context.学生ID`,
   that local_context is reused (when home receives: carries over its own
   student number)
2. If an incoming entry with the same request_id has `local_context.学生ID`,
   that local_context is reused (when host receives a later message of the same
   workflow)
3. If neither exists and the message has `student_shared_id`, its local part
   (before `@`) is used as the student ID. This does not depend on the order of
   receipt
4. If none of these applies (when host first receives an `inquiry_request`
   without `student_shared_id`), a temporary student ID is assigned as
   `temp_student_id_prefix` + a sequence number

Finally, the message is appended to the audit trail. There is no mutual
exclusion between the checks (reading the audit trail) and the append (§8).

---

## 3.5 Sending-side pre-checks (order preservation)

The preconditions of §3 are the receiver's line of defense. The sending side
(`csv-import` / UI), in turn, runs symmetric pre-checks and is responsible for
**keeping a workflow it started in order**. The list of sending-side checks is
in `spec/invariants.md`.

On the generic CSV path (`pnpm csv-import enrollment` and the generic CSV in
the UI), the state of the earlier inquiry is checked before sending
`enrollment_confirmation`:

| State of the earlier inquiry (`findPriorInquiry` return value) | Action | Rationale |
|---|---|---|
| `acceptable` response received | **Send** (reusing the existing `request_id`) | Normal case |
| `not_acceptable` response received | **SKIP** | §4.2 `rejected` is terminal; the receiver also returns 400 for `INQUIRY_REJECTED` |
| No response received (`no_response`) | **SKIP** | ⚠ If the sender jumps ahead in the middle of an inquiry workflow it started, the receiver's state advances to `ENROLLED`, and the `inquiry_response` (acceptable) that arrives later is **rejected by check 8 of §3 as `invalid_state_transition`**. Waiting until the response arrives and re-uploading the enrollment CSV gives a natural retry |
| No earlier inquiry (`not_found`) | **Send with a new `request_id`** | Enrollment without an inquiry (§9 O-1) |

> **Design symmetry**: "started an inquiry" = "committed to the workflow
> inquiry → response → enrollment". Jumping ahead midway is a sender-side
> mistake. The receiver keeps protocol-level consistency by rejecting a late
> `inquiry_response`, and the sender keeps the mistake from happening in the
> first place by skipping. Only when both implement the same policy is the
> protocol order-safe.

Duplicate enrollments are checked before sending on every sending path. For an
enrollment that follows an inquiry, the check is whether the same `request_id`
has already been sent (`hasPriorOutgoing`). For an enrollment without an
inquiry and on the university-specific adapter path (`planEnrollmentSend`), the
check is whether an enrollment with the same correlation key has been sent and
not cancelled (`findActiveEnrollment`). Matching rows are skipped without
sending. Even if a row passes the sender's check, the receiver checks the same
conditions with checks 5 and 6 of §3.

---

## 4. Termination conditions (end states)

There are three terminal states.

### 4.1 `completed`

`grade_report` has been exchanged. Normal completion.

### 4.2 `rejected`

`inquiry_response status=not_acceptable` was received and no
`enrollment_confirmation` follows. A **"gave up" terminal state**.

Details:

- If an `enrollment_confirmation` is attempted after rejected, `findPriorInquiry`
  on the home side detects `not_acceptable`, and the send is refused at the CSV
  row level (`受講登録できません`, "cannot enroll")
- If the host receives an `enrollment_confirmation` after rejected, the state
  machine does not accept it from INQUIRY_REJECTED, and the result is 400

### 4.3 `cancelled`

`enrollment_cancellation` has been exchanged. Details in §5.

### 4.4 Non-terminal quasi-permanent state (abandoned)

This refers to a workflow whose **progress has stopped** without an explicit
terminal message. In the state machine it remains `INIT` or `ENROLLED`, and in
the stage classification it stays at one of `inquiry_pending` /
`inquiry_to_reply` / `enroll_to_receive` / `grade_pending` / `grade_to_send`.

Detection: a workflow whose latest audit ts has not been updated for
`STUCK_THRESHOLD_SECONDS = 3 * 24 * 3600` (3 days) or more gets the `stuck`
flag (`buildWorkflowDetail`). This covers workflows whose stage is not
terminal, and workflows whose stage is terminal but whose received message has
not yet been downloaded as CSV. The latter are covered only when the function
is called with the download history (the dashboard and the workflow page).

> **Important**: stuck is only an **observation**. It does not change the state
> or send notifications automatically. The operator decides whether to send an
> `enrollment_cancellation` or to send a reminder again.

---

## 5. Cancellation handling (reversal-entry pattern)

### 5.1 Design policy

- **No data rewriting**: existing audit entries are not touched
- **Cancellation is expressed by a new signed message**: `enrollment_cancellation`
  (existing), and, if needed in the future, `grade_correction` and similar
  (§5.4) are added
- **The reason (`reason`) is required in the payload**: "why it was cancelled"
  can be traced later
- **Sender attribution is guaranteed by the JWS signature**: it can be sent
  from either home or host

### 5.2 Operational scenarios for `enrollment_cancellation`

The current implementation allows only the transitions `INIT → CANCELLED` and
`ENROLLED → CANCELLED`. By scenario:

#### A. Cancellation before enrollment (INIT → CANCELLED)

**Examples**:

- Home-initiated: the student withdraws the application ("I will not take it after all")
- Host-initiated: "The course has been closed", "A place disappeared after the enrollment cap was finalized"

**Operation**:

- The side that sends `enrollment_cancellation` fills in `reason`
- It is also appended to the receiver's audit trail, and the request_id is in
  the CANCELLED state
- Subsequent `enrollment_confirmation` / `grade_report` are rejected by the
  state-transition check

A host withdrawing its acceptance after sending an inquiry response
(acceptable) can also be expressed as a host-initiated INIT → CANCELLED. There
is no dedicated message for retracting the inquiry response itself (§9 O-7).

#### B. Cancellation after enrollment, before the grade (ENROLLED → CANCELLED)

**Examples**:

- The student leaves partway through the course
- The course is closed (operational change after the course started)
- An error in the course registration procedure is discovered afterwards

**Operation**:

- Same as A, except that the state goes ENROLLED → CANCELLED
- **Handling of partial grades**: an operation that reports the grades up to
  that point after a cancellation cannot be handled by the current
  implementation. CANCELLED is terminal, and a `grade_report` after the
  cancellation is refused with `invalid_state_transition`. The `grade_report`
  schema also has no field such as `remarks` for recording the circumstances.
  Handling it requires a design decision: either relax the precondition of
  `grade_report` or add a new message for partial grades (§9 O-2)

#### C. Cancellation after completion is not supported

**Current state**: there is no `COMPLETED → CANCELLED` transition. Treating a
grade report as "never happened" after it has been exchanged requires a
separate mechanism such as `grade_correction` (not implemented). The sending
side of the university-specific adapter (`planCancellations`) also does not
send a cancellation for a workflow whose grade is finalized, and marks it as
`成績確定済み(取消不可)` (grade finalized, cannot be cancelled).

### 5.3 Stage classification of the CANCELLED state

Stage `cancelled` is defined in `WorkflowStage` / `STAGE_LABEL`, and
`computeStage` checks for `enrollment_cancellation` first, with the highest
priority.

| Role | Stage shown after CANCELLED |
|------|---------------------------|
| home | `cancelled`               |
| host | `cancelled`               |

It is also shown in the dashboard's workflow statistics, the filter pills on
the workflow page, and the stage badge. It is treated as terminal
(`STAGE_IS_TERMINAL`).

> **Note**: `computeStage` gives cancellation priority over grade. This follows
> the judgment that, even in the inconsistent state where "an
> `enrollment_cancellation` arrived after `grade_report`" (which cannot occur
> through the state machine because the transition is refused, but can occur
> through direct editing of the audit file and the like), it is safer to treat
> the final intent as cancel.

### 5.4 Grade correction (future work)

Cancellation and reissue when a grade error is discovered afterwards are not
implemented. Design proposal:

- New msg_type `grade_correction` (or allowing an existing `grade_report` to be
  overwritten)
- Following the reversal-entry pattern, keep the erroneous `grade_report` and
  append the corrected version
- On replay, adopt the latest grade

### 5.5 Significance of the reversal-entry pattern

To invalidate an issued credential, it is common to provide a separate
revocation mechanism such as a status list. This protocol handles the messages
of the procedure that comes before a credential is issued, and keeps a
cancellation in the audit trail as one of those messages. This gives the
following properties at the same time.

- Accountability for when, who and why a cancellation was made
- Determinism: replaying always restores the current state
- Each entry holds its JWS, so the recorded content can be re-verified by its
  signature (the audit viewer re-verifies the signature of each entry)

---

## 6. State observation (derived queries)

Derived queries used by the UI dashboard and the CSV hub page:

| Function                    | Input                           | Output                             | Use                        |
|-----------------------------|---------------------------------|------------------------------------|----------------------------|
| `deriveWorkflowState`       | audit, request_id              | WorkflowState                      | Receive gate               |
| `computeStage`              | request_id, audit, iss         | { stage, role, expected_next, action_needed_here } | Workflow page |
| `buildWorkflowDetail`       | request_id, audit, iss, now, downloadedKeys? | stage plus entries, last_activity_ts, stuck | Workflow page, stall detection (§4.4) |
| `buildWorkflowSummary`      | audit                          | { in_progress, completed, cancelled, rejected } | Top of the dashboard |
| `buildMessageStats`         | audit, downloadedKeys          | per-msg-type counts                | Middle of the dashboard    |
| `findPriorInquiry`          | audit, student ID, course ID, term, peerIss? | { found / not_found, request_id, inquiry_status: acceptable / not_acceptable / no_response } | Pre-check before sending an enrollment. With multiple hosts, `peerIss` is passed for per-peer scoping of `(student ID, course, term)`. Rows with `no_response` are **SKIP**ped (prevents jumping ahead) / `not_acceptable` is also SKIPped / `not_found` is an enrollment without an inquiry / only `acceptable` is sent normally |
| `findActiveEnrollment`      | audit, direction, common student ID, course ID, term, peerIss? | The entry of an enrollment that has not been cancelled, or null | Duplicate enrollment check. `incoming` is for the receiver (check 6 of §3), `outgoing` for the sender's pre-check |
| `findPriorEnrollment`       | audit, student ID, course ID, term, peerIss? | { found / not_found, request_id, cancelled } | Looks up the corresponding enrollment before sending a cancellation or a grade on the generic CSV path |

**All of them are pure functions that take the audit trail as an argument**.
The server keeps no internal cache (it replays the audit trail each time). As
a result:

- Every observation can be "reproduced from the audit trail at any time" (reproducibility)
- No inconsistency with a separate store can arise (single source of truth)
- The performance cost is linear in the number of audit entries, but at PoC
  scale (a few thousand entries or fewer) it is not a problem

Records of failed sends (outgoing entries whose `local_context` has `_failed`
or `_exception`) are excluded from `findPriorInquiry`, `findActiveEnrollment`
and `findPriorEnrollment` (`isFailedAttempt`).

If the audit trail grows to tens of thousands of entries or more in the future,
combining checkpoint snapshots (`audit_2026Q1.snapshot.json` etc.) with
differential replay will be considered (§9 O-4).

---

## 7. Scope of reset and restart

### 7.1 Reset button (`POST /ui/admin/reset`)

A test feature for starting a trial run over. It is not to be used in
production.

| Deleted                   | Kept                      |
|---------------------------|---------------------------|
| `audit.jsonl`             | `keys/` (keys)            |
| `downloads.jsonl`         | Gateway configuration (config json) |
| Operations log (`operations.jsonl`) | Trust list      |
|                           | Metrics log (`metrics.jsonl`) |

**Derived effects**:

- All workflows disappear (the state machine sees nothing)
- The history that the duplicate checks look at is gone (checks 5 and 6 of §3)
- The temporary student ID sequence restarts from `T-001` (`nextTempStudentId`.
  Used only by workflows that start with a message without `student_shared_id`)
- The `local_context` history disappears (the home's real student ID ↔ request_id mapping)
- The CSV download history disappears
- The operations log is emptied, and a single line recording that the reset
  was run is written

### 7.2 Gateway restart (no reset)

- The audit trail is persisted on disk, so the state is fully restored
- The sequence (`T-NNN`) is also re-derived from the audit trail
- In-progress workflows (INIT / ENROLLED) can also continue

### 7.3 Risk of resetting only one side

The two Gateways do not share an audit trail (each holds only its own outgoing
and incoming entries), so resetting only one side causes inconsistency:

- After only A (home) is reset, B sends a `grade_report` or
  `inquiry_response` for an earlier workflow
  → 400 `no_matching_outgoing` from A's `hasMatchingOutgoing`
- After only B (host) is reset, A sends an `enrollment_cancellation` for an
  earlier workflow
  → B does not know that `request_id`, so 400 `no_matching_outgoing`
- After only B is reset, A's sending-side pre-check judges the enrollment as
  "already sent", so the same enrollment cannot be resent from CSV. To restore
  the enrollment to B, use `audit-replay` in §7.4

**Operational guide**: when resetting during testing, reset both sides at the
same time. The dashboard has no warning about resetting only one side (§9 O-5).

### 7.4 Disaster recovery (partial reset / disk failure)

In production operation, an accident in which one Gateway's audit trail is
lost can occur (disk failure, accidental deletion, security incident, etc.). As
a means of recovery, the **`audit-replay` CLI** is provided (it can also be run
from the dashboard).

```
pnpm audit-replay <gateway-config.json> [--peer <iss>] [--since <epoch>] [--dry-run]
```

Behavior:

- Extracts all outgoing entries from its own audit trail and re-POSTs their
  JWS to the partner Gateway in audit order. Records of failed sends
  (`_failed` / `_exception`) are not resent
- The JWS is immutable, so signature verification passes
- The partner runs the same checks as for a normal receipt (§3). Known entries
  are **absorbed with 409** by `isDuplicateMessage` (harmless). Unknown entries
  are added to the audit trail as new incoming entries

Example recovery scenario (only B, the host, lost its audit trail):

1. Restore B Gateway's audit.jsonl from a backup, or start from an empty
   state
2. On A, run `pnpm audit-replay examples/configs/univ-a.example.json`
   → A's outgoing entries (inquiry_request, enrollment_confirmation,
   enrollment_cancellation) are re-injected into B
3. B's outgoing entries (inquiry_response, grade_report, etc.) were lost
   together with B's audit trail and are not restored by replay. They remain
   on A as received entries

**Recoverable scope**:

- ✓ Types that do not require an earlier message (`inquiry_request`,
  `enrollment_confirmation`) are rebuilt as incoming entries by replaying the
  partner's outgoing entries. `enrollment_cancellation` is accepted if the
  enrollment with the same `request_id` has been rebuilt first
- ✗ `inquiry_response` and `grade_report` require that the receiver has in its
  audit trail the earlier message it sent itself (outgoing `inquiry_request` /
  `enrollment_confirmation`) (check 7 of §3). If the home side loses its audit
  trail, these are refused with 400 `no_matching_outgoing` even when replayed
  from the host
- ✗ A Gateway's own **outgoing** entries are lost when its own audit trail is
  lost. `audit-replay` resends only outgoing entries, so the partner's replay
  does not restore them

**Practical implications**:

- What replay alone can restore is the record of received messages that the
  host side lost. Loss of the home side's audit trail cannot be recovered by
  replay, so audit trail backups are a prerequisite
- If B (host) loses its outgoing entries, A has recorded B's sent messages as
  received, so the workflow as a whole can move forward. If B resends the same
  grade, A returns 409 `duplicate_message`
- When B's student IDs are rebuilt from messages that carry
  `student_shared_id`, they are determined from the local part of the common
  student ID and are therefore the same as before. The temporary student IDs of
  workflows that start with an inquiry (`inquiry_request`) are sequence numbers
  in order of receipt, so **there is no guarantee that they get the same
  numbers as before**

**Design that depends on the immutability of JWS signatures**: a replayed JWS
carries the original signature, iss and iat as they are, so attribution is
preserved after re-injection. This is an extension of the same
"append-only + signature" foundation as the reversal-entry pattern (§1.2).

---

## 8. Concurrency assumptions

### 8.1 Single-process assumption

- 1 institution, 1 Gateway, 1 process
- Each append to the audit trail writes one entry as one line with
  `appendFile` (`src/audit/jsonl.ts`)
- The receive handler reads the audit trail, runs the checks, and then
  appends. There is no mutual exclusion in between. If the same message
  arrives concurrently at a very short interval, both may pass the checks

### 8.2 Operation outside the assumptions

- multi-instance (multiple processes writing the same audit trail) → risk of
  corrupted lines from conflicting writes. **Prohibited**
- replication to another host → as long as the audit trail is kept
  append-only, a read-only replica is not a problem, but writes are
  concentrated in one place

### 8.3 Concurrent CSV uploads

- Within a single upload, rows are processed in order
- There is no mechanism that serializes simultaneous uploads by multiple
  operators. If the same CSV is sent at the same time, both may pass the
  sending-side pre-check. In that case too, the receiver runs checks 5 and 6
  of §3
- Rows for different students or courses are independent workflows, so they
  do not affect each other

---

## 9. Open Issues

Items that are undecided or left as future work.

| ID  | Item                                                  | Status              | Reference                       |
|-----|-------------------------------------------------------|---------------------|---------------------------------|
| O-1 | Whether to allow or refuse an enrollment without an inquiry | Currently allowed. The receiver has no condition on an earlier message | check 7 of §3, §3.5 |
| O-2 | Transition specification for ENROLLED → CANCELLED → partial grade | Not designed | §5.2 B                          |
| O-3 | Adding grade correction (`grade_correction`)          | future work          | §5.4                            |
| O-4 | Audit checkpoint snapshot + differential replay       | future (beyond tens of thousands of entries) | §6     |
| O-5 | UI warning for a one-side reset                       | Not implemented      | §7.3                            |
| O-6 | JWS re-verification on CSV export                     | Not implemented. Export uses the `message` already recorded in the audit trail. Only the audit viewer re-verifies signatures | §5.5 |
| O-7 | Retracting `inquiry_response` (changing an acceptance response) | No dedicated type designed. A host-initiated `enrollment_cancellation` can be used instead | §5.2 A |
| O-8 | Message / workflow expiry (`exp`)                     | Not implemented      | §11                             |

---

## 10. Cancellation CSV layer

### Current state

There are two paths for sending the cancellation message
`enrollment_cancellation` (`src/messages/enrollment-cancellation.ts`, whose
only message-specific field is `reason`) from CSV.

Generic CSV (`src/csv/enrollment-cancellation.ts`):

- Handled by `pnpm csv-import enrollment-cancellation` / `pnpm csv-export enrollment-cancellation`
  and by the generic CSV in the UI (`src/ui/csv-page.ts`)
- Bidirectionally symmetric (either home or host can issue it by CSV upload)
- Double-cancellation detection (not allowed for a request_id that already has an `enrollment_cancellation`)
- Rows without a corresponding enrollment are not sent (`findPriorEnrollment`).
  The receiver also refuses a cancellation for an unknown request_id
  (`hasMatchingOutgoing`)

University-specific adapter (`src/csv/adapters/sample-sis-cancellation.ts`):

- Imports the home side's list of course registration cancellations
  (`student_no, course_key, reason`) with `pnpm pilot-csv cancel` or from the
  UI. For the format, see `spec/sample-sis-format.md`
- Matches each row to a sent enrollment by (common student ID, course, term)
  and sends with the same `request_id` (`planCancellations`)
- Rows whose `course_key` is not in the course map, rows without a
  corresponding enrollment, rows already cancelled and rows whose grade is
  finalized are not sent
- Samples are in `examples/csv/scenarios/sample-sis/scenario-c-cancel/`

### Cancellation types and implementation status

| Type                       | Implemented | Notes |
|----------------------------|------|------|
| enrollment-cancellation     | Implemented | Student withdrawal / course closure / application withdrawal, etc. |
| inquiry-cancellation       | None | The case where home cancels an inquiry. There is also no state to transition to |
| inquiry-response retraction | None | Retraction of the host's `acceptable`. Not designed as a type (§9 O-7) |
| grade-correction           | None | Grade correction. Not designed as a type (§9 O-3) |

### Generic enrollment-cancellation CSV

**Columns** (`spec/csv-formats.md` §5):

```csv
相手機関,学生ID,コースID,年度,理由
https://univ-b.example,24K0001,COURSE-101,2026,学生本人より履修取消の申し出
https://univ-b.example,24K0002,COURSE-101,2026,コース閉講により受入不可
```

**Processing flow**:

1. Read the CSV → for each row, search the audit trail for the corresponding
   `enrollment_confirmation` by `(相手機関, 学生ID, コースID, 年度)`
   (`findPriorEnrollment`). On the home side the target is the enrollment it
   sent; on the host side, the enrollment it received
2. If found, reuse that `request_id` to create and send a JWS for
   `enrollment_cancellation`
3. If not found, an error for that row ("対応する受講登録が audit に見つかりません",
   no corresponding enrollment found in the audit trail). A row that is already
   cancelled is also an error for that row

**Bidirectional symmetry**: home and host can both send in the same CSV format.
`reason` conveys the context.

### Policy for adding cancellation CSVs

- The columns of a cancellation CSV are aligned as a subset of the original
  CSV + `理由` (operational consistency)
- Retracting `inquiry-response` and `grade-correction` require the message
  type to be designed first

---

## 11. Message / workflow expiry (O-8)

### Current state

- Message payloads carry **only `iat` (issued-at time)**. Time-related claims
  such as `exp` (expiry) / `nbf` (not before) are **absent**
- A deadline for the workflow as a whole is also **not implemented**
- `STUCK_THRESHOLD_SECONDS = 3 * 24 * 3600` (3 days) is only an observation (§4.4).
  There is no automatic state transition or notification
- The Gateway does not check how old `iat` is on receipt (`src/jws/verify.ts`
  does not set a maximum age for signature verification). An old message is
  accepted if it passes the other checks

### Why it is not implemented

- The current implementation assumes manual operation, and deadlines are
  managed by the operators
- This protocol handles a "process", so the lifetime of each message and the
  lifetime of a workflow need to be considered separately, which requires
  design discussion

### Possible design options

#### A. Per-message `exp` (JWT style)

- Add `exp: <unix epoch>` to each JWS payload
- The Gateway refuses the message with 400 on receipt if `now > exp`
- Pros: standard; limits the damage when a signing key leaks
- Cons: requires clock synchronization between institutions, and an operation
  that sets a reasonable exp each time a message is sent. An audit resend
  (§7.4) sends the old JWS as is, so the handling of expiry needs to be decided
  separately

#### B. Per-workflow phase deadlines

- Example: if `inquiry_response` does not arrive by `inquiry_request.iat + 14 days`,
  the workflow automatically transitions to an `expired` state
- Pros: matches the sense of operational phases; easy to tie to the academic
  calendar
- Cons: requires agreement between institutions on phase durations; where to
  put the trigger of the automatic transition (cron? lazy evaluation?)

#### C. Observation only (current + STUCK_THRESHOLD)

- No automatic transition, only the stuck flag on the dashboard
- Pros: simple; sufficient for small-scale operation
- Cons: as operation grows, items get missed

#### D. Indirect limitation through key validity periods

- If an institution's public key has an expiry, a JWS signed after the expiry
  fails verification, so indirectly "old workflows become unusable"
- The current trust list schema (`src/keys/agreement-list.ts`) has no field for
  a key's validity period. To invalidate a key, remove it from the trust list
  or the JWKS
- Pros: an extension of an existing mechanism
- Cons: key rotation and workflow lifetime are separate concepts and should not
  be conflated

### Recommendation

For small-scale manual operation, **C (current)**. For production, **a
combination of A + B**:

- A (`exp`): universal protection against key leaks / replay
- B (phase deadlines): operational constraints in line with the academic calendar

A is relatively light to implement (add `exp` to the schema + a receive-side
check in the Gateway), but needs an operational guide for clock
synchronization. B requires design decisions (a reasonable duration for each
phase, agreement between institutions).
