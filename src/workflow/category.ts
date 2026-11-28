import { JsonlDownloadLog } from "../audit/downloads.js";
import type { AuditEntry } from "../audit/jsonl.js";
import type { Message, MessageType } from "../messages/index.js";

/**
 * Per-message classification used by the dashboard to break down sent
 * messages into "返事待ち" vs "完了" buckets and received messages into
 * "未処理" vs "処理済" buckets.
 *
 * The categorization mirrors the user's mental model:
 *
 *   sent inquiry_request          → 返事待ち until inquiry_response arrives
 *   sent inquiry_response (NG)    → 完了 (workflow rejected, terminal)
 *   sent inquiry_response (OK)    → 返事待ち until enrollment_confirmation arrives
 *   sent enrollment_confirmation  → 返事待ち until grade_report arrives
 *   sent grade_report             → 完了 (final, "全完了")
 *
 *   received any                  → 未処理 if no download record yet, 処理済 otherwise
 */

/** What incoming message type, if any, completes the lifecycle of this outgoing one. */
export function expectedNextIncoming(outgoing: AuditEntry): MessageType | null {
  switch (outgoing.msg_type) {
    case "inquiry_request":
      return "inquiry_response";
    case "inquiry_response": {
      const m = outgoing.message;
      if (m.msg_type === "inquiry_response" && m.status === "not_acceptable") {
        return null; // terminal
      }
      return "enrollment_confirmation";
    }
    case "enrollment_confirmation":
      return "grade_report";
    case "grade_report":
      return null; // terminal
    case "enrollment_cancellation":
      return null;
    case "protocol_error":
      return null;
  }
}

export type OutgoingStatus = "waiting" | "completed";

/**
 * Classify a single outgoing audit entry as either "waiting for the next
 * incoming message" or "completed" (next message arrived, or this one is
 * terminal).
 */
export function classifyOutgoing(entry: AuditEntry, audit: readonly AuditEntry[]): OutgoingStatus {
  const next = expectedNextIncoming(entry);
  if (next === null) return "completed";
  const found = audit.some(
    (e) => e.request_id === entry.request_id && e.msg_type === next && e.direction === "incoming",
  );
  return found ? "completed" : "waiting";
}

export type IncomingStatus = "unprocessed" | "processed";

/**
 * Classify a single incoming audit entry as 未処理 / 処理済 based on whether
 * a download record exists for the `(request_id, msg_type)` pair.
 */
export function classifyIncoming(
  entry: AuditEntry,
  downloadedKeys: ReadonlySet<string>,
): IncomingStatus {
  return downloadedKeys.has(`${entry.request_id}|${entry.msg_type}`) ? "processed" : "unprocessed";
}

export type WorkflowProgress = "in_progress" | "rejected" | "cancelled" | "completed";

/**
 * Per-`request_id` overall workflow state from this Gateway's perspective.
 *
 * - `cancelled`: enrollment_cancellation has been seen (sent or received)
 *                — terminal, takes precedence over grade_report
 * - `completed`: grade_report has been seen (sent or received), no
 *                enrollment_cancellation
 * - `rejected`:  inquiry_response with status=not_acceptable has been seen
 *                AND there is no later enrollment_confirmation / grade_report
 *                AND no enrollment_cancellation
 * - `in_progress`: anything else
 */
export function workflowState(request_id: string, audit: readonly AuditEntry[]): WorkflowProgress {
  const entries = audit.filter((e) => e.request_id === request_id);
  if (entries.some((e) => e.msg_type === "enrollment_cancellation")) {
    return "cancelled";
  }
  if (entries.some((e) => e.msg_type === "grade_report")) return "completed";
  const hasReject = entries.some(
    (e) =>
      e.msg_type === "inquiry_response" &&
      isInquiryResponse(e.message) &&
      e.message.status === "not_acceptable",
  );
  const hasEnroll = entries.some((e) => e.msg_type === "enrollment_confirmation");
  if (hasReject && !hasEnroll) return "rejected";
  return "in_progress";
}

function isInquiryResponse(m: Message): m is Extract<Message, { msg_type: "inquiry_response" }> {
  return m.msg_type === "inquiry_response";
}

/**
 * Aggregate stats for the dashboard, per message type and direction.
 */
export interface MessageTypeStats {
  type: MessageType;
  received_unprocessed: number;
  received_processed: number;
  sent_waiting: number;
  sent_completed: number;
}

const ALL_MAIN_TYPES: MessageType[] = [
  "inquiry_request",
  "inquiry_response",
  "enrollment_confirmation",
  "grade_report",
];

