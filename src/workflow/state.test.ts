import { describe, expect, it } from "vitest";
import type { AuditEntry } from "../audit/jsonl.js";
import type { Message } from "../messages/index.js";
import {
  deriveWorkflowState,
  hasMatchingOutgoing,
  isDuplicateMessage,
  isValidTransition,
  nextTempStudentId,
  resolveLocalContextForIncoming,
} from "./state.js";

const REQ = "0a4d8f12-7c63-4a9b-8e12-3b5d9c2a4f1b";

/** The partner of every entry unless a test says otherwise. */
const PEER = "https://univ-b.example";

function entry(
  partial: Pick<AuditEntry, "msg_type" | "direction"> &
    Partial<Pick<AuditEntry, "request_id" | "local_context">> & { peer?: string },
): AuditEntry {
  const peer = partial.peer ?? PEER;
  return {
    ts: 0,
    direction: partial.direction,
    // Incoming: the partner signed it. Outgoing: we signed it and sent it to the partner.
    iss: partial.direction === "incoming" ? peer : "https://univ-a.example",
    request_id: partial.request_id ?? REQ,
    msg_type: partial.msg_type,
    message: { request_id: REQ, aud: peer } as unknown as Message,
    jws: "x",
    ...(partial.local_context ? { local_context: partial.local_context } : {}),
  };
}

describe("deriveWorkflowState", () => {
  it("returns INIT for an empty trail", () => {
    expect(deriveWorkflowState([], REQ)).toBe("INIT");
  });

  it("returns ENROLLED after enrollment_confirmation", () => {
    expect(
      deriveWorkflowState(
        [entry({ msg_type: "enrollment_confirmation", direction: "incoming" })],
        REQ,
      ),
    ).toBe("ENROLLED");
  });

  it("returns COMPLETED after enrollment_confirmation + grade_report", () => {
    expect(
      deriveWorkflowState(
        [
          entry({ msg_type: "enrollment_confirmation", direction: "outgoing" }),
          entry({ msg_type: "grade_report", direction: "incoming" }),
        ],
        REQ,
      ),
    ).toBe("COMPLETED");
  });

  it("returns CANCELLED after enrollment_cancellation", () => {
    expect(
      deriveWorkflowState(
        [
          entry({ msg_type: "enrollment_confirmation", direction: "outgoing" }),
          entry({ msg_type: "enrollment_cancellation", direction: "outgoing" }),
        ],
        REQ,
      ),
    ).toBe("CANCELLED");
  });

  it("ignores entries for other request_ids", () => {
    expect(
      deriveWorkflowState(
        [
          entry({
            msg_type: "grade_report",
            direction: "incoming",
            request_id: "other",
          }),
        ],
        REQ,
      ),
    ).toBe("INIT");
  });
});

describe("isDuplicateMessage", () => {
  it("returns false on an empty trail", () => {
    expect(isDuplicateMessage([], REQ, "enrollment_confirmation", "incoming")).toBe(false);
  });

  it("detects an exact (request_id, msg_type, direction) match", () => {
    const trail = [entry({ msg_type: "enrollment_confirmation", direction: "incoming" })];
    expect(isDuplicateMessage(trail, REQ, "enrollment_confirmation", "incoming")).toBe(true);
  });

  it("does not consider a different direction a duplicate", () => {
    const trail = [entry({ msg_type: "enrollment_confirmation", direction: "outgoing" })];
    expect(isDuplicateMessage(trail, REQ, "enrollment_confirmation", "incoming")).toBe(false);
  });

  it("does not consider a different msg_type a duplicate", () => {
    const trail = [entry({ msg_type: "enrollment_confirmation", direction: "incoming" })];
    expect(isDuplicateMessage(trail, REQ, "grade_report", "incoming")).toBe(false);
  });
});

