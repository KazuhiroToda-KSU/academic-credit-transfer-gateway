import { describe, expect, it } from "vitest";
import {
  type EnrollmentCancellationCsvRow,
  enrollmentCancellationToRow,
  parseEnrollmentCancellationCsv,
  rowToEnrollmentCancellation,
  serializeEnrollmentCancellationCsv,
} from "./enrollment-cancellation.js";
import {
  type EnrollmentCsvRow,
  enrollmentConfirmationToRow,
  parseEnrollmentCsv,
  rowToEnrollmentConfirmation,
  serializeEnrollmentCsv,
} from "./enrollment.js";
import {
  type GradeCsvRow,
  gradeReportToRow,
  parseGradeCsv,
  rowToGradeReport,
  serializeGradeCsv,
} from "./grade.js";
import {
  type InquiryRequestCsvRow,
  inquiryRequestToRow,
  parseInquiryRequestCsv,
  rowToInquiryRequest,
  serializeInquiryRequestCsv,
} from "./inquiry-request.js";
import {
  type InquiryResponseCsvRow,
  inquiryResponseToRow,
  parseInquiryResponseCsv,
  rowToInquiryResponse,
  serializeInquiryResponseCsv,
} from "./inquiry-response.js";

const HOME_ISS = "https://univ-a.example";
const HOST_ISS = "https://univ-b.example";

const ENROLLMENT_CSV_SAMPLE = `相手機関,学生ID,姓,名,メールアドレス,学認subjectId,コースID,年度
https://univ-b.example,s2024001,山田,太郎,yamada-taro@univ-a.example,a4b8c2d1e7f3@univ-a.example,EDU101,2026-fall
https://univ-c.example,s2024002,佐藤,花子,sato-hanako@univ-a.example,b5c9d3e2f8a4@univ-a.example,EDU101,2026-fall
`;

const GRADE_CSV_SAMPLE = `相手機関,学生ID,姓,名,バッジ名,コースID,コース名,年度,素点,フィードバック,ハッシュ,単位数,合否
https://univ-b.example,s2024001,山田,太郎,Educational Practice 101,EDU101,教育実践基礎,2026-fall,85,優秀でした,sha256:abc,2,true
`;

