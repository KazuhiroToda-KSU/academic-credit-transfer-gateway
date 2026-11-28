import { describe, expect, it } from "vitest";
import { JsonlDownloadLog } from "../audit/downloads.js";
import type { AuditEntry } from "../audit/jsonl.js";
import type { Message } from "../messages/index.js";
import {
  STUCK_THRESHOLD_SECONDS,
  buildWorkflowDetail,
  buildWorkflowSummary,
  computeStage,
  findPriorEnrollment,
  findPriorInquiry,
  findPriorOutgoingInquiry,
  hasPriorOutgoing,
  isFailedAttempt,
  workflowState,
} from "./category.js";

const REQ = "0a4d8f12-7c63-4a9b-8e12-3b5d9c2a4f1b";
const HOME_ISS = "https://univ-a.example";
const HOST_ISS = "https://univ-b.example";

function entry(
  partial: Pick<AuditEntry, "msg_type" | "direction"> &
    Partial<Pick<AuditEntry, "request_id" | "iss">> & {
      message?: Partial<Message>;
    },
): AuditEntry {
  const msg_type = partial.msg_type;
  const baseMessage: Record<string, unknown> = {
    iss: partial.iss ?? HOME_ISS,
    iat: 0,
    request_id: partial.request_id ?? REQ,
    msg_type,
  };
  // Some msg_types need extra required fields for the discriminated union
  if (msg_type === "inquiry_response") {
    Object.assign(baseMessage, { status: "acceptable" });
  }
  if (msg_type === "enrollment_cancellation") {
    Object.assign(baseMessage, { reason: "test" });
  }
  return {
    ts: 0,
    direction: partial.direction,
    iss: partial.iss ?? HOME_ISS,
    request_id: partial.request_id ?? REQ,
    msg_type,
    message: { ...baseMessage, ...partial.message } as Message,
    jws: "synthetic",
  };
}

describe("computeStage — cancellation handling (O-2)", () => {
  it("returns cancelled when enrollment_cancellation is present, regardless of grade_report", () => {
    const audit: AuditEntry[] = [
      entry({ msg_type: "inquiry_request", direction: "outgoing" }),
      entry({
        msg_type: "inquiry_response",
        direction: "incoming",
        iss: HOST_ISS,
      }),
      entry({ msg_type: "enrollment_confirmation", direction: "outgoing" }),
      // Even if a stale grade_report somehow ended up in the audit (would
      // normally be rejected by state-machine check), cancellation wins.
      entry({
        msg_type: "grade_report",
        direction: "incoming",
        iss: HOST_ISS,
      }),
      entry({
        msg_type: "enrollment_cancellation",
        direction: "outgoing",
      }),
    ];
    const result = computeStage(REQ, audit, HOME_ISS);
    expect(result.stage).toBe("cancelled");
    expect(result.expected_next).toBeNull();
    expect(result.action_needed_here).toBe(false);
  });

  it("returns cancelled when enrollment_cancellation arrives without grade", () => {
    const audit: AuditEntry[] = [
      entry({ msg_type: "inquiry_request", direction: "outgoing" }),
      entry({
        msg_type: "inquiry_response",
        direction: "incoming",
        iss: HOST_ISS,
      }),
      entry({ msg_type: "enrollment_confirmation", direction: "outgoing" }),
      entry({
        msg_type: "enrollment_cancellation",
        direction: "incoming",
        iss: HOST_ISS,
      }),
    ];
    expect(computeStage(REQ, audit, HOME_ISS).stage).toBe("cancelled");
  });

  it("returns completed (not cancelled) when only grade_report exists", () => {
    const audit: AuditEntry[] = [
      entry({ msg_type: "inquiry_request", direction: "outgoing" }),
      entry({
        msg_type: "inquiry_response",
        direction: "incoming",
        iss: HOST_ISS,
      }),
      entry({ msg_type: "enrollment_confirmation", direction: "outgoing" }),
      entry({
        msg_type: "grade_report",
        direction: "incoming",
        iss: HOST_ISS,
      }),
    ];
    expect(computeStage(REQ, audit, HOME_ISS).stage).toBe("completed");
  });

  it("returns grade_pending when enrollment is sent but no grade or cancel yet (regression check for O-2 fix)", () => {
    const audit: AuditEntry[] = [
      entry({ msg_type: "inquiry_request", direction: "outgoing" }),
      entry({
        msg_type: "inquiry_response",
        direction: "incoming",
        iss: HOST_ISS,
      }),
      entry({ msg_type: "enrollment_confirmation", direction: "outgoing" }),
    ];
    expect(computeStage(REQ, audit, HOME_ISS).stage).toBe("grade_pending");
  });
});

