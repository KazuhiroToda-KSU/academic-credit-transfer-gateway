# Invariants (message types, directions, checks)

This is the list to check when adding or changing a message type or a send path.
It collects in one place which invariant is checked by which layer, and where.

Message definitions are in [`messages.md`](messages.md), the design of states and transitions is in
[`state-management.md`](state-management.md), and the CSV columns are in
[`csv-formats.md`](csv-formats.md). The institution where the student is enrolled is written as home, and the institution that offers the course as host.

## Principles

- Check on the receiving side. There are several send paths (the four paths below). If a check that
  affects correctness is placed only on the sending side, it is missed when a path is added. Therefore,
  checks that affect correctness are placed in `POST /messages` on the receiving side (`src/gateway/server.ts`).
  Checks on the sending side are pre-checks so that messages the partner would reject are not sent.
- Messages that start a workflow get an explicit uniqueness check.
  Subsequent messages refer to an existing workflow by `request_id`, so the
  duplicate check by `request_id` applies to them. A starting message has a new
  `request_id`, so a separate check by the correlation key (`student_shared_id`, `target_course_id`,
  `target_term`, partner institution) is needed.
- A cancelled workflow can be registered again. The uniqueness check covers only
  enrollments that have not been cancelled. Records of failed sends (entries in the audit trail whose `local_context`
  has `_failed` or `_exception`) are also excluded.

## Receiving side (`POST /messages`)

The rows of the table are in the order of execution in `src/gateway/server.ts`. The "Order" column gives that order and
corresponds to checks 1 to 8 of [`state-management.md`](state-management.md) §3.
Numbers starting with R are check identifiers and do not express order. Processing ends at the first check that
fails, and nothing is appended to the audit trail. A message that passes all checks is appended to the audit trail, and
200 is returned.