describe("enrollment CSV", () => {
  it("parses an 8-column CSV with two rows including 相手機関", () => {
    const rows = parseEnrollmentCsv(ENROLLMENT_CSV_SAMPLE);
    expect(rows).toHaveLength(2);
    expect(rows[0]?.相手機関).toBe("https://univ-b.example");
    expect(rows[1]?.相手機関).toBe("https://univ-c.example");
    expect(rows[0]?.学生ID).toBe("s2024001");
    expect(rows[0]?.学認subjectId).toBe("a4b8c2d1e7f3@univ-a.example");
  });

  it("rejects a row missing 学認subjectId", () => {
    const bad = `相手機関,学生ID,姓,名,メールアドレス,学認subjectId,コースID,年度
https://univ-b.example,s2024001,山田,太郎,y@x,,EDU101,2026-fall
`;
    expect(() => parseEnrollmentCsv(bad)).toThrow();
  });

  it("round-trips: parse → serialize → parse", () => {
    const rows = parseEnrollmentCsv(ENROLLMENT_CSV_SAMPLE);
    const csv = serializeEnrollmentCsv(rows);
    const reparsed = parseEnrollmentCsv(csv);
    expect(reparsed).toEqual(rows);
  });

  it("converts a row to a signed-ready EnrollmentConfirmation (相手機関 is routing-only)", () => {
    const row = parseEnrollmentCsv(ENROLLMENT_CSV_SAMPLE)[0] as EnrollmentCsvRow;
    const { message, local_context } = rowToEnrollmentConfirmation(row, {
      iss: HOME_ISS,
      aud: HOST_ISS,
      iat: 1782864000,
      request_id: "0a4d8f12-7c63-4a9b-8e12-3b5d9c2a4f1b",
    });
    expect(message).toEqual({
      iss: HOME_ISS,
      aud: HOST_ISS,
      iat: 1782864000,
      request_id: "0a4d8f12-7c63-4a9b-8e12-3b5d9c2a4f1b",
      msg_type: "enrollment_confirmation",
      student_shared_id: "a4b8c2d1e7f3@univ-a.example",
      student_email: "yamada-taro@univ-a.example",
      target_course_id: "EDU101",
      target_term: "2026-fall",
    });
    expect(message).not.toHaveProperty("相手機関");
    // v2 既定: 氏名は wire にも local_context にも残らない。
    expect(message).not.toHaveProperty("student_display_name");
    expect(local_context).toEqual({ 学生ID: "s2024001" });
  });

  it("sendStudentName 有効時のみ 姓+名 が student_display_name として送られる", () => {
    const row = parseEnrollmentCsv(ENROLLMENT_CSV_SAMPLE)[0] as EnrollmentCsvRow;
    const { message } = rowToEnrollmentConfirmation(row, {
      iss: HOME_ISS,
      aud: HOST_ISS,
      iat: 1782864000,
      sendStudentName: true,
    });
    expect(message.student_display_name).toBe(`${row.姓} ${row.名}`);

    // 受信側エクスポート: display name を 姓/名 に分割して復元
    const exported = enrollmentConfirmationToRow(message, { 学生ID: "T-001", 相手機関: HOME_ISS });
    expect(exported.姓).toBe(row.姓);
    expect(exported.名).toBe(row.名);
  });

  it("converts a received message back to a CSV row using the caller-supplied 学生ID + sender iss", () => {
    const row = enrollmentConfirmationToRow(
      {
        iss: HOME_ISS,
        aud: HOST_ISS,
        iat: 1782864000,
        request_id: "0a4d8f12-7c63-4a9b-8e12-3b5d9c2a4f1b",
        msg_type: "enrollment_confirmation",
        student_shared_id: "a4b8c2d1e7f3@univ-a.example",
        student_email: "yamada-taro@univ-a.example",
        target_course_id: "EDU101",
        target_term: "2026-fall",
      },
      { 学生ID: "T-001", 相手機関: HOME_ISS },
    );
    expect(row.相手機関).toBe(HOME_ISS);
    expect(row.学生ID).toBe("T-001");
    // v2: 氏名は wire に乗らないため常に blank。
    expect(row.姓).toBe("");
    expect(row.名).toBe("");
    expect(row.学認subjectId).toBe("a4b8c2d1e7f3@univ-a.example");
    expect(row.コースID).toBe("EDU101");
  });
});