describe("computeStage — role detection from a grade_report alone", () => {
  it("outgoing grade_report only → self is host", () => {
    const audit: AuditEntry[] = [
      entry({
        msg_type: "grade_report",
        direction: "outgoing",
        iss: HOST_ISS,
      }),
    ];
    expect(computeStage(REQ, audit, HOST_ISS).role).toBe("host");
  });

  it("incoming grade_report only → self is home", () => {
    const audit: AuditEntry[] = [
      entry({
        msg_type: "grade_report",
        direction: "incoming",
        iss: HOST_ISS,
      }),
    ];
    expect(computeStage(REQ, audit, HOME_ISS).role).toBe("home");
  });

  it("enrollment_cancellation only → unknown (bidirectional, no role signal)", () => {
    const audit: AuditEntry[] = [
      entry({
        msg_type: "enrollment_cancellation",
        direction: "outgoing",
      }),
    ];
    expect(computeStage(REQ, audit, HOME_ISS).role).toBe("unknown");
  });
});

/**
 * 停滞 (stuck) semantics: idle past the threshold AND unfinished work
 * remains — protocol progress (non-terminal) or an undownloaded incoming
 * message. Terminal-and-downloaded workflows are finished business and
 * must never linger in the 停滞 list.
 */
describe("buildWorkflowDetail — download-aware 停滞", () => {
  // entry() fixtures carry ts=0; this `now` is safely past the threshold.
  const LONG_AGO_NOW = STUCK_THRESHOLD_SECONDS * 2;
  const gradeKey = JsonlDownloadLog.keyOf(REQ, "grade_report");
  const enrollKey = JsonlDownloadLog.keyOf(REQ, "enrollment_confirmation");
  const cancelKey = JsonlDownloadLog.keyOf(REQ, "enrollment_cancellation");

  // entry() fixtures default to ts=0, which the stuck guard treats as
  // "no activity recorded" — bump to a real (old) timestamp.
  const aged = (e: AuditEntry): AuditEntry => ({ ...e, ts: 1 });
  const homeCompleted: AuditEntry[] = [
    entry({ msg_type: "enrollment_confirmation", direction: "outgoing" }),
    entry({ msg_type: "grade_report", direction: "incoming", iss: HOST_ISS }),
  ].map(aged);
  const hostCancelled: AuditEntry[] = [
    entry({ msg_type: "enrollment_confirmation", direction: "incoming" }),
    entry({ msg_type: "enrollment_cancellation", direction: "incoming" }),
  ].map(aged);

  it("completed + grade NOT downloaded + idle 3日+ → stuck (取り込み忘れを検知)", () => {
    const d = buildWorkflowDetail(REQ, homeCompleted, HOME_ISS, LONG_AGO_NOW, new Set());
    expect(d.stage).toBe("completed");
    expect(d.stuck).toBe(true);
  });

  it("completed + grade downloaded + idle 3日+ → NOT stuck (処理済み)", () => {
    const d = buildWorkflowDetail(REQ, homeCompleted, HOME_ISS, LONG_AGO_NOW, new Set([gradeKey]));
    expect(d.stuck).toBe(false);
  });

  it("cancelled + all downloaded + idle 3日+ → NOT stuck (処理済みの古い取消が居座らない)", () => {
    const d = buildWorkflowDetail(
      REQ,
      hostCancelled,
      HOST_ISS,
      LONG_AGO_NOW,
      new Set([enrollKey, cancelKey]),
    );
    expect(d.stage).toBe("cancelled");
    expect(d.stuck).toBe(false);
  });

  it("cancelled + cancellation NOT downloaded + idle 3日+ → stuck", () => {
    const d = buildWorkflowDetail(REQ, hostCancelled, HOST_ISS, LONG_AGO_NOW, new Set([enrollKey]));
    expect(d.stuck).toBe(true);
  });

  it("in-progress + idle 3日+ → stuck regardless of downloads (相手待ち/送信滞り)", () => {
    const inProgress: AuditEntry[] = [
      entry({ msg_type: "enrollment_confirmation", direction: "incoming" }),
    ].map(aged);
    const d = buildWorkflowDetail(REQ, inProgress, HOST_ISS, LONG_AGO_NOW, new Set([enrollKey]));
    expect(d.stage).toBe("grade_to_send");
    expect(d.stuck).toBe(true);
  });

  it("fresh activity → not stuck even when undownloaded", () => {
    const d = buildWorkflowDetail(REQ, homeCompleted, HOME_ISS, 100, new Set());
    expect(d.stuck).toBe(false);
  });

  it("no downloadedKeys supplied → terminal stages are never stuck", () => {
    const d = buildWorkflowDetail(REQ, homeCompleted, HOME_ISS, LONG_AGO_NOW);
    expect(d.stuck).toBe(false);
  });
});

