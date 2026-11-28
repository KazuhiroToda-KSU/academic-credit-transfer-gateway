import { describe, expect, it } from "vitest";
import { enabledCsvKinds, sendableCsvKindsForRole } from "./csv-page.js";

describe("enabledCsvKinds", () => {
  it("returns all 5 kinds when enabledMsgTypes is undefined", () => {
    expect(enabledCsvKinds({})).toEqual([
      "inquiry-request",
      "inquiry-response",
      "enrollment",
      "enrollment-cancellation",
      "grade",
    ]);
  });

  it("filters down to kinds whose msg_type is in the allowlist", () => {
    expect(
      enabledCsvKinds({
        enabledMsgTypes: ["enrollment_confirmation", "grade_report"],
      }),
    ).toEqual(["enrollment", "grade"]);
  });

  it("returns [] when enabledMsgTypes is an empty array", () => {
    expect(enabledCsvKinds({ enabledMsgTypes: [] })).toEqual([]);
  });
});

describe("sendableCsvKindsForRole", () => {
  it("returns [] when no role is configured (legacy / generic UI)", () => {
    expect(sendableCsvKindsForRole({})).toEqual([]);
    expect(sendableCsvKindsForRole({ enabledMsgTypes: ["grade_report"] })).toEqual([]);
  });

  it("home role priority: inquiry-request, enrollment, enrollment-cancellation", () => {
    expect(sendableCsvKindsForRole({ role: "home" })).toEqual([
      "inquiry-request",
      "enrollment",
      "enrollment-cancellation",
    ]);
  });

  it("host role priority: inquiry-response, grade, enrollment-cancellation", () => {
    expect(sendableCsvKindsForRole({ role: "host" })).toEqual([
      "inquiry-response",
      "grade",
      "enrollment-cancellation",
    ]);
  });

  it("home + pilot enabled set (no inquiry) → enrollment first, cancellation second", () => {
    expect(
      sendableCsvKindsForRole({
        role: "home",
        enabledMsgTypes: ["enrollment_confirmation", "grade_report", "enrollment_cancellation"],
      }),
    ).toEqual(["enrollment", "enrollment-cancellation"]);
  });

  it("host + pilot enabled set → grade first, cancellation second", () => {
    expect(
      sendableCsvKindsForRole({
        role: "host",
        enabledMsgTypes: ["enrollment_confirmation", "grade_report", "enrollment_cancellation"],
      }),
    ).toEqual(["grade", "enrollment-cancellation"]);
  });

  it("intersection result preserves the role's priority order", () => {
    // host's full priority is inquiry-response, grade, enrollment-cancellation.
    // If the enabled set is just [enrollment_cancellation, grade_report], the
    // returned order must reflect the role priority (grade before cancellation),
    // NOT the enabled list's order.
    expect(
      sendableCsvKindsForRole({
        role: "host",
        enabledMsgTypes: ["enrollment_cancellation", "grade_report"],
      }),
    ).toEqual(["grade", "enrollment-cancellation"]);
  });
});