describe("grade CSV", () => {
  it("parses a 13-column CSV including 相手機関", () => {
    const rows = parseGradeCsv(GRADE_CSV_SAMPLE);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.相手機関).toBe("https://univ-b.example");
    expect(rows[0]?.素点).toBe("85");
    expect(rows[0]?.単位数).toBe("2");
  });

  it("ignores 単位数/合否 values at the message-build step (v2: legacy columns)", () => {
    const row = parseGradeCsv(GRADE_CSV_SAMPLE.replace(",2,", ",abc,"))[0] as GradeCsvRow;
    const { message } = rowToGradeReport(row, {
      iss: HOST_ISS,
      aud: HOME_ISS,
      request_id: "0a4d8f12-7c63-4a9b-8e12-3b5d9c2a4f1b",
    });
    expect(message).not.toHaveProperty("credits");
    expect(message).not.toHaveProperty("passed");
  });

  it("rejects a 素点 outside [0, 100] at PARSE time, before any correlation check", () => {
    expect(() => parseGradeCsv(GRADE_CSV_SAMPLE.replace(",85,", ",150,"))).toThrow(/素点は 0〜100/);
    expect(() => parseGradeCsv(GRADE_CSV_SAMPLE.replace(",85,", ",-5,"))).toThrow(/素点は 0〜100/);
    expect(() => parseGradeCsv(GRADE_CSV_SAMPLE.replace(",85,", ",abc,"))).toThrow(/素点は 0〜100/);
  });

  it("parse error names the offending line and 学生ID", () => {
    expect(() => parseGradeCsv(GRADE_CSV_SAMPLE.replace(",85,", ",150,"))).toThrow(
      /2 行目 \(学生ID=s2024001\)/,
    );
  });

  it("accepts boundary 素点 values 0 and 100 at parse time", () => {
    expect(parseGradeCsv(GRADE_CSV_SAMPLE.replace(",85,", ",0,"))[0]?.素点).toBe("0");
    expect(parseGradeCsv(GRADE_CSV_SAMPLE.replace(",85,", ",100,"))[0]?.素点).toBe("100");
  });

  it("rowToGradeReport still range-checks 素点 as a belt (rows built outside parseGradeCsv)", () => {
    const row = { ...(parseGradeCsv(GRADE_CSV_SAMPLE)[0] as GradeCsvRow), 素点: "110" };
    expect(() =>
      rowToGradeReport(row, {
        iss: HOST_ISS,
        aud: HOME_ISS,
        request_id: "0a4d8f12-7c63-4a9b-8e12-3b5d9c2a4f1b",
      }),
    ).toThrow(/素点/);
  });

  it("converts a row to a GradeReport with optional carry-along", () => {
    const row = parseGradeCsv(GRADE_CSV_SAMPLE)[0] as GradeCsvRow;
    const { message, local_context } = rowToGradeReport(row, {
      iss: HOST_ISS,
      aud: HOME_ISS,
      iat: 1789689600,
      request_id: "0a4d8f12-7c63-4a9b-8e12-3b5d9c2a4f1b",
      student_shared_id: "s2024001@univ-a.example",
    });
    expect(message.score).toBe(85);
    expect(message.student_shared_id).toBe("s2024001@univ-a.example");
    expect(message.target_course_id).toBe("EDU101");
    expect(message.target_term).toBe("2026-fall");
    expect(message.badge_name).toBe("Educational Practice 101");
    expect(message.feedback).toBe("優秀でした");
    expect(message.hash).toBe("sha256:abc");
    expect(message).not.toHaveProperty("相手機関");
    // Grade rows are produced by the host LMS, so 姓/名 may not match the
    // home institution's records. Only 学生ID is meaningful here for the
    // host's internal join.
    expect(local_context).toEqual({ 学生ID: "s2024001" });
  });

  it("renders a CSV row from a received GradeReport, with looked-up 学生ID + sender iss", () => {
    const row = gradeReportToRow(
      {
        iss: HOST_ISS,
        aud: HOME_ISS,
        iat: 1789689600,
        request_id: "0a4d8f12-7c63-4a9b-8e12-3b5d9c2a4f1b",
        msg_type: "grade_report",
        score: 85,
        target_course_id: "EDU101",
        target_term: "2026-fall",
      },
      { 学生ID: "s2024001", 相手機関: HOST_ISS },
    );
    expect(row.相手機関).toBe(HOST_ISS);
    expect(row.学生ID).toBe("s2024001");
    expect(row.素点).toBe("85");
    // v2: 合否・単位数は wire に乗らない — 常に blank。
    expect(row.合否).toBe("");
    expect(row.単位数).toBe("");
  });
});

const INQUIRY_REQUEST_CSV_SAMPLE = `相手機関,学生ID,コースID,年度,修得済み前提単位
https://univ-b.example,student-001,COURSE-101,2026-fall,MATH-101;MATH-102
https://univ-c.example,student-002,COURSE-101,2026-fall,MATH-101
https://univ-b.example,student-003,COURSE-202,2026-fall,
`;