describe("workflowState / buildWorkflowSummary — cancelled bucket", () => {
  it("workflowState returns cancelled when enrollment_cancellation is present", () => {
    const audit: AuditEntry[] = [
      entry({ msg_type: "enrollment_confirmation", direction: "outgoing" }),
      entry({
        msg_type: "enrollment_cancellation",
        direction: "outgoing",
      }),
    ];
    expect(workflowState(REQ, audit)).toBe("cancelled");
  });

  it("buildWorkflowSummary tallies cancelled separately", () => {
    const audit: AuditEntry[] = [
      // workflow A: completed
      entry({
        msg_type: "enrollment_confirmation",
        direction: "outgoing",
        request_id: "wf-a",
      }),
      entry({
        msg_type: "grade_report",
        direction: "incoming",
        request_id: "wf-a",
        iss: HOST_ISS,
      }),
      // workflow B: cancelled
      entry({
        msg_type: "enrollment_confirmation",
        direction: "outgoing",
        request_id: "wf-b",
      }),
      entry({
        msg_type: "enrollment_cancellation",
        direction: "outgoing",
        request_id: "wf-b",
      }),
      // workflow C: rejected
      entry({
        msg_type: "inquiry_request",
        direction: "outgoing",
        request_id: "wf-c",
      }),
      entry({
        msg_type: "inquiry_response",
        direction: "incoming",
        request_id: "wf-c",
        iss: HOST_ISS,
        message: { status: "not_acceptable" } as Partial<Message>,
      }),
      // workflow D: in_progress
      entry({
        msg_type: "inquiry_request",
        direction: "outgoing",
        request_id: "wf-d",
      }),
    ];
    const s = buildWorkflowSummary(audit);
    expect(s.completed).toBe(1);
    expect(s.cancelled).toBe(1);
    expect(s.rejected).toBe(1);
    expect(s.in_progress).toBe(1);
  });
});

describe("hasPriorOutgoing / findPriorOutgoingInquiry — re-upload guard", () => {
  it("hasPriorOutgoing returns false when no matching outgoing exists", () => {
    expect(hasPriorOutgoing([], "inquiry_request", REQ)).toBe(false);
  });

  it("hasPriorOutgoing returns true when matching outgoing exists", () => {
    const audit: AuditEntry[] = [entry({ msg_type: "inquiry_request", direction: "outgoing" })];
    expect(hasPriorOutgoing(audit, "inquiry_request", REQ)).toBe(true);
  });

  it("hasPriorOutgoing distinguishes msg_type", () => {
    const audit: AuditEntry[] = [entry({ msg_type: "inquiry_request", direction: "outgoing" })];
    expect(hasPriorOutgoing(audit, "enrollment_confirmation", REQ)).toBe(false);
  });

  it("findPriorOutgoingInquiry returns null when no match", () => {
    expect(findPriorOutgoingInquiry([], "student-001", "COURSE-101", "2026-fall")).toBeNull();
  });

  it("findPriorOutgoingInquiry returns the request_id when matching outgoing exists", () => {
    const audit: AuditEntry[] = [
      {
        ts: 0,
        direction: "outgoing",
        iss: HOME_ISS,
        request_id: "rid-A",
        msg_type: "inquiry_request",
        message: {
          iss: HOME_ISS,
          iat: 0,
          request_id: "rid-A",
          msg_type: "inquiry_request",
          target_course_id: "COURSE-101",
          target_term: "2026-fall",
          prerequisites_completed: [],
        } as Message,
        jws: "x",
        local_context: { 学生ID: "student-001" },
      },
    ];
    expect(findPriorOutgoingInquiry(audit, "student-001", "COURSE-101", "2026-fall")).toEqual({
      request_id: "rid-A",
    });
  });

  it("findPriorOutgoingInquiry does not match different course/term", () => {
    const audit: AuditEntry[] = [
      {
        ts: 0,
        direction: "outgoing",
        iss: HOME_ISS,
        request_id: "rid-A",
        msg_type: "inquiry_request",
        message: {
          iss: HOME_ISS,
          iat: 0,
          request_id: "rid-A",
          msg_type: "inquiry_request",
          target_course_id: "COURSE-101",
          target_term: "2026-fall",
          prerequisites_completed: [],
        } as Message,
        jws: "x",
        local_context: { 学生ID: "student-001" },
      },
    ];
    expect(findPriorOutgoingInquiry(audit, "student-001", "COURSE-101", "2026-spring")).toBeNull();
    expect(findPriorOutgoingInquiry(audit, "student-001", "COURSE-202", "2026-fall")).toBeNull();
  });
});