export function buildMessageStats(
  audit: readonly AuditEntry[],
  downloadedKeys: ReadonlySet<string>,
): MessageTypeStats[] {
  return ALL_MAIN_TYPES.map((type) => {
    const stats: MessageTypeStats = {
      type,
      received_unprocessed: 0,
      received_processed: 0,
      sent_waiting: 0,
      sent_completed: 0,
    };
    for (const e of audit) {
      if (e.msg_type !== type) continue;
      if (e.direction === "incoming") {
        if (classifyIncoming(e, downloadedKeys) === "unprocessed") {
          stats.received_unprocessed++;
        } else {
          stats.received_processed++;
        }
      } else {
        if (classifyOutgoing(e, audit) === "waiting") {
          stats.sent_waiting++;
        } else {
          stats.sent_completed++;
        }
      }
    }
    return stats;
  });
}

export interface WorkflowSummary {
  in_progress: number;
  completed: number;
  cancelled: number;
  rejected: number;
}

export function buildWorkflowSummary(audit: readonly AuditEntry[]): WorkflowSummary {
  const ids = new Set(audit.map((e) => e.request_id));
  let in_progress = 0;
  let completed = 0;
  let cancelled = 0;
  let rejected = 0;
  for (const id of ids) {
    const s = workflowState(id, audit);
    if (s === "completed") completed++;
    else if (s === "cancelled") cancelled++;
    else if (s === "rejected") rejected++;
    else in_progress++;
  }
  return { in_progress, completed, cancelled, rejected };
}

/**
 * Fine-grained per-`request_id` stage from this Gateway's perspective.
 *
 * The labels below are deliberately phrased around "what's expected next"
 * rather than "what just happened", so the dashboard can surface
 * actionable items without further interpretation.
 */
export type WorkflowStage =
  | "inquiry_pending" // sent inquiry_request, awaiting inquiry_response
  | "inquiry_to_reply" // received inquiry_request, response not yet sent (host)
  | "enroll_to_send" // inquiry_response acceptable received, enrollment_confirmation not yet sent (home)
  | "enroll_to_receive" // sent acceptable inquiry_response, enrollment_confirmation not yet received (host)
  | "grade_pending" // enrollment_confirmation sent, grade_report not yet received (home)
  | "grade_to_send" // received enrollment_confirmation, grade_report not yet sent (host)
  | "completed" // grade_report exchanged
  | "cancelled" // enrollment_cancellation exchanged (terminal, takes precedence over grade)
  | "rejected"; // inquiry_response not_acceptable, no enrollment

export type Role = "home" | "host" | "unknown";

export interface WorkflowDetail {
  request_id: string;
  /** Whether this Gateway is acting as home (originator) or host (recipient). */
  role: Role;
  stage: WorkflowStage;
  /** All audit entries for this request_id, sorted ascending by ts. */
  entries: AuditEntry[];
  /** Most recent entry's ts, or 0 if none. */
  last_activity_ts: number;
  /** Human-readable description of what's expected next, or null when terminal. */
  expected_next: string | null;
  /** Whether this Gateway is the side that needs to act next. */
  action_needed_here: boolean;
  /** True if the workflow is in-progress AND has been idle longer than threshold. */
  stuck: boolean;
}

/** Default: 3 days */
export const STUCK_THRESHOLD_SECONDS = 3 * 24 * 3600;

function detectRole(request_id: string, audit: readonly AuditEntry[], iss: string): Role {
  for (const e of audit) {
    if (e.request_id !== request_id) continue;
    if (e.msg_type === "inquiry_request") {
      if (e.direction === "outgoing") return "home";
      if (e.direction === "incoming") return "host";
    }
    if (e.msg_type === "enrollment_confirmation") {
      // home is the iss-of-the-message; if the message's iss is ours and
      // it's outgoing, we're home.
      if (e.direction === "outgoing" && e.iss === iss) return "home";
      if (e.direction === "incoming") return "host";
    }
    if (e.msg_type === "inquiry_response" || e.msg_type === "grade_report") {
      // Host → Home messages. Also covers an audit whose only entry for
      // the workflow is a grade_report.
      if (e.direction === "outgoing") return "host";
      if (e.direction === "incoming") return "home";
    }
    // enrollment_cancellation is deliberately NOT used: either side may
    // send it (Home → Host or Host → Home), so it carries no role signal.
  }
  return "unknown";
}