| Order | # | Check | Applies to | Response |
|---|---|---|---|---|
| 1 | R1 | JWS signature verification (keys in the trust list) and message schema validation (`verifyMessage`) | All types | 400 (`error` is a description) |
| 2 | R2 | Destination match (`aud` equals the receiver's own `iss`) | All types | 400 `aud_mismatch` |
| 3 | R6 | Check against the offered-course list (`target_course_id` and `target_term`). Only a Gateway that has an offered-course list (`offered_courses_path`) configured performs it | `enrollment_confirmation` | 400 `course_not_offered` |
| 4 | R3 | Message type allowlist (`enabled_msg_types`). Only a Gateway that has it configured performs it | All types | 400 `msg_type_disabled` |
| 5 | R4 | Re-receipt of the same `request_id` and `msg_type` (`isDuplicateMessage`) | All types | 409 `duplicate_message` |
| 6 | R5 | Uniqueness of the starting message. An enrollment with the same `student_shared_id`, `target_course_id` and `target_term` has already been received from the same sender and has not been cancelled (`findActiveEnrollment`). `request_id` is not compared | `enrollment_confirmation` | 409 `duplicate_enrollment` |
| 7 | R8 | Existence of a preceding message, and that its counterpart is the sender (`hasMatchingOutgoing`). `inquiry_response` requires an `inquiry_request` with the same `request_id` that this institution sent to the sender, `grade_report` requires an `enrollment_confirmation` with the same `request_id` that this institution sent to the sender, and `enrollment_cancellation` requires an audit trail entry with the same `request_id` that was sent to the sender or received from the sender. "Sent to the sender" is determined by the `aud` of the sent message. This condition was added in the public version. With three or more institutions, it prevents one partner institution from responding to a workflow of another institution | `inquiry_response`, `grade_report`, `enrollment_cancellation` | 400 `no_matching_outgoing` |
| 8 | R7 | State transition (`isValidTransition`). It rejects, for example, a grade after a cancellation, a cancellation after the grade is finalized, and an enrollment after an inquiry was rejected | All types | 400 `invalid_state_transition` |

Notes:

- A request with an empty body is rejected with 400 before R1. An unexpected failure in the handler returns 500.
- R4 is performed before R5. A resend of the same JWS (including the resend function of the audit trail) results in
  `duplicate_message`, not `duplicate_enrollment`.
- `protocol_error` cannot be specified in `enabled_msg_types`. A Gateway that has this setting
  rejects `protocol_error` at R3.

## Sending side (pre-checks)

There are four send paths.

| Path | Implementation | Input |
|---|---|---|
| UI (university-specific adapters) | `src/ui/pilot-page.ts` | Sample SIS CSV, Moodle grade export |
| CLI (university-specific adapters) | `src/cli/pilot-csv.ts` (`pnpm pilot-csv`) | Same as above |
| UI (generic CSV) | `src/ui/csv-page.ts` | Generic CSV of [`csv-formats.md`](csv-formats.md) |
| CLI (generic CSV) | `src/cli/csv-import.ts` (`pnpm csv-import`) | Generic CSV. For grades, a Moodle grade export is also accepted, identified by its header |

Numbers starting with S are also identifiers and do not express the order of execution.

| # | Check | Applies to | University-specific adapters (UI, CLI) | Generic CSV (UI, CLI) |
|---|---|---|---|---|
| S1 | Duplicate of an enrollment already sent and not cancelled | Enrollment | `planEnrollmentSend` (uses `findActiveEnrollment` internally). Skipped as already sent | An enrollment that follows an inquiry: `hasPriorOutgoing`. An enrollment without an inquiry: `findActiveEnrollment`. Skipped per row |
| S2 | No matching enrollment | Cancellation, grade | For a cancellation, `planCancellations` marks it as "受講登録なし" (no enrollment). For a grade, `planGradeSend` skips it as not on the roster | Rows that `findPriorEnrollment` does not find are skipped |
| S3 | Grade for a cancelled workflow | Grade | `planGradeSend` skips it as cancelled | Rows for which `findPriorEnrollment` returns a cancelled result are skipped |
| S4 | Cancellation of a workflow whose grade is finalized | Cancellation | `planCancellations` marks it as "成績確定済み(取消不可)" (grade finalized, cannot be cancelled) | Not checked on the sending side. R7 on the receiving side rejects it |
| S5 | Duplicate of a grade already sent | Grade | `planGradeSend` skips it when it finds a sent grade with the same `request_id` | `hasPriorOutgoing` (same `request_id`) |
| S6 | Course confirmation by matching against the roster (received enrollments) | Grade (Moodle grade export) | `inferCourseCandidates` shows course candidates, and `planGradeSend` skips rows for students who are not on the roster. If a course that does not match the roster is selected, no rows are sent | When the CLI accepts a Moodle grade export, the same functions are used. The generic grade CSV has a course in each row, so it is not covered |

The generic CSV paths have an inquiry-related check (`findPriorInquiry`). For rows whose inquiry was rejected
and rows for which no inquiry response has been received yet, no enrollment is sent
([`csv-formats.md`](csv-formats.md) §3).

## Checklist for changes

1. When adding a message type. R1, R2, R3, R4 and R7 are checks that apply regardless of
   message type. Is the new type included in the branches of `isValidTransition` (R7) and `hasMatchingOutgoing` (R8)?
   If it is a type that starts a workflow, has a uniqueness check equivalent to R5
   been added?
2. When adding a send path. Are the applicable checks among S1 to S6 done with the existing functions
   (`planEnrollmentSend`, `planGradeSend`, `planCancellations`,
   `findActiveEnrollment`, `findPriorEnrollment`, `hasPriorOutgoing`)?
   Has the decision been rewritten for each path?
3. When adding a setting that relaxes a check. Is the check that is relaxed
   written in this document? Has a test confirmed that the signature, destination, message type allowlist and duplicate checks (R1, R2,
   R3, R4, R5) are not disabled by that setting?