describe("isFailedAttempt — failed sends should not poison dedup checks", () => {
  // Helper that produces an outgoing entry with the local_context flag set.
  function failedOutgoing(
    msgType: AuditEntry["msg_type"],
    rid: string,
    flag: "_failed" | "_exception",
    extra?: Record<string, string>,
  ): AuditEntry {
    return {
      ts: 0,
      direction: "outgoing",
      iss: HOME_ISS,
      request_id: rid,
      msg_type: msgType,
      message: {
        iss: HOME_ISS,
        iat: 0,
        request_id: rid,
        msg_type: msgType,
        target_course_id: "COURSE-101",
        target_term: "2026-fall",
        prerequisites_completed: [],
      } as Message,
      jws: "synthetic",
      local_context: { ...(extra ?? {}), [flag]: "400" },
    };
  }

  it("isFailedAttempt detects _failed and _exception markers", () => {
    expect(isFailedAttempt(failedOutgoing("inquiry_request", REQ, "_failed"))).toBe(true);
    expect(isFailedAttempt(failedOutgoing("inquiry_request", REQ, "_exception"))).toBe(true);
    expect(isFailedAttempt(entry({ msg_type: "inquiry_request", direction: "outgoing" }))).toBe(
      false,
    );
  });

  it("hasPriorOutgoing skips failed outgoing entries (regression: 'already sent' false positive)", () => {
    const audit: AuditEntry[] = [
      // First attempt failed (e.g., grade sent before enrollment was set up)
      failedOutgoing("grade_report", REQ, "_failed", { 学生ID: "T-001" }),
    ];
    // The retry should NOT be blocked.
    expect(hasPriorOutgoing(audit, "grade_report", REQ)).toBe(false);
  });

  it("hasPriorOutgoing returns true once a successful outgoing exists, even if a prior failed one is also recorded", () => {
    const audit: AuditEntry[] = [
      failedOutgoing("grade_report", REQ, "_failed"),
      entry({ msg_type: "grade_report", direction: "outgoing" }), // success
    ];
    expect(hasPriorOutgoing(audit, "grade_report", REQ)).toBe(true);
  });

  it("findPriorOutgoingInquiry skips failed inquiry attempts", () => {
    const audit: AuditEntry[] = [
      {
        ...failedOutgoing("inquiry_request", "rid-failed", "_failed"),
        local_context: { 学生ID: "student-001", _failed: "400" },
      },
    ];
    expect(findPriorOutgoingInquiry(audit, "student-001", "COURSE-101", "2026-fall")).toBeNull();
  });

  it("findPriorInquiry skips failed outgoing inquiry attempts (so retry can re-issue request_id)", () => {
    const audit: AuditEntry[] = [
      {
        ...failedOutgoing("inquiry_request", "rid-failed", "_failed"),
        local_context: { 学生ID: "student-001", _failed: "400" },
      },
    ];
    const result = findPriorInquiry(audit, "student-001", "COURSE-101", "2026-fall");
    expect(result.kind).toBe("not_found");
  });

  it("findPriorEnrollment skips failed enrollment_confirmation attempts", () => {
    const audit: AuditEntry[] = [
      {
        ...failedOutgoing("enrollment_confirmation", "rid-failed", "_failed"),
        local_context: { 学生ID: "student-001", _failed: "400" },
      },
    ];
    const result = findPriorEnrollment(audit, "student-001", "COURSE-101", "2026-fall");
    expect(result.kind).toBe("not_found");
  });
});