export function computeStage(
  request_id: string,
  audit: readonly AuditEntry[],
  iss: string,
): { stage: WorkflowStage; role: Role; expected_next: string | null; action_needed_here: boolean } {
  const entries = audit.filter((e) => e.request_id === request_id);
  const role = detectRole(request_id, entries, iss);

  // Helpers for "do entries contain a particular kind?"
  const has = (mt: string, dir?: "incoming" | "outgoing") =>
    entries.some((e) => e.msg_type === mt && (!dir || e.direction === dir));

  // Cancellation takes precedence over all other states. Once
  // enrollment_cancellation is in the audit (regardless of direction),
  // the workflow is terminally cancelled — even if a stale grade_report
  // somehow arrived afterward (which would be rejected at receive time
  // by the state-machine check, but defensive coding here too).
  if (has("enrollment_cancellation")) {
    return {
      stage: "cancelled",
      role,
      expected_next: null,
      action_needed_here: false,
    };
  }

  if (has("grade_report")) {
    return {
      stage: "completed",
      role,
      expected_next: null,
      action_needed_here: false,
    };
  }

  // inquiry_response with not_acceptable, and no enrollment yet → rejected
  const rejectionEntry = entries.find(
    (e) =>
      e.msg_type === "inquiry_response" &&
      e.message.msg_type === "inquiry_response" &&
      e.message.status === "not_acceptable",
  );
  if (rejectionEntry && !has("enrollment_confirmation")) {
    return {
      stage: "rejected",
      role,
      expected_next: null,
      action_needed_here: false,
    };
  }

  // ENROLLMENT phase
  if (has("enrollment_confirmation")) {
    if (role === "home") {
      // We sent enrollment, awaiting grade
      return {
        stage: "grade_pending",
        role,
        expected_next: "ホスト機関からの成績通知 (grade_report) を待っています",
        action_needed_here: false,
      };
    }
    // host: received enrollment, need to send grade after course period
    return {
      stage: "grade_to_send",
      role,
      expected_next: "受講・採点後、成績通知 (grade_report) を送信する必要があります",
      action_needed_here: true,
    };
  }

  // INQUIRY-RESPONSE-ACCEPTABLE phase (between response and enrollment)
  const acceptableResponse = entries.find(
    (e) =>
      e.msg_type === "inquiry_response" &&
      e.message.msg_type === "inquiry_response" &&
      e.message.status === "acceptable",
  );
  if (acceptableResponse) {
    if (role === "home") {
      return {
        stage: "enroll_to_send",
        role,
        expected_next: "受講登録 (enrollment_confirmation) を送信する必要があります",
        action_needed_here: true,
      };
    }
    return {
      stage: "enroll_to_receive",
      role,
      expected_next: "ホーム機関からの受講登録 (enrollment_confirmation) を待っています",
      action_needed_here: false,
    };
  }

  // INQUIRY phase
  if (has("inquiry_request")) {
    if (role === "home") {
      return {
        stage: "inquiry_pending",
        role,
        expected_next: "ホスト機関からの照会応答 (inquiry_response) を待っています",
        action_needed_here: false,
      };
    }
    // host: received, need to reply
    return {
      stage: "inquiry_to_reply",
      role,
      expected_next: "受入判定して照会応答 (inquiry_response) を送信する必要があります",
      action_needed_here: true,
    };
  }

  // No inquiry_request — workflow started directly with enrollment_confirmation?
  // Treat as in_progress, role from enrollment direction.
  return {
    stage: "inquiry_pending",
    role,
    expected_next: "(状態を判定できません — 監査ログを確認してください)",
    action_needed_here: false,
  };
}

/** Message types the UI can export as CSV (everything but protocol_error). */
const CSV_EXPORTABLE_TYPES: ReadonlySet<string> = new Set([
  "inquiry_request",
  "inquiry_response",
  "enrollment_confirmation",
  "grade_report",
  "enrollment_cancellation",
]);

/**
 * Incoming messages of this workflow the operator has not yet downloaded
 * as CSV (LMS / 教務システム取り込み待ち). The protocol stage may already
 * be terminal — e.g. completed the moment the grade_report arrived, or
 * cancelled while the cancellation CSV is still undownloaded — but the
 * dashboard counts these in 要CSVダウンロード, and the stuck flag treats
 * them as unfinished work.
 */
