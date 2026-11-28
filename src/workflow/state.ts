import type { AuditEntry } from "../audit/jsonl.js";
import type { MessageType } from "../messages/index.js";

/**
 * Compute the next sequential temporary student ID for the host side, given
 * the existing audit and a prefix (e.g., `"T-"` → `"T-001"`, `"T-002"`...).
 *
 * The next index is `max(existing seq) + 1` over all `local_context.学生ID`
 * values matching `${prefix}${nnn}`. Independent host institutions choose
 * disjoint prefixes so home registrars seeing exported responses can tell
 * "this UUID was assigned by Univ B" vs by some other host.
 */
export function nextTempStudentId(audit: readonly AuditEntry[], prefix: string): string {
  const seqs = audit
    .map((e) => e.local_context?.学生ID)
    .filter((s): s is string => typeof s === "string" && s.startsWith(prefix))
    .map((s) => Number(s.slice(prefix.length)))
    .filter((n) => Number.isInteger(n) && n > 0);
  const next = (seqs.length > 0 ? Math.max(...seqs) : 0) + 1;
  return `${prefix}${String(next).padStart(3, "0")}`;
}

/**
 * Determine the `local_context` for a freshly arrived incoming message,
 * preserving identity continuity across the workflow:
 *
 * 1. If this Gateway has a prior outgoing entry with the same `request_id`,
 *    reuse its `local_context` (e.g., home receiving `inquiry_response`
 *    reuses the home registrar's original `学生ID = student-001`).
 * 2. Else, if a prior incoming entry with the same `request_id` exists
 *    (e.g., host receiving `enrollment_confirmation` after an earlier
 *    `inquiry_request`), reuse its `local_context` so the same temp
 *    student ID flows through the rest of the workflow.
 * 3. Otherwise, this is the first message of the workflow at this Gateway
 *    (a host receiving it for the first time): assign a new temporary student ID using
 *    {@link nextTempStudentId}.
 */
export function resolveLocalContextForIncoming(
  audit: readonly AuditEntry[],
  requestId: string,
  prefix: string,
  sharedId?: string,
): Record<string, string> {
  // Match only entries that actually carry a 学生ID. An outgoing entry
  // with `local_context: {}` (e.g., an outgoing inquiry_response from the
  // host side, where the host has no home-internal 学生ID to record) must
  // NOT shadow a prior incoming entry that does have one.
  //
  // Prefer the LAST matching entry so that later, more-enriched contexts
  // (e.g., the outgoing enrollment_confirmation with 姓・名) win over the
  // earlier outgoing inquiry_request that only had 学生ID. Entries are
  // assumed chronological in the audit log.
  const hasStudentId = (e: AuditEntry): boolean =>
    typeof e.local_context?.学生ID === "string" && e.local_context.学生ID.length > 0;
  const ownOutgoings = audit.filter(
    (e) => e.direction === "outgoing" && e.request_id === requestId && hasStudentId(e),
  );
  const ownOutgoing = ownOutgoings[ownOutgoings.length - 1];
  if (ownOutgoing?.local_context) {
    return { ...ownOutgoing.local_context };
  }
  const priorIncomings = audit.filter(
    (e) => e.direction === "incoming" && e.request_id === requestId && hasStudentId(e),
  );
  const priorIncoming = priorIncomings[priorIncomings.length - 1];
  if (priorIncoming?.local_context) {
    return { ...priorIncoming.local_context };
  }
  // Spec v2: when the message carries the agreement-defined shared student
  // identifier, derive the local 学生ID from it (local part before "@") —
  // deterministic and order-independent. The sequential temp-ID fallback
  // remains only for legacy messages without a shared identifier.
  if (sharedId) {
    const localPart = sharedId.split("@")[0];
    if (localPart) return { 学生ID: localPart };
  }
  return { 学生ID: nextTempStudentId(audit, prefix) };
}

/**
 * The Gateway-local workflow state for a single `request_id`.
 *
 * Derived deterministically by replaying the audit trail; we do not maintain
 * a separate state file. The state is symmetric across direction (both home
 * and host advance through the same states from their own perspective).
 *
 * `INQUIRY_REJECTED` is a terminal state that catches the "host already said
 * no, but the home keeps trying" case: an `enrollment_confirmation` for a
 * `request_id` that has been rejected at inquiry is refused server-side.
 */
export type WorkflowState = "INIT" | "INQUIRY_REJECTED" | "ENROLLED" | "COMPLETED" | "CANCELLED";

/**
 * Replay all audit entries for `requestId` and return the current state.
 * Entries with mismatched `request_id` are ignored.
 */