/**
 * Multi-host scoping: in the multi-host PoC, the same (学生ID, course, term)
 * may legitimately exist in parallel at multiple host institutions. Without
 * peer scoping these would appear to collide; with peer scoping each one is
 * an independent workflow.
 */
describe("multi-host: peer-scoped audit lookups", () => {
  const UNIV_B = "https://univ-b.example";
  const UNIV_C = "https://univ-c.example";

  function outgoingInquiry(
    requestId: string,
    studentId: string,
    courseId: string,
    term: string,
    recipientIss: string,
  ): AuditEntry {
    return {
      ts: 0,
      direction: "outgoing",
      iss: HOME_ISS,
      request_id: requestId,
      msg_type: "inquiry_request",
      message: {
        iss: HOME_ISS,
        iat: 0,
        request_id: requestId,
        msg_type: "inquiry_request",
        target_course_id: courseId,
        target_term: term,
        prerequisites_completed: [],
      },
      jws: "synthetic",
      local_context: { 学生ID: studentId },
      recipient_iss: recipientIss,
    };
  }

  it("findPriorOutgoingInquiry distinguishes peers for the same (学生ID, course, term)", () => {
    const audit: AuditEntry[] = [
      outgoingInquiry("rid-b", "student-001", "COURSE-101", "2026-fall", UNIV_B),
      outgoingInquiry("rid-c", "student-001", "COURSE-101", "2026-fall", UNIV_C),
    ];
    expect(
      findPriorOutgoingInquiry(audit, "student-001", "COURSE-101", "2026-fall", UNIV_B),
    ).toEqual({ request_id: "rid-b" });
    expect(
      findPriorOutgoingInquiry(audit, "student-001", "COURSE-101", "2026-fall", UNIV_C),
    ).toEqual({ request_id: "rid-c" });
  });

  it("findPriorOutgoingInquiry without recipientIss returns the first match (legacy behavior)", () => {
    const audit: AuditEntry[] = [
      outgoingInquiry("rid-b", "student-001", "COURSE-101", "2026-fall", UNIV_B),
      outgoingInquiry("rid-c", "student-001", "COURSE-101", "2026-fall", UNIV_C),
    ];
    const result = findPriorOutgoingInquiry(audit, "student-001", "COURSE-101", "2026-fall");
    expect(result).not.toBeNull();
  });

  it("findPriorInquiry scopes to a recipient when looking up before sending enrollment", () => {
    const audit: AuditEntry[] = [
      outgoingInquiry("rid-b", "student-001", "COURSE-101", "2026-fall", UNIV_B),
      // univ-b says acceptable
      {
        ts: 1,
        direction: "incoming",
        iss: UNIV_B,
        request_id: "rid-b",
        msg_type: "inquiry_response",
        message: {
          iss: UNIV_B,
          iat: 1,
          request_id: "rid-b",
          msg_type: "inquiry_response",
          status: "acceptable",
        },
        jws: "synthetic",
      },
      outgoingInquiry("rid-c", "student-001", "COURSE-101", "2026-fall", UNIV_C),
      // univ-c says not_acceptable
      {
        ts: 2,
        direction: "incoming",
        iss: UNIV_C,
        request_id: "rid-c",
        msg_type: "inquiry_response",
        message: {
          iss: UNIV_C,
          iat: 2,
          request_id: "rid-c",
          msg_type: "inquiry_response",
          status: "not_acceptable",
          reason: "定員超過",
        },
        jws: "synthetic",
      },
    ];
    const forB = findPriorInquiry(audit, "student-001", "COURSE-101", "2026-fall", UNIV_B);
    expect(forB.kind).toBe("found");
    if (forB.kind === "found") {
      expect(forB.request_id).toBe("rid-b");
      expect(forB.inquiry_status).toBe("acceptable");
    }
    const forC = findPriorInquiry(audit, "student-001", "COURSE-101", "2026-fall", UNIV_C);
    expect(forC.kind).toBe("found");
    if (forC.kind === "found") {
      expect(forC.request_id).toBe("rid-c");
      expect(forC.inquiry_status).toBe("not_acceptable");
    }
  });
});