export function pendingCsvDownloads(
  entries: readonly AuditEntry[],
  downloadedKeys: ReadonlySet<string>,
): MessageType[] {
  const types: MessageType[] = [];
  for (const en of entries) {
    if (en.direction !== "incoming") continue;
    if (!CSV_EXPORTABLE_TYPES.has(en.msg_type)) continue;
    if (downloadedKeys.has(JsonlDownloadLog.keyOf(en.request_id, en.msg_type))) continue;
    if (!types.includes(en.msg_type)) types.push(en.msg_type);
  }
  return types;
}

export function buildWorkflowDetail(
  request_id: string,
  audit: readonly AuditEntry[],
  iss: string,
  now: number = Math.floor(Date.now() / 1000),
  downloadedKeys?: ReadonlySet<string>,
): WorkflowDetail {
  const entries = audit
    .filter((e) => e.request_id === request_id)
    .slice()
    .sort((a, b) => a.ts - b.ts);
  // biome-ignore lint/style/noNonNullAssertion: guarded by the length check
  const last_activity_ts = entries.length > 0 ? entries[entries.length - 1]!.ts : 0;
  const { stage, role, expected_next, action_needed_here } = computeStage(request_id, audit, iss);
  // 停滞 = idle past the threshold AND unfinished work remains. Work is
  // either protocol progress (non-terminal stage) or — when the caller
  // supplies the download log — an incoming message still awaiting CSV
  // download. Terminal-and-downloaded workflows are done and must never
  // linger in the 停滞 list (an old cancelled workflow whose cancellation
  // was already applied is finished business).
  const isTerminal = STAGE_IS_TERMINAL[stage];
  const pendingDl = downloadedKeys ? pendingCsvDownloads(entries, downloadedKeys) : [];
  const idleTooLong = last_activity_ts > 0 && now - last_activity_ts > STUCK_THRESHOLD_SECONDS;
  const stuck = idleTooLong && (!isTerminal || pendingDl.length > 0);
  return {
    request_id,
    role,
    stage,
    entries,
    last_activity_ts,
    expected_next,
    action_needed_here,
    stuck,
  };
}

export function buildAllWorkflowDetails(
  audit: readonly AuditEntry[],
  iss: string,
  now: number = Math.floor(Date.now() / 1000),
  downloadedKeys?: ReadonlySet<string>,
): WorkflowDetail[] {
  const ids = Array.from(new Set(audit.map((e) => e.request_id)));
  return ids
    .map((id) => buildWorkflowDetail(id, audit, iss, now, downloadedKeys))
    .sort((a, b) => b.last_activity_ts - a.last_activity_ts);
}

/** Per-stage tally (for dashboard reorganization). */
export interface StageBreakdown {
  total: number;
  by_stage: Record<WorkflowStage, number>;
  stuck: number;
}

export function buildStageBreakdown(
  audit: readonly AuditEntry[],
  iss: string,
  now: number = Math.floor(Date.now() / 1000),
  downloadedKeys?: ReadonlySet<string>,
): StageBreakdown {
  const details = buildAllWorkflowDetails(audit, iss, now, downloadedKeys);
  const by_stage: Record<WorkflowStage, number> = {
    inquiry_pending: 0,
    inquiry_to_reply: 0,
    enroll_to_send: 0,
    enroll_to_receive: 0,
    grade_pending: 0,
    grade_to_send: 0,
    completed: 0,
    cancelled: 0,
    rejected: 0,
  };
  let stuck = 0;
  for (const d of details) {
    by_stage[d.stage]++;
    if (d.stuck) stuck++;
  }
  return { total: details.length, by_stage, stuck };
}

export const STAGE_LABEL: Record<WorkflowStage, string> = {
  inquiry_pending: "照会応答待ち",
  inquiry_to_reply: "照会応答準備",
  enroll_to_send: "受講登録準備",
  enroll_to_receive: "受講登録待ち",
  grade_pending: "成績通知待ち",
  grade_to_send: "成績通知準備",
  completed: "全完了",
  cancelled: "取消済",
  rejected: "拒否済",
};

export const STAGE_IS_TERMINAL: Record<WorkflowStage, boolean> = {
  inquiry_pending: false,
  inquiry_to_reply: false,
  enroll_to_send: false,
  enroll_to_receive: false,
  grade_pending: false,
  grade_to_send: false,
  completed: true,
  cancelled: true,
  rejected: true,
};

/**
 * Result of looking up the home institution's prior inquiry workflow for a
 * given (学生ID, コースID, 年度) triple, used by the enrollment_confirmation
 * CSV importer to decide whether the row is sendable (and what request_id
 * to reuse).
 */
export type PriorInquiry =
  | {
      kind: "found";
      request_id: string;
      inquiry_status: "acceptable" | "not_acceptable" | "no_response";
      reason?: string;
    }
  | { kind: "not_found" };

