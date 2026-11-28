import { describe, expect, it } from "vitest";
import { cardDirections, gradeShortcutStage } from "./dashboard.js";

/**
 * Role-driven simplification of the message-stats cards. The protocol
 * fixes who sends what, so a role-fixed Gateway only participates in one
 * direction per type — the other column is permanently 0 and is hidden.
 */
describe("cardDirections", () => {
  it("role unset (相互) → both columns for every type", () => {
    for (const t of [
      "inquiry_request",
      "inquiry_response",
      "enrollment_confirmation",
      "grade_report",
    ] as const) {
      expect(cardDirections(undefined, t)).toEqual({ received: true, sent: true });
    }
  });

  describe("home: sends inquiry_request & enrollment, receives the rest", () => {
    it("enrollment_confirmation → sent only", () => {
      expect(cardDirections("home", "enrollment_confirmation")).toEqual({
        received: false,
        sent: true,
      });
    });
    it("inquiry_request → sent only", () => {
      expect(cardDirections("home", "inquiry_request")).toEqual({ received: false, sent: true });
    });
    it("grade_report → received only", () => {
      expect(cardDirections("home", "grade_report")).toEqual({ received: true, sent: false });
    });
    it("inquiry_response → received only", () => {
      expect(cardDirections("home", "inquiry_response")).toEqual({ received: true, sent: false });
    });
  });

  describe("host: mirror of home", () => {
    it("enrollment_confirmation → received only", () => {
      expect(cardDirections("host", "enrollment_confirmation")).toEqual({
        received: true,
        sent: false,
      });
    });
    it("grade_report → sent only", () => {
      expect(cardDirections("host", "grade_report")).toEqual({ received: false, sent: true });
    });
    it("inquiry_request → received only", () => {
      expect(cardDirections("host", "inquiry_request")).toEqual({ received: true, sent: false });
    });
    it("inquiry_response → sent only", () => {
      expect(cardDirections("host", "inquiry_response")).toEqual({ received: false, sent: true });
    });
  });
});

/**
 * 受講中 tile drill-down resolution. 受講中 aggregates `grade_pending`
 * (home: waiting to receive a grade_report) and `grade_to_send`
 * (host: needs to send a grade_report). Those two stages are
 * role-exclusive, so the link target must depend on the Gateway's role
 * — the original bug pointed every Gateway at `grade_pending`, which
 * sent a host Gateway to the wrong (empty) list.
 */
describe("gradeShortcutStage", () => {
  it("home role → grade_pending when it has workflows", () => {
    expect(gradeShortcutStage("home", { grade_pending: 3, grade_to_send: 0 })).toBe(
      "grade_pending",
    );
  });

  it("host role → grade_to_send when it has workflows", () => {
    expect(gradeShortcutStage("host", { grade_pending: 0, grade_to_send: 5 })).toBe(
      "grade_to_send",
    );
  });

  it("home role with zero pending → null (no link to an empty list)", () => {
    expect(gradeShortcutStage("home", { grade_pending: 0, grade_to_send: 0 })).toBeNull();
  });

  it("host role with zero to-send → null", () => {
    expect(gradeShortcutStage("host", { grade_pending: 0, grade_to_send: 0 })).toBeNull();
  });

  it("home role ignores grade_to_send entirely (its peer's stage)", () => {
    // A home Gateway should never have grade_to_send workflows, but even
    // if the data is dirty, role wins and we point at grade_pending.
    expect(gradeShortcutStage("home", { grade_pending: 2, grade_to_send: 9 })).toBe(
      "grade_pending",
    );
  });

  describe("role unset (generic Gateway) → fall back to whichever side is populated", () => {
    it("only grade_pending populated → grade_pending", () => {
      expect(gradeShortcutStage(undefined, { grade_pending: 4, grade_to_send: 0 })).toBe(
        "grade_pending",
      );
    });

    it("only grade_to_send populated → grade_to_send", () => {
      expect(gradeShortcutStage(undefined, { grade_pending: 0, grade_to_send: 4 })).toBe(
        "grade_to_send",
      );
    });

    it("both populated (true bidirectional) → null (no single correct target)", () => {
      expect(gradeShortcutStage(undefined, { grade_pending: 4, grade_to_send: 4 })).toBeNull();
    });

    it("neither populated → null", () => {
      expect(gradeShortcutStage(undefined, { grade_pending: 0, grade_to_send: 0 })).toBeNull();
    });
  });
});
