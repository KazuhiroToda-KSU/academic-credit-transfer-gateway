import { describe, expect, it } from "vitest";
import type { MetricRecord } from "../audit/metrics.js";
import { aggregate } from "./pilot-stats.js";

const base = { gw: "https://univ-a.example", role: "home" as const };

describe("pilot-stats aggregate", () => {
  it("メッセージ数・完了率・リードタイム・ガード・自動化率を集計する", () => {
    const records: MetricRecord[] = [
      {
        ts: 100,
        ...base,
        event: "message_sent",
        msg_type: "enrollment_confirmation",
        request_id: "r1",
        course1: "A",
        term: "2026",
      },
      {
        ts: 100,
        ...base,
        event: "message_sent",
        msg_type: "enrollment_confirmation",
        request_id: "r2",
        course1: "A",
        term: "2026",
      },
      {
        ts: 4100,
        ...base,
        event: "message_accepted",
        msg_type: "grade_report",
        request_id: "r1",
        course1: "A",
        term: "2026",
      },
      { ts: 90, ...base, event: "message_rejected", error: "course_not_offered" },
      { ts: 90, ...base, event: "send_failed", error: "aud_mismatch", status: 400 },
      {
        ts: 95,
        gw: "https://univ-b.example",
        role: "host",
        event: "course_confirm",
        chosen_course1: "A",
        inferred_course1: "A",
        auto: true,
        term: "2026",
      },
      {
        ts: 96,
        gw: "https://univ-b.example",
        role: "host",
        event: "course_confirm",
        chosen_course1: "B",
        inferred_course1: "A",
        auto: false,
        term: "2026",
      },
    ];
    const s = aggregate(records);
    expect(s.messages.sent.enrollment_confirmation).toBe(2);
    expect(s.messages.rejected.course_not_offered).toBe(1);
    expect(s.messages.send_failed.aud_mismatch).toBe(1);
    expect(s.workflows.enrollments_sent).toBe(2);
    expect(s.workflows.grades_completed).toBe(1);
    expect(s.workflows.completion_rate).toBe("50.0%");
    expect(s.workflows.lead_time_sec.p50).toBe(4000);
    expect(s.course_confirm).toMatchObject({ total: 2, auto: 1, manual: 1, auto_rate: "50.0%" });
    expect(s.gateways).toEqual(["https://univ-a.example", "https://univ-b.example"]);
  });
});