/**
 * Look up the home Gateway's outgoing `inquiry_request` whose
 * `local_context.学生ID` matches `username` AND whose target course +
 * term match the enrollment row, and report the linked
 * `inquiry_response`'s status (if any).
 *
 * Match key is `(学生ID, コースID, 年度)` rather than a separate
 * application ID. This is unique per (student, course, term) by
 * convention — a registrar shouldn't issue two distinct applications
 * for the same student × course × term — and lets the enrollment CSV
 * drop the once-required 申請ID column.
 *
 * Used for two protections:
 * 1. Reuse the prior workflow's request_id when sending
 *    `enrollment_confirmation` so the workflow stays one chain.
 * 2. Refuse to send `enrollment_confirmation` if the matching inquiry
 *    was rejected (`inquiry_status === "not_acceptable"`).
 */
export function findPriorInquiry(
  audit: readonly AuditEntry[],
  username: string,
  courseId: string,
  term: string,
  recipientIss?: string,
): PriorInquiry {
  const inquiryEntry = audit.find(
    (e) =>
      e.direction === "outgoing" &&
      e.msg_type === "inquiry_request" &&
      e.local_context?.学生ID === username &&
      e.message.msg_type === "inquiry_request" &&
      e.message.target_course_id === courseId &&
      e.message.target_term === term &&
      (recipientIss === undefined || e.recipient_iss === recipientIss) &&
      !isFailedAttempt(e),
  );
  if (!inquiryEntry) {
    return { kind: "not_found" };
  }
  const requestId = inquiryEntry.request_id;
  const responseEntry = audit.find(
    (e) =>
      e.direction === "incoming" && e.msg_type === "inquiry_response" && e.request_id === requestId,
  );
  if (!responseEntry) {
    return {
      kind: "found",
      request_id: requestId,
      inquiry_status: "no_response",
    };
  }
  if (responseEntry.message.msg_type !== "inquiry_response") {
    return {
      kind: "found",
      request_id: requestId,
      inquiry_status: "no_response",
    };
  }
  return {
    kind: "found",
    request_id: requestId,
    inquiry_status: responseEntry.message.status,
    reason: responseEntry.message.reason,
  };
}

/**
 * Result of looking up an enrollment_confirmation audit entry on this
 * Gateway, by (学生ID, コースID, 年度). Used by the
 * enrollment-cancellation CSV importer to find the request_id of the
 * workflow being cancelled.
 *
 * Looks up either:
 * - the home side's outgoing enrollment_confirmation (home cancels its own
 *   sent enrollment), or
 * - the host side's incoming enrollment_confirmation (host cancels an
 *   enrollment it had received).
 *
 * The two are not ambiguous in practice because each Gateway only sees
 * its own role's audit. The `local_context.学生ID` is institution-local
 * (real student ID on home side, temp ID on host side), so callers pass
 * the value directly from the CSV row.
 */
export type PriorEnrollment =
  | { kind: "found"; request_id: string; cancelled: boolean }
  | { kind: "not_found" };

/**
 * 受講登録の重複判定 — 相関キー 3 つ組 (student_shared_id ×
 * target_course_id × target_term) に一致し、**取り消されていない**
 * enrollment_confirmation を探す。取消済みは null(取消→再登録は正当)。
 * 失敗した送信記録 (_failed / _exception) は数えない。
 * direction="outgoing" で送信側の事前チェック、"incoming" で受信側の
 * 受入検査(server の duplicate_enrollment)の両方に使う。
 */
export function findActiveEnrollment(
  audit: readonly AuditEntry[],
  direction: "incoming" | "outgoing",
  sharedId: string,
  courseId: string,
  term: string,
  /** Multi-host scoping: outgoing は recipient_iss、incoming は送信元 iss と照合。 */
  peerIss?: string,
): AuditEntry | null {
  for (const en of audit) {
    if (en.direction !== direction || en.msg_type !== "enrollment_confirmation") continue;
    if (en.message.msg_type !== "enrollment_confirmation") continue;
    if (en.message.student_shared_id !== sharedId) continue;
    if (en.message.target_course_id !== courseId || en.message.target_term !== term) continue;
    if (
      peerIss !== undefined &&
      (direction === "outgoing" ? en.recipient_iss !== peerIss : en.iss !== peerIss)
    )
      continue;
    if (isFailedAttempt(en)) continue;
    const cancelled = audit.some(
      (c) =>
        c.msg_type === "enrollment_cancellation" &&
        c.request_id === en.request_id &&
        !isFailedAttempt(c),
    );
    if (!cancelled) return en;
  }
  return null;
}

