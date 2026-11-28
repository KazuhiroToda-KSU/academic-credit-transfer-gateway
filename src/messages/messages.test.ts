import { describe, expect, it } from "vitest";
import { Message } from "./index.js";

const baseHeader = {
  iss: "univ-a.example",
  aud: "univ-b.example",
  iat: 1_700_000_000,
  request_id: "11111111-2222-4333-8444-555555555555",
};

describe("Message discriminated union", () => {
  it("parses a valid inquiry_request", () => {
    const result = Message.safeParse({
      ...baseHeader,
      msg_type: "inquiry_request",
      target_course_id: "CS101",
      target_term: "2026-fall",
      prerequisites_completed: ["MATH-101"],
    });
    expect(result.success).toBe(true);
  });

  it("parses a valid inquiry_response with status=acceptable", () => {
    const result = Message.safeParse({
      ...baseHeader,
      msg_type: "inquiry_response",
      status: "acceptable",
    });
    expect(result.success).toBe(true);
  });

  it("rejects an inquiry_response with an unknown status", () => {
    const result = Message.safeParse({
      ...baseHeader,
      msg_type: "inquiry_response",
      status: "maybe",
    });
    expect(result.success).toBe(false);
  });

  it("rejects a missing request_id", () => {
    const result = Message.safeParse({
      iss: "univ-a.example",
      aud: "univ-b.example",
      iat: 1_700_000_000,
      msg_type: "inquiry_request",
      target_course_id: "CS101",
      target_term: "2026-fall",
      prerequisites_completed: ["MATH-101"],
    });
    expect(result.success).toBe(false);
  });

  it("rejects an inquiry_request that leaks a student pseudonym (data minimization)", () => {
    // The schema does not declare student_shared_id on inquiry_request, so it must
    // either be ignored (zod default) or rejected (strict mode). Either way it
    // must NEVER be persisted as part of the canonical message.
    const result = Message.safeParse({
      ...baseHeader,
      msg_type: "inquiry_request",
      target_course_id: "CS101",
      target_term: "2026-fall",
      prerequisites_completed: ["MATH-101"],
      student_shared_id: "ePTID-leaked-here",
    });
    // Default zod is lax (extra keys ignored). This test documents that
    // behavior; tightening to strict mode is tracked in spec/messages.md.
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data).not.toHaveProperty("student_shared_id");
    }
  });

  it("parses a valid enrollment_confirmation", () => {
    const result = Message.safeParse({
      ...baseHeader,
      msg_type: "enrollment_confirmation",
      student_shared_id: "abc@univ-a.example",
      target_course_id: "EDU101",
      target_term: "2026-fall",
    });
    expect(result.success).toBe(true);
  });

  it("rejects an enrollment_confirmation missing target_course_id", () => {
    const result = Message.safeParse({
      ...baseHeader,
      msg_type: "enrollment_confirmation",
      student_shared_id: "abc@univ-a.example",
      target_term: "2026-fall",
    });
    expect(result.success).toBe(false);
  });

  it("parses a valid grade_report (minimal — spec v2: 素点+相関キーのみ)", () => {
    const result = Message.safeParse({
      ...baseHeader,
      msg_type: "grade_report",
      score: 85,
      target_course_id: "EDU101",
      target_term: "2026-fall",
    });
    expect(result.success).toBe(true);
  });

  it("rejects a grade_report carrying 合否/単位数/評価日 as declared fields? — lax mode ignores them", () => {
    const result = Message.safeParse({
      ...baseHeader,
      msg_type: "grade_report",
      score: 85,
      target_course_id: "EDU101",
      target_term: "2026-fall",
      credits: 2,
      passed: true,
      evaluation_date: "2027-02-15",
    });
    // Legacy fields are no longer part of the schema — zod lax mode strips
    // them, so they can never be persisted as canonical message content.
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data).not.toHaveProperty("passed");
      expect(result.data).not.toHaveProperty("credits");
      expect(result.data).not.toHaveProperty("evaluation_date");
    }
  });

  it("rejects a grade_report missing the correlation-key course/term", () => {
    const result = Message.safeParse({
      ...baseHeader,
      msg_type: "grade_report",
      score: 85,
    });
    expect(result.success).toBe(false);
  });

  it("parses a grade_report with optional carry-along fields", () => {
    const result = Message.safeParse({
      ...baseHeader,
      msg_type: "grade_report",
      score: 85,
      student_shared_id: "abc@univ-a.example",
      target_course_id: "EDU101",
      target_term: "2026-fall",
      badge_name: "Educational Practice 101",
      feedback: "優秀な学習成果でした",
      hash: "sha256:abcdef",
    });
    expect(result.success).toBe(true);
  });

  it("parses a protocol_error", () => {
    const result = Message.safeParse({
      ...baseHeader,
      msg_type: "protocol_error",
      error_code: "invalid_signature",
      error_message: "JWS verification failed: kid not found in agreement list",
    });
    expect(result.success).toBe(true);
  });
});