describe("hasMatchingOutgoing", () => {
  it("rejects inquiry_response with no prior outgoing inquiry_request", () => {
    expect(hasMatchingOutgoing([], REQ, "inquiry_response", PEER)).toBe(false);
  });

  it("accepts inquiry_response when matching outgoing inquiry_request exists", () => {
    const trail = [entry({ msg_type: "inquiry_request", direction: "outgoing" })];
    expect(hasMatchingOutgoing(trail, REQ, "inquiry_response", PEER)).toBe(true);
  });

  it("rejects inquiry_response when outgoing inquiry_request has different request_id", () => {
    const trail = [
      entry({
        msg_type: "inquiry_request",
        direction: "outgoing",
        request_id: "other",
      }),
    ];
    expect(hasMatchingOutgoing(trail, REQ, "inquiry_response", PEER)).toBe(false);
  });

  it("rejects grade_report with no prior outgoing enrollment_confirmation", () => {
    expect(hasMatchingOutgoing([], REQ, "grade_report", PEER)).toBe(false);
  });

  it("accepts grade_report when matching outgoing enrollment_confirmation exists", () => {
    const trail = [entry({ msg_type: "enrollment_confirmation", direction: "outgoing" })];
    expect(hasMatchingOutgoing(trail, REQ, "grade_report", PEER)).toBe(true);
  });

  it("does not require prior outgoing for inquiry_request / enrollment_confirmation (host receives them as the first message)", () => {
    expect(hasMatchingOutgoing([], REQ, "inquiry_request", PEER)).toBe(true);
    expect(hasMatchingOutgoing([], REQ, "enrollment_confirmation", PEER)).toBe(true);
  });

  const OTHER = "https://univ-c.example";

  it("rejects grade_report signed by a partner other than the one the enrollment was sent to", () => {
    const trail = [entry({ msg_type: "enrollment_confirmation", direction: "outgoing" })];
    expect(hasMatchingOutgoing(trail, REQ, "grade_report", OTHER)).toBe(false);
  });

  it("rejects inquiry_response signed by a partner other than the one the inquiry was sent to", () => {
    const trail = [entry({ msg_type: "inquiry_request", direction: "outgoing" })];
    expect(hasMatchingOutgoing(trail, REQ, "inquiry_response", OTHER)).toBe(false);
  });

  it("accepts enrollment_cancellation from the partner of the workflow, in either direction", () => {
    const sent = [entry({ msg_type: "enrollment_confirmation", direction: "outgoing" })];
    const received = [entry({ msg_type: "enrollment_confirmation", direction: "incoming" })];
    expect(hasMatchingOutgoing(sent, REQ, "enrollment_cancellation", PEER)).toBe(true);
    expect(hasMatchingOutgoing(received, REQ, "enrollment_cancellation", PEER)).toBe(true);
  });

  it("rejects enrollment_cancellation from a partner that is not part of the workflow", () => {
    const trail = [
      entry({ msg_type: "enrollment_confirmation", direction: "outgoing" }),
      entry({ msg_type: "enrollment_confirmation", direction: "incoming" }),
    ];
    expect(hasMatchingOutgoing(trail, REQ, "enrollment_cancellation", OTHER)).toBe(false);
  });
});

describe("isValidTransition", () => {
  it("allows enrollment_confirmation only in INIT", () => {
    expect(isValidTransition("INIT", "enrollment_confirmation")).toBe(true);
    expect(isValidTransition("ENROLLED", "enrollment_confirmation")).toBe(false);
    expect(isValidTransition("COMPLETED", "enrollment_confirmation")).toBe(false);
  });

  it("allows grade_report only after ENROLLED", () => {
    expect(isValidTransition("INIT", "grade_report")).toBe(false);
    expect(isValidTransition("ENROLLED", "grade_report")).toBe(true);
    expect(isValidTransition("COMPLETED", "grade_report")).toBe(false);
  });

  it("allows enrollment_cancellation in INIT or ENROLLED", () => {
    expect(isValidTransition("INIT", "enrollment_cancellation")).toBe(true);
    expect(isValidTransition("ENROLLED", "enrollment_cancellation")).toBe(true);
    expect(isValidTransition("CANCELLED", "enrollment_cancellation")).toBe(false);
  });

  it("allows protocol_error in any state", () => {
    for (const s of ["INIT", "ENROLLED", "COMPLETED", "CANCELLED"] as const) {
      expect(isValidTransition(s, "protocol_error")).toBe(true);
    }
  });
});

describe("nextTempStudentId", () => {
  it("returns prefix + 001 on an empty audit", () => {
    expect(nextTempStudentId([], "T-")).toBe("T-001");
  });

  it("returns max(seq)+1 considering only matching prefix", () => {
    const audit: AuditEntry[] = [
      entry({
        msg_type: "inquiry_request",
        direction: "incoming",
        local_context: { 学生ID: "T-003" },
      }),
      entry({
        msg_type: "inquiry_request",
        direction: "incoming",
        request_id: "other-1",
        local_context: { 学生ID: "T-007" },
      }),
      entry({
        msg_type: "inquiry_request",
        direction: "outgoing",
        request_id: "other-2",
        local_context: { 学生ID: "student-001" }, // different prefix, ignored
      }),
    ];
    expect(nextTempStudentId(audit, "T-")).toBe("T-008");
  });

  it("works with custom prefix", () => {
    const audit: AuditEntry[] = [
      entry({
        msg_type: "inquiry_request",
        direction: "incoming",
        local_context: { 学生ID: "B-2026-042" },
      }),
    ];
    expect(nextTempStudentId(audit, "B-2026-")).toBe("B-2026-043");
  });
});

describe("resolveLocalContextForIncoming", () => {
  it("reuses own outgoing local_context when same request_id (home receives reply)", () => {
    const audit: AuditEntry[] = [
      entry({
        msg_type: "inquiry_request",
        direction: "outgoing",
        local_context: { 学生ID: "2024001" },
      }),
    ];
    expect(resolveLocalContextForIncoming(audit, REQ, "T-")).toEqual({
      学生ID: "2024001",
    });
  });

  it("reuses prior incoming local_context when same request_id (host receives subsequent message)", () => {
    const audit: AuditEntry[] = [
      entry({
        msg_type: "inquiry_request",
        direction: "incoming",
        local_context: { 学生ID: "T-005" },
      }),
    ];
    expect(resolveLocalContextForIncoming(audit, REQ, "T-")).toEqual({
      学生ID: "T-005",
    });
  });

  it("assigns a fresh temp student ID on the first incoming message of a workflow", () => {
    const audit: AuditEntry[] = [
      entry({
        msg_type: "inquiry_request",
        direction: "incoming",
        request_id: "other",
        local_context: { 学生ID: "T-001" },
      }),
    ];
    expect(resolveLocalContextForIncoming(audit, REQ, "T-")).toEqual({
      学生ID: "T-002",
    });
  });
});