describe("inquiry-request CSV", () => {
  it("parses a 5-column CSV including 相手機関 routing key", () => {
    const rows = parseInquiryRequestCsv(INQUIRY_REQUEST_CSV_SAMPLE);
    expect(rows).toHaveLength(3);
    expect(rows[0]?.相手機関).toBe("https://univ-b.example");
    expect(rows[1]?.相手機関).toBe("https://univ-c.example");
    expect(rows[0]?.学生ID).toBe("student-001");
    expect(rows[0]?.修得済み前提単位).toBe("MATH-101;MATH-102");
    expect(rows[2]?.修得済み前提単位).toBe("");
  });

  it("rejects an enrollment-shaped CSV uploaded under inquiry-request kind (header check)", () => {
    // Regression: previously, an enrollment.csv uploaded with メッセージ種別
    // = 履修照会 would silently parse because the shared columns (学生ID,
    // コースID, 年度) were present and 修得済み前提単位 had a default.
    const enrollmentShaped = `学生ID,姓,名,メールアドレス,学認subjectId,コースID,年度
student-001,山田,太郎,a@b.example,sub@b.example,COURSE-101,2026-fall
`;
    expect(() => parseInquiryRequestCsv(enrollmentShaped)).toThrow(/履修照会.*ヘッダ.*不正/);
  });

  it("rejects a row missing 学生ID", () => {
    const bad = `相手機関,学生ID,コースID,年度,修得済み前提単位
https://univ-b.example,,COURSE-101,2026-fall,MATH-101
`;
    expect(() => parseInquiryRequestCsv(bad)).toThrow();
  });

  it("rejects a row missing 相手機関", () => {
    const bad = `相手機関,学生ID,コースID,年度,修得済み前提単位
,student-001,COURSE-101,2026-fall,MATH-101
`;
    expect(() => parseInquiryRequestCsv(bad)).toThrow();
  });

  it("converts a row to a signed-ready InquiryRequest, NO student PII flows", () => {
    const row = parseInquiryRequestCsv(INQUIRY_REQUEST_CSV_SAMPLE)[0] as InquiryRequestCsvRow;
    const { message, local_context } = rowToInquiryRequest(row, {
      iss: HOME_ISS,
      iat: 1782000000,
      request_id: "11111111-2222-4333-8444-555555555555",
    });
    expect(message).toEqual({
      iss: HOME_ISS,
      iat: 1782000000,
      request_id: "11111111-2222-4333-8444-555555555555",
      msg_type: "inquiry_request",
      target_course_id: "COURSE-101",
      target_term: "2026-fall",
      prerequisites_completed: ["MATH-101", "MATH-102"],
    });
    // Critical: neither 学生ID nor 相手機関 flow in the protocol payload
    // (data minimization; 相手機関 is routing-only).
    expect(message).not.toHaveProperty("学生ID");
    expect(message).not.toHaveProperty("相手機関");
    expect(local_context).toEqual({ 学生ID: "student-001" });
  });

  it("treats an empty 修得済み前提単位 cell as zero completions", () => {
    const row = parseInquiryRequestCsv(INQUIRY_REQUEST_CSV_SAMPLE)[2] as InquiryRequestCsvRow;
    const { message } = rowToInquiryRequest(row, { iss: HOME_ISS });
    expect(message.prerequisites_completed).toEqual([]);
  });

  it("accepts both ASCII ; and full-width ； as separators", () => {
    const csv = `相手機関,学生ID,コースID,年度,修得済み前提単位
https://univ-b.example,student-x,COURSE-X,2026-fall,A-1；A-2; A-3
`;
    const row = parseInquiryRequestCsv(csv)[0] as InquiryRequestCsvRow;
    const { message } = rowToInquiryRequest(row, { iss: HOME_ISS });
    expect(message.prerequisites_completed).toEqual(["A-1", "A-2", "A-3"]);
  });

  it("converts a received message back to a row using the host-assigned 学生ID + sender iss as 相手機関", () => {
    const row = inquiryRequestToRow(
      {
        iss: HOME_ISS,
        iat: 1782000000,
        request_id: "11111111-2222-4333-8444-555555555555",
        msg_type: "inquiry_request",
        target_course_id: "COURSE-101",
        target_term: "2026-fall",
        prerequisites_completed: ["MATH-101", "MATH-102"],
      },
      { 学生ID: "T-001", 相手機関: HOME_ISS },
    );
    expect(row.相手機関).toBe(HOME_ISS);
    expect(row.学生ID).toBe("T-001");
    expect(row.コースID).toBe("COURSE-101");
    expect(row.修得済み前提単位).toBe("MATH-101;MATH-102");
  });
});