export function deriveWorkflowState(
  entries: readonly AuditEntry[],
  requestId: string,
): WorkflowState {
  let state: WorkflowState = "INIT";
  for (const e of entries) {
    if (e.request_id !== requestId) continue;
    switch (e.msg_type) {
      case "inquiry_response":
        if (e.message.msg_type === "inquiry_response" && e.message.status === "not_acceptable") {
          state = "INQUIRY_REJECTED";
        }
        break;
      case "enrollment_confirmation":
        state = "ENROLLED";
        break;
      case "grade_report":
        state = "COMPLETED";
        break;
      case "enrollment_cancellation":
        state = "CANCELLED";
        break;
      // inquiry_request / protocol_error do not advance the workflow state.
      default:
        break;
    }
  }
  return state;
}

/**
 * Whether a (request_id, msg_type, direction) tuple has already been recorded.
 *
 * Used to detect retransmission of an already-handled message (paper §IV-B
 * SP4). For PoC simplicity, "duplicate" is keyed on the tuple — we do not
 * compare full payloads — which means a retried legitimate message and a
 * replayed-with-modifications one are both rejected. Either case warrants
 * caller intervention.
 */
export function isDuplicateMessage(
  entries: readonly AuditEntry[],
  requestId: string,
  msgType: MessageType,
  direction: "incoming" | "outgoing",
): boolean {
  return entries.some(
    (e) => e.request_id === requestId && e.msg_type === msgType && e.direction === direction,
  );
}

/**
 * Whether the audit trail contains a corresponding outgoing message that
 * justifies accepting an incoming reply for `requestId` from `senderIss`.
 *
 * - inquiry_response: requires that we previously sent an inquiry_request
 *   to `senderIss`.
 * - grade_report: requires that we previously sent an enrollment_confirmation
 *   to `senderIss` (which itself may have been preceded by an
 *   inquiry_request — but the final precondition is the enrollment).
 * - enrollment_cancellation: requires that this workflow was exchanged with
 *   `senderIss` — any prior entry for the same request_id that we sent to
 *   it or received from it. Cancellation can arrive at INIT or ENROLLED, so
 *   we don't require a specific message type, just the workflow's existence.
 *
 * Binding to `senderIss` (the verified signer) keeps a partner institution
 * from answering a workflow that belongs to another partner, which matters
 * once a Gateway has three or more partners. "Sent to" is the `aud` of the
 * outgoing message.
 *
 * For other incoming message types we have no such precondition (the host
 * may receive an inquiry_request or enrollment_confirmation as the first
 * message of a workflow, since the latter supports a "直送" mode without a prior inquiry).
 *
 * Returns `true` when no precondition applies; returns `false` when the
 * precondition is required but not satisfied.
 */
export function hasMatchingOutgoing(
  entries: readonly AuditEntry[],
  requestId: string,
  incomingMsgType: MessageType,
  senderIss: string,
): boolean {
  const sentToSender = (e: AuditEntry): boolean =>
    e.direction === "outgoing" && e.message.aud === senderIss;
  const receivedFromSender = (e: AuditEntry): boolean =>
    e.direction === "incoming" && e.iss === senderIss;
  switch (incomingMsgType) {
    case "inquiry_response":
      return entries.some(
        (e) => e.msg_type === "inquiry_request" && e.request_id === requestId && sentToSender(e),
      );
    case "grade_report":
      return entries.some(
        (e) =>
          e.msg_type === "enrollment_confirmation" && e.request_id === requestId && sentToSender(e),
      );
    case "enrollment_cancellation":
      // Orphan cancellation defense: only accept a cancellation for a
      // request_id we exchanged with this sender.
      return entries.some(
        (e) => e.request_id === requestId && (sentToSender(e) || receivedFromSender(e)),
      );
    default:
      return true;
  }
}

/**
 * Whether the protocol allows `msgType` to transition out of `state`.
 *
 * State transitions:
 *   INIT      -> ENROLLED   (enrollment_confirmation)
 *   INIT      -> CANCELLED  (enrollment_cancellation, edge case)
 *   ENROLLED  -> COMPLETED  (grade_report)
 *   ENROLLED  -> CANCELLED  (enrollment_cancellation)
 *   COMPLETED, CANCELLED are terminal.
 *
 * `inquiry_request` / `inquiry_response` are accepted only in INIT (they're
 * dormant in the PoC). `protocol_error` is meta and accepted in any state.
 */
export function isValidTransition(state: WorkflowState, msgType: MessageType): boolean {
  switch (msgType) {
    case "enrollment_confirmation":
      // Allowed only when no rejection has been recorded for this
      // request_id. INQUIRY_REJECTED is terminal.
      return state === "INIT";
    case "grade_report":
      return state === "ENROLLED";
    case "enrollment_cancellation":
      return state === "INIT" || state === "ENROLLED";
    case "inquiry_request":
      return state === "INIT";
    case "inquiry_response":
      // Replying to an inquiry is fine even after a previous response was
      // rejected (idempotent retries). The terminal effect is captured at
      // state derivation time.
      return state === "INIT" || state === "INQUIRY_REJECTED";
    case "protocol_error":
      return true;
  }
}