export function findPriorEnrollment(
  audit: readonly AuditEntry[],
  studentId: string,
  courseId: string,
  term: string,
  /**
   * Multi-host scoping: when set, only enrollment_confirmation entries
   * whose peer matches are considered. For outgoing entries the peer is
   * `recipient_iss`; for incoming, it is the sender `iss`. The same
   * (学生ID, course, term) at different peers is a different workflow.
   */
  peerIss?: string,
): PriorEnrollment {
  const enrollEntry = audit.find(
    (e) =>
      e.msg_type === "enrollment_confirmation" &&
      e.local_context?.学生ID === studentId &&
      e.message.msg_type === "enrollment_confirmation" &&
      e.message.target_course_id === courseId &&
      e.message.target_term === term &&
      (peerIss === undefined ||
        (e.direction === "outgoing" ? e.recipient_iss === peerIss : e.iss === peerIss)) &&
      !isFailedAttempt(e),
  );
  if (!enrollEntry) {
    return { kind: "not_found" };
  }
  const cancelled = audit.some(
    (e) =>
      e.msg_type === "enrollment_cancellation" &&
      e.request_id === enrollEntry.request_id &&
      !isFailedAttempt(e),
  );
  return {
    kind: "found",
    request_id: enrollEntry.request_id,
    cancelled,
  };
}

/**
 * True if this audit entry represents a **failed send attempt** (4xx/5xx
 * response or transport exception). Failed attempts are appended to the
 * audit for forensics, but they did NOT result in the receiver accepting
 * the message — so workflow-derivation queries should skip them.
 *
 * Encoded by `csv-import` / UI's `sendOne` setting one of:
 *   - `local_context._failed`   (HTTP non-2xx response from peer)
 *   - `local_context._exception` (transport / signing exception)
 */
export function isFailedAttempt(entry: AuditEntry): boolean {
  return Boolean(entry.local_context?._failed || entry.local_context?._exception);
}

/**
 * Has this Gateway already sent an outgoing message of `msgType` for the
 * given `request_id`?
 *
 * Used by CSV import handlers to **pre-check** before attempting a send,
 * so re-uploading the same CSV (operator mistake or transport retry) is
 * detected at the CLI / UI layer with a clear per-row "already sent" error
 * rather than relying on the receiving Gateway's 409 duplicate / 400
 * invalid_state response.
 *
 * The receiving-side checks remain in place as a defense in depth.
 *
 * Failed attempts (recorded for forensics with `_failed`/`_exception`
 * flags) are intentionally **excluded** — the receiver rejected them, so
 * the workflow did not advance, and retrying is legitimate.
 */
export function hasPriorOutgoing(
  audit: readonly AuditEntry[],
  msgType: MessageType,
  requestId: string,
): boolean {
  return audit.some(
    (e) =>
      e.direction === "outgoing" &&
      e.msg_type === msgType &&
      e.request_id === requestId &&
      !isFailedAttempt(e),
  );
}

/**
 * Find a prior outgoing `inquiry_request` matching the (学生ID, コースID, 年度)
 * triple. Used by the inquiry-request CSV importer to skip a row when the
 * operator re-uploads a CSV that's already been sent. Failed attempts are
 * skipped (so the operator can retry after fixing the underlying issue).
 */
/**
 * Find a successfully-sent outgoing inquiry_request matching the given
 * (学生ID, コース, 年度). If `recipientIss` is provided, only entries sent
 * to that peer are considered — this is required for the multi-host model
 * where the same (学生ID, コース, 年度) can legitimately be enquired at
 * multiple host institutions in parallel.
 *
 * Returns the matching entry's `request_id`, or null if none found.
 */
export function findPriorOutgoingInquiry(
  audit: readonly AuditEntry[],
  studentId: string,
  courseId: string,
  term: string,
  recipientIss?: string,
): { request_id: string } | null {
  const e = audit.find(
    (en) =>
      en.direction === "outgoing" &&
      en.msg_type === "inquiry_request" &&
      en.local_context?.学生ID === studentId &&
      en.message.msg_type === "inquiry_request" &&
      en.message.target_course_id === courseId &&
      en.message.target_term === term &&
      (recipientIss === undefined || en.recipient_iss === recipientIss) &&
      !isFailedAttempt(en),
  );
  return e ? { request_id: e.request_id } : null;
}