const INQUIRY_RESPONSE_CSV_SAMPLE = `相手機関,学生ID,ステータス,理由
https://univ-a.example,T-001,acceptable,
https://univ-a.example,T-002,not_acceptable,定員超過
https://univ-a.example,T-003,受入可,
`;

describe("inquiry-response CSV", () => {
  it("parses a 4-column CSV including 相手機関 and a Japanese-status row", () => {
    const rows = parseInquiryResponseCsv(INQUIRY_RESPONSE_CSV_SAMPLE);
    expect(rows).toHaveLength(3);
    expect(rows[0]?.相手機関).toBe("https://univ-a.example");
    expect(rows[0]?.学生ID).toBe("T-001");
    expect(rows[1]?.ステータス).toBe("not_acceptable");
    expect(rows[2]?.ステータス).toBe("受入可");
  });

  it("converts a row to an InquiryResponse using a caller-resolved request_id", () => {
    const row = parseInquiryResponseCsv(INQUIRY_RESPONSE_CSV_SAMPLE)[0] as InquiryResponseCsvRow;
    const { message } = rowToInquiryResponse(row, {
      iss: HOST_ISS,
      iat: 1782000100,
      request_id: "11111111-2222-4333-8444-555555555555",
    });
    expect(message).toEqual({
      iss: HOST_ISS,
      iat: 1782000100,
      request_id: "11111111-2222-4333-8444-555555555555",
      msg_type: "inquiry_response",
      status: "acceptable",
    });
  });

  it("accepts the Japanese 'not_acceptable' literals and a reason", () => {
    const row = parseInquiryResponseCsv(INQUIRY_RESPONSE_CSV_SAMPLE)[1] as InquiryResponseCsvRow;
    const { message } = rowToInquiryResponse(row, {
      iss: HOST_ISS,
      iat: 1782000100,
      request_id: "11111111-2222-4333-8444-555555555555",
    });
    expect(message.status).toBe("not_acceptable");
    expect(message.reason).toBe("定員超過");
  });

  it("rejects a row with an unknown status string", () => {
    const row: InquiryResponseCsvRow = {
      相手機関: "https://univ-a.example",
      学生ID: "T-001",
      ステータス: "maybe",
      理由: "",
    };
    expect(() =>
      rowToInquiryResponse(row, {
        iss: HOST_ISS,
        request_id: "11111111-2222-4333-8444-555555555555",
      }),
    ).toThrow();
  });

  it("renders a CSV row from a received InquiryResponse using the caller's institution-local 学生ID + sender iss", () => {
    const row = inquiryResponseToRow(
      {
        iss: HOST_ISS,
        iat: 1782000100,
        request_id: "11111111-2222-4333-8444-555555555555",
        msg_type: "inquiry_response",
        status: "acceptable",
      },
      { 学生ID: "2024001", 相手機関: HOST_ISS },
    );
    expect(row.相手機関).toBe(HOST_ISS);
    expect(row.学生ID).toBe("2024001");
    expect(row.ステータス).toBe("acceptable");
    expect(row.理由).toBe("");
  });

  it("round-trips inquiry-response CSV (parse → serialize → parse)", () => {
    const rows = parseInquiryResponseCsv(INQUIRY_RESPONSE_CSV_SAMPLE);
    const csv = serializeInquiryResponseCsv(rows);
    const reparsed = parseInquiryResponseCsv(csv);
    expect(reparsed).toEqual(rows);
  });
});

describe("inquiry-request CSV (round-trip)", () => {
  it("round-trips parse → serialize → parse", () => {
    const rows = parseInquiryRequestCsv(INQUIRY_REQUEST_CSV_SAMPLE);
    const csv = serializeInquiryRequestCsv(rows);
    const reparsed = parseInquiryRequestCsv(csv);
    expect(reparsed).toEqual(rows);
  });
});

const ENROLLMENT_CANCELLATION_CSV_SAMPLE = `相手機関,学生ID,コースID,年度,理由
https://univ-b.example,student-001,COURSE-101,2026-fall,学生本人より履修取消の申し出があったため
https://univ-c.example,student-002,COURSE-202,2026-fall,健康上の理由による中断
`;

describe("enrollment-cancellation CSV", () => {
  it("parses a 5-column CSV with two rows including 相手機関", () => {
    const rows = parseEnrollmentCancellationCsv(ENROLLMENT_CANCELLATION_CSV_SAMPLE);
    expect(rows).toHaveLength(2);
    expect(rows[0]?.相手機関).toBe("https://univ-b.example");
    expect(rows[1]?.相手機関).toBe("https://univ-c.example");
    expect(rows[0]?.学生ID).toBe("student-001");
    expect(rows[0]?.コースID).toBe("COURSE-101");
    expect(rows[0]?.年度).toBe("2026-fall");
    expect(rows[0]?.理由).toBe("学生本人より履修取消の申し出があったため");
    expect(rows[1]?.理由).toBe("健康上の理由による中断");
  });

  it("rejects a CSV with mismatched headers (validateCsvHeaders)", () => {
    const bad = `相手機関,学生ID,コースID,年度,コメント
https://univ-b.example,student-001,COURSE-101,2026-fall,test
`;
    expect(() => parseEnrollmentCancellationCsv(bad)).toThrow(/enrollment_cancellation/);
  });

  it("rejects a row missing 理由 (zod min(1))", () => {
    const bad = `相手機関,学生ID,コースID,年度,理由
https://univ-b.example,student-001,COURSE-101,2026-fall,
`;
    expect(() => parseEnrollmentCancellationCsv(bad)).toThrow();
  });

  it("rejects a row missing 学生ID", () => {
    const bad = `相手機関,学生ID,コースID,年度,理由
https://univ-b.example,,COURSE-101,2026-fall,test
`;
    expect(() => parseEnrollmentCancellationCsv(bad)).toThrow();
  });

  it("converts a row to a signed-ready EnrollmentCancellation; payload carries only request_id + reason", () => {
    const row = parseEnrollmentCancellationCsv(
      ENROLLMENT_CANCELLATION_CSV_SAMPLE,
    )[0] as EnrollmentCancellationCsvRow;
    const { message } = rowToEnrollmentCancellation(row, {
      iss: HOME_ISS,
      iat: 1782864100,
      request_id: "0a4d8f12-7c63-4a9b-8e12-3b5d9c2a4f1b",
    });
    expect(message).toEqual({
      iss: HOME_ISS,
      iat: 1782864100,
      request_id: "0a4d8f12-7c63-4a9b-8e12-3b5d9c2a4f1b",
      msg_type: "enrollment_cancellation",
      reason: "学生本人より履修取消の申し出があったため",
    });
    // Critical: 学生ID / コースID / 年度 / 相手機関 are NOT in the protocol
    // payload — the cancellation binds to the workflow via request_id only.
    expect(message).not.toHaveProperty("学生ID");
    expect(message).not.toHaveProperty("相手機関");
    expect(message).not.toHaveProperty("target_course_id");
    expect(message).not.toHaveProperty("target_term");
  });

  it("renders a CSV row from a received EnrollmentCancellation, recovering 学生ID / コース / 年度 + sender iss from caller-supplied context", () => {
    const row = enrollmentCancellationToRow(
      {
        iss: HOST_ISS,
        iat: 1782864100,
        request_id: "0a4d8f12-7c63-4a9b-8e12-3b5d9c2a4f1b",
        msg_type: "enrollment_cancellation",
        reason: "コース閉講により受入中止",
      },
      {
        学生ID: "T-001",
        コースID: "COURSE-401",
        年度: "2026-fall",
        相手機関: HOST_ISS,
      },
    );
    expect(row).toEqual({
      相手機関: HOST_ISS,
      学生ID: "T-001",
      コースID: "COURSE-401",
      年度: "2026-fall",
      理由: "コース閉講により受入中止",
    });
  });

  it("round-trips: parse → serialize → parse", () => {
    const rows = parseEnrollmentCancellationCsv(ENROLLMENT_CANCELLATION_CSV_SAMPLE);
    const csv = serializeEnrollmentCancellationCsv(rows);
    const reparsed = parseEnrollmentCancellationCsv(csv);
    expect(reparsed).toEqual(rows);
  });
});
