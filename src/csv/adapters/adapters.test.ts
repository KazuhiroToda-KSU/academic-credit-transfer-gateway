import iconv from "iconv-lite";
import { describe, expect, it } from "vitest";
import type { AuditEntry } from "../../audit/jsonl.js";
import { normalizeSharedId } from "../../gateway/config.js";
import type { CourseMap } from "../../gateway/config.js";
import type { Message } from "../../messages/index.js";
import { decodeCsvBuffer } from "../encoding.js";
import {
  gradeMessageFor,
  inferCourseCandidates,
  parseMoodleGradeCsv,
  planGradeSend,
  rosterFor,
} from "./moodle-grades.js";
import { buildMoodleUserRows, serializeMoodleUserCsv } from "./moodle-user-upload.js";
import {
  cancellationMessageFor,
  parseSisWithdrawalCsv,
  planCancellations,
} from "./sample-sis-cancellation.js";
import {
  buildEnrollmentsFromSisRows,
  parseSisEnrollmentCsv,
  planEnrollmentSend,
} from "./sample-sis-enrollment.js";
import { buildSisGradeRows, serializeSisGradeCsv } from "./sample-sis-grades-out.js";

const HOME_ISS = "https://univ-a.example";
const HOST_ISS = "https://univ-b.example";

const COURSE_MAP: CourseMap = [
  {
    course_key: "CX-101",
    course1: "データ活用入門",
    provider_iss: HOST_ISS,
    term: "2026",
    course_code: "XC-0101",
    course_title: "データ活用入門(単位互換)",
    term_code: "S2",
  },
];

const SIS_ROSTER_CSV = `student_no,student_name,course_key,academic_year,enrollment_status,note
u24k0001,山田 太郎,CX-101,2026,enrolled,
u24k0002,佐藤 花子,CX-999,2026,enrolled,
`;

describe("サンプル教務システム 履修者一覧アダプタ", () => {
  it("parses required columns and ignores the rest", () => {
    const { rows, errors } = parseSisEnrollmentCsv(SIS_ROSTER_CSV);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({
      studentNo: "u24k0001",
      courseKey: "CX-101",
      studentName: "山田 太郎",
    });
    expect(errors).toHaveLength(0);
  });

  it("decodes a Shift_JIS input transparently", () => {
    const sjis = iconv.encode(SIS_ROSTER_CSV, "shift_jis");
    const { rows } = parseSisEnrollmentCsv(decodeCsvBuffer(sjis));
    expect(rows[0]?.studentNo).toBe("u24k0001");
    expect(rows[0]?.studentName).toBe("山田 太郎");
  });

  it("builds messages via the course map (共通学生ID 生成・aud/term 導出) and errors on unmapped course_key", () => {
    const { rows } = parseSisEnrollmentCsv(SIS_ROSTER_CSV);
    const { built, errors } = buildEnrollmentsFromSisRows(rows, {
      iss: HOME_ISS,
      sharedIdDomain: "univ-a.example",
      courseMap: COURSE_MAP,
    });
    expect(built).toHaveLength(1);
    const m = built[0]?.message;
    expect(m?.student_shared_id).toBe("u24k0001@univ-a.example");
    expect(m?.aud).toBe(HOST_ISS);
    expect(m?.target_course_id).toBe("データ活用入門");
    expect(m?.target_term).toBe("2026");
    expect(m).not.toHaveProperty("student_display_name");
    expect(built[0]?.local_context).toEqual({ 学生ID: "u24k0001" });
    expect(errors).toHaveLength(1);
    expect(errors[0]?.message).toContain("CX-999");
  });

  it("rejects a CSV missing the 必須列", () => {
    expect(() => parseSisEnrollmentCsv("student_name,note\nA,B\n")).toThrow(/student_no/);
  });

  it("sendStudentName: true のときだけ student_name が student_display_name として載る", () => {
    const { rows } = parseSisEnrollmentCsv(SIS_ROSTER_CSV);
    const { built } = buildEnrollmentsFromSisRows(rows, {
      iss: HOME_ISS,
      sharedIdDomain: "univ-a.example",
      courseMap: COURSE_MAP,
      sendStudentName: true,
    });
    expect(built[0]?.message.student_display_name).toBe("山田 太郎");
  });

  it("送信済み(未取消)の重複は duplicate、取消済み・送信失敗分は send", () => {
    const { rows } = parseSisEnrollmentCsv(SIS_ROSTER_CSV);
    const { built } = buildEnrollmentsFromSisRows(rows, {
      iss: HOME_ISS,
      sharedIdDomain: "univ-a.example",
      courseMap: COURSE_MAP,
    });
    const outgoing: AuditEntry = {
      ts: 1,
      direction: "outgoing",
      iss: HOME_ISS,
      request_id: REQ1,
      msg_type: "enrollment_confirmation",
      message: built[0]?.message as never,
      jws: "x",
      recipient_iss: HOST_ISS,
    };
    // 1) 送信済み → duplicate
    const dup = planEnrollmentSend(built, [outgoing]);
    expect(dup[0]).toMatchObject({ kind: "duplicate", priorRequestId: REQ1 });
    // 2) 取消済み → 再登録できる (send)
    const cancel: AuditEntry = {
      ts: 2,
      direction: "outgoing",
      iss: HOME_ISS,
      request_id: REQ1,
      msg_type: "enrollment_cancellation",
      message: {
        iss: HOME_ISS,
        aud: HOST_ISS,
        iat: 2,
        request_id: REQ1,
        msg_type: "enrollment_cancellation",
        reason: "取消",
      },
      jws: "x",
    };
    expect(planEnrollmentSend(built, [outgoing, cancel])[0]?.kind).toBe("send");
    // 3) 送信失敗の記録 (_failed) は重複と数えない
    const failedAttempt: AuditEntry = {
      ...outgoing,
      local_context: { 学生ID: "u24k0001", _failed: "400" },
    };
    expect(planEnrollmentSend(built, [failedAttempt])[0]?.kind).toBe("send");
  });

  it("学籍番号変換規則 — 24K0001 → u24k0001@domain、local_context は元表記", () => {
    const csv = `student_no,student_name,course_key,academic_year,enrollment_status,note
24K0001,山田 太郎,CX-101,2026,enrolled,
`;
    const { rows } = parseSisEnrollmentCsv(csv);
    const { built } = buildEnrollmentsFromSisRows(rows, {
      iss: HOME_ISS,
      sharedIdDomain: "univ-a.example",
      courseMap: COURSE_MAP,
      sharedIdLocalRule: { prefix: "u", lowercase: true },
    });
    expect(built[0]?.message.student_shared_id).toBe("u24k0001@univ-a.example");
    expect(built[0]?.local_context).toEqual({ 学生ID: "24K0001" });
  });
});

describe("normalizeSharedId — 学籍番号変換規則 (冪等)", () => {
  const RULE = { prefix: "u", lowercase: true };
  it("元表記のメールも変換済みの表記も同じ共通IDに正規化される", () => {
    // (a) Moodle メールが教務システムの元表記の場合
    expect(normalizeSharedId("24K0001@mail.univ-a.example", NORM, RULE)).toBe(
      "u24k0001@univ-a.example",
    );
    // (b) Moodle メールが共通学生ID と同じ表記の場合 — 冪等なので二重変換されない
    expect(normalizeSharedId("u24k0001@mail.univ-a.example", NORM, RULE)).toBe(
      "u24k0001@univ-a.example",
    );
    // 規則なしは従来どおり
    expect(normalizeSharedId("24K0001@mail.univ-a.example", NORM)).toBe("24K0001@univ-a.example");
  });
});

const MOODLE_CSV = `名,姓,IDナンバ,所属組織,部署,メールアドレス,コース合計 (実データ),このコースからの最新ダウンロード日時,追加列
太郎,山田,,,,u24k0001@mail.univ-a.example,85,2026-06-20 10:00:00,
花子,佐藤,,,,u24k0002@mail.univ-a.example,-,2026-06-20 10:00:00,
地元,学生,,,,local001@univ-b.example,72,2026-06-20 10:00:00,
`;

function enrollmentEntry(sharedId: string, requestId: string): AuditEntry {
  const message: Message = {
    iss: HOME_ISS,
    aud: HOST_ISS,
    iat: 1,
    request_id: requestId,
    msg_type: "enrollment_confirmation",
    student_shared_id: sharedId,
    target_course_id: "データ活用入門",
    target_term: "2026",
  };
  return {
    ts: 1,
    direction: "incoming",
    iss: HOME_ISS,
    request_id: requestId,
    msg_type: "enrollment_confirmation",
    message,
    jws: "x",
    local_context: { 学生ID: sharedId.split("@")[0] ?? "" },
  };
}

const REQ1 = "11111111-2222-4333-8444-555555555501";
const REQ2 = "11111111-2222-4333-8444-555555555502";
const NORM = { "mail.univ-a.example": "univ-a.example" };

describe("Moodle 評定アダプタ", () => {
  it('"コース合計 (実データ)" のクォート囲み・Unixtime 日時の CSV を読める', () => {
    const real = `名,姓,IDナンバ,所属組織,部署,メールアドレス,"コース合計 (実データ)",このコースからの最新ダウンロード日時
太郎,山田,,,,24K0001@mail.univ-a.example,85,1785135836
花子,佐藤,,,,24K0002@mail.univ-a.example,-,1785135836
`;
    const parsed = parseMoodleGradeCsv(real);
    expect(parsed.rows).toHaveLength(1);
    expect(parsed.rows[0]).toMatchObject({ score: 85 });
    expect(parsed.skippedUngraded).toBe(1);
    expect(parsed.errors).toHaveLength(0);
  });

  it("parses graded rows, skips 未採点(-), keeps line numbers", () => {
    const parsed = parseMoodleGradeCsv(MOODLE_CSV);
    expect(parsed.rows).toHaveLength(2);
    expect(parsed.skippedUngraded).toBe(1);
    expect(parsed.rows[0]).toMatchObject({ line: 2, score: 85 });
  });

  it("accepts an export without the extra trailing column", () => {
    const noCourseCol = MOODLE_CSV.split("\n")
      .map((l) => l.replace(/,追加列$/, "").replace(/,$/, ""))
      .join("\n");
    const parsed = parseMoodleGradeCsv(noCourseCol);
    expect(parsed.rows).toHaveLength(2);
  });

  it("rejects out-of-range scores per row", () => {
    const bad = MOODLE_CSV.replace(",85,", ",150,");
    const parsed = parseMoodleGradeCsv(bad);
    expect(parsed.errors).toHaveLength(1);
    expect(parsed.rows).toHaveLength(1);
  });

  it("plans: 名簿一致=send(request_id 引き継ぎ)・名簿外=skip・名簿欠落=警告", () => {
    const entries = [
      enrollmentEntry("u24k0001@univ-a.example", REQ1),
      enrollmentEntry("u24k0999@univ-a.example", REQ2),
    ];
    const plan = planGradeSend(parseMoodleGradeCsv(MOODLE_CSV), "データ活用入門", "2026", entries, {
      domainNormalization: NORM,
    });
    const send = plan.items.filter((i) => i.kind === "send");
    expect(send).toHaveLength(1);
    expect(send[0]).toMatchObject({
      sharedId: "u24k0001@univ-a.example",
      requestId: REQ1,
      homeIss: HOME_ISS,
    });
    // 提供大学自身の学生は名簿外としてスキップ(エラーではない)。
    expect(plan.items.filter((i) => i.kind === "out_of_roster")).toHaveLength(1);
    // 名簿にいるが成績が CSV に無い学生は警告リストへ(行自体が無い)。
    expect(plan.rosterMissing.map((r) => r.sharedId)).toEqual(["u24k0999@univ-a.example"]);
    expect(plan.rosterMissing[0]?.ungradedInCsv).toBe(false);
  });

  it("plans: 複数 home 大学の学生が混在する CSV でも行別に宛先ルーティングされる", () => {
    const OTHER_HOME = "https://univ-c.example";
    const entries = [
      enrollmentEntry("u24k0001@univ-a.example", REQ1),
      { ...enrollmentEntry("c0001@univ-c.example", REQ2), iss: OTHER_HOME },
    ];
    // univ-c の enrollment は iss だけでなく message.iss も univ-c にする
    const second = entries[1] as { message: { iss: string } };
    second.message = { ...second.message, iss: OTHER_HOME };
    const csv =
      "名,姓,メールアドレス,コース合計 (実データ)\n" +
      "太郎,A大,u24k0001@mail.univ-a.example,85\n" +
      "次郎,C大,c0001@univ-c.example,70\n";
    const plan = planGradeSend(
      parseMoodleGradeCsv(csv),
      "データ活用入門",
      "2026",
      entries as never,
      { domainNormalization: NORM },
    );
    const sends = plan.items.filter((i) => i.kind === "send");
    expect(sends).toHaveLength(2);
    const byId = new Map(sends.map((i) => [i.sharedId, i]));
    // 各行がそれぞれの home 大学へ、元の request_id を引き継いで送られる
    expect(byId.get("u24k0001@univ-a.example")).toMatchObject({
      homeIss: HOME_ISS,
      requestId: REQ1,
    });
    expect(byId.get("c0001@univ-c.example")).toMatchObject({
      homeIss: OTHER_HOME,
      requestId: REQ2,
    });
  });

  it("plans: 成績送信済みの名簿メンバーは欠けていても警告しない", () => {
    // u24k0001 は成績送信済み、u24k0999 は未送信。3 人目だけの部分 CSV を
    // 上げたとき、警告に出るのは u24k0999 だけ(送信済みは正常な欠け)。
    const sentGrade: AuditEntry = {
      ts: 2,
      direction: "outgoing",
      iss: HOST_ISS,
      request_id: REQ1,
      msg_type: "grade_report",
      message: {
        iss: HOST_ISS,
        aud: HOME_ISS,
        iat: 2,
        request_id: REQ1,
        msg_type: "grade_report",
        score: 85,
        target_course_id: "データ活用入門",
        target_term: "2026",
      } as Message,
      jws: "t",
    };
    const entries = [
      enrollmentEntry("u24k0001@univ-a.example", REQ1),
      enrollmentEntry("u24k0999@univ-a.example", REQ2),
      sentGrade,
    ];
    const csv = "名,姓,メールアドレス,コース合計 (実データ)\n,,x@univ-a.example,50\n";
    const plan = planGradeSend(parseMoodleGradeCsv(csv), "データ活用入門", "2026", entries, {
      domainNormalization: NORM,
    });
    expect(plan.rosterMissing.map((r) => r.sharedId)).toEqual(["u24k0999@univ-a.example"]);
  });

  it("plans: 未採点行の学生は「CSV に行なし」と区別して警告される", () => {
    // u24k0002 は CSV に行があるが未採点("-")。名簿にいれば
    // ungradedInCsv=true で警告される(→ 採点後の再取り込みを案内)。
    const entries = [
      enrollmentEntry("u24k0001@univ-a.example", REQ1),
      enrollmentEntry("u24k0002@univ-a.example", REQ2),
    ];
    const plan = planGradeSend(parseMoodleGradeCsv(MOODLE_CSV), "データ活用入門", "2026", entries, {
      domainNormalization: NORM,
    });
    expect(plan.rosterMissing).toHaveLength(1);
    expect(plan.rosterMissing[0]).toMatchObject({
      sharedId: "u24k0002@univ-a.example",
      ungradedInCsv: true,
    });
  });

  it("plans: 送信済みは duplicate、取消済みは cancelled としてスキップ", () => {
    const enrollment = enrollmentEntry("u24k0001@univ-a.example", REQ1);
    const outgoingGrade: AuditEntry = {
      ts: 2,
      direction: "outgoing",
      iss: HOST_ISS,
      request_id: REQ1,
      msg_type: "grade_report",
      message: gradeMessageFor(
        {
          line: 2,
          sharedId: "u24k0001@univ-a.example",
          score: 85,
          kind: "send",
          requestId: REQ1,
          homeIss: HOME_ISS,
        },
        "データ活用入門",
        "2026",
        HOST_ISS,
        2,
      ),
      jws: "x",
    };
    const dup = planGradeSend(
      parseMoodleGradeCsv(MOODLE_CSV),
      "データ活用入門",
      "2026",
      [enrollment, outgoingGrade],
      { domainNormalization: NORM },
    );
    const dupItem = dup.items.find((i) => i.sharedId === "u24k0001@univ-a.example");
    expect(dupItem?.kind).toBe("duplicate");
    // スキップ行にも homeIss が入る(トランザクション表示のプレフィックス解決に使う)
    expect(dupItem?.homeIss).toBe(HOME_ISS);

    const cancel: AuditEntry = {
      ts: 3,
      direction: "incoming",
      iss: HOME_ISS,
      request_id: REQ1,
      msg_type: "enrollment_cancellation",
      message: {
        iss: HOME_ISS,
        aud: HOST_ISS,
        iat: 3,
        request_id: REQ1,
        msg_type: "enrollment_cancellation",
        reason: "退学",
      },
      jws: "x",
    };
    const can = planGradeSend(
      parseMoodleGradeCsv(MOODLE_CSV),
      "データ活用入門",
      "2026",
      [enrollment, cancel],
      { domainNormalization: NORM },
    );
    const canItem = can.items.find((i) => i.sharedId === "u24k0001@univ-a.example");
    expect(canItem?.kind).toBe("cancelled");
    expect(canItem?.homeIss).toBe(HOME_ISS);
  });

  it("plans: 名簿が空なら全行が名簿外スキップになり、送信されない", () => {
    const plan = planGradeSend(parseMoodleGradeCsv(MOODLE_CSV), "データ活用入門", "2026", [], {
      domainNormalization: NORM,
    });
    expect(plan.items.length).toBeGreaterThan(0);
    expect(plan.items.every((i) => i.kind === "out_of_roster")).toBe(true);
    // 送信対象でない項目からはメッセージを組み立てられない
    const first = plan.items[0];
    expect(first).toBeDefined();
    if (first) {
      expect(() => gradeMessageFor(first, "データ活用入門", "2026", HOST_ISS, 9)).toThrow();
    }
  });

  it("infers the course from roster overlap", () => {
    const entries = [enrollmentEntry("u24k0001@univ-a.example", REQ1)];
    const candidates = inferCourseCandidates(["u24k0001@univ-a.example"], entries, [
      { course1: "データ活用入門", term: "2026" },
      { course1: "地域連携演習", term: "2026" },
    ]);
    expect(candidates).toHaveLength(1);
    expect(candidates[0]?.course1).toBe("データ活用入門");
    expect(rosterFor(entries, "地域連携演習", "2026")).toHaveLength(0);
  });
});

describe("Moodle user upload 出力アダプタ", () => {
  it("builds 7-column rows: username=ePPN, 氏名なしは dummy, auth=shibboleth, course1 そのまま", () => {
    const rows = buildMoodleUserRows([enrollmentEntry("u24k0001@univ-a.example", REQ1)], {
      institutionNameOf: () => "University A",
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({
      username: "u24k0001@univ-a.example",
      // 空だと Moodle に登録できないため dummy
      firstname: "dummy",
      lastname: "dummy",
      email: "dummy@example.invalid",
      auth: "shibboleth",
      course1: "データ活用入門",
      // 括弧は全角
      group1: "University A（2026）",
    });
    const csv = serializeMoodleUserCsv(rows);
    // 出力は CRLF
    expect(csv.split("\r\n")[0]).toBe("username,firstname,lastname,email,auth,course1,group1");
  });

  it("student_display_name があれば firstname/lastname に分割して埋める", () => {
    const withName = (id: string, req: string, name: string): AuditEntry => {
      const en = enrollmentEntry(id, req);
      (en.message as { student_display_name?: string }).student_display_name = name;
      return en;
    };
    const rows = buildMoodleUserRows(
      [
        withName("u1@univ-a.example", REQ1, "山田 太郎"),
        withName("u2@univ-a.example", REQ2, "山田　花子"), // 全角空白
        withName("u3@univ-a.example", "req-3", "山田太郎"), // 分割不能
      ],
      { institutionNameOf: () => "University A" },
    );
    expect(rows.map((r) => [r.lastname, r.firstname])).toEqual([
      ["山田", "太郎"],
      ["山田", "花子"],
      ["山田太郎", "dummy"], // 分割不能なら lastname(姓) に全部、名は dummy
    ]);
  });
});

describe("サンプル教務システム 成績取り込み出力アダプタ", () => {
  it("fills the key columns, blanks the reference columns, and reverse-maps the course", () => {
    const grade: AuditEntry = {
      ts: 5,
      direction: "incoming",
      iss: HOST_ISS,
      request_id: REQ1,
      msg_type: "grade_report",
      message: {
        iss: HOST_ISS,
        aud: HOME_ISS,
        iat: 5,
        request_id: REQ1,
        msg_type: "grade_report",
        score: 85,
        student_shared_id: "u24k0001@univ-a.example",
        target_course_id: "データ活用入門",
        target_term: "2026",
      },
      jws: "x",
    };
    const { rows, unmappedCourses } = buildSisGradeRows([grade], COURSE_MAP);
    expect(unmappedCourses).toHaveLength(0);
    // 既定は最小構成 — 取り込みキー(student_no・course_key・academic_year・
    // term_code)+素点のみ。参考列(course_code 等)は空欄。
    expect(rows[0]).toEqual({
      student_no: "u24k0001",
      course_key: "CX-101",
      academic_year: "2026",
      term_code: "S2",
      score: "85",
      course_code: "",
      course_title: "",
      student_name: "",
    });
    // referenceColumns: true なら参考列も転記される(設定で有効化)
    const withRef = buildSisGradeRows([grade], COURSE_MAP, undefined, {
      referenceColumns: true,
    });
    expect(withRef.rows[0]).toMatchObject({
      course_code: "XC-0101",
      course_title: "データ活用入門(単位互換)",
    });
    const csv = serializeSisGradeCsv(rows);
    expect(csv.split("\r\n")[0]).toBe(
      "student_no,course_key,academic_year,term_code,score,course_code,course_title,student_name",
    );
  });

  it("escapes a value that a spreadsheet would read as a formula", () => {
    const csv = serializeSisGradeCsv([
      {
        student_no: "24K0001",
        course_key: "CX-101",
        academic_year: "2026",
        term_code: "S1",
        score: "85",
        course_code: "",
        course_title: "",
        student_name: '=HYPERLINK("https://evil.example")',
      },
    ]);
    const dataLine = csv.split("\r\n")[1] ?? "";
    expect(dataLine).toContain("'=HYPERLINK");
    expect(dataLine.startsWith("24K0001,CX-101,2026,S1,85,")).toBe(true);
  });

  it("氏名連携時は home 送信の enrollment_confirmation から student_name を転記する", () => {
    const enrollment: AuditEntry = {
      ts: 1,
      direction: "outgoing",
      iss: HOME_ISS,
      request_id: REQ1,
      msg_type: "enrollment_confirmation",
      message: {
        iss: HOME_ISS,
        aud: HOST_ISS,
        iat: 1,
        request_id: REQ1,
        msg_type: "enrollment_confirmation",
        student_shared_id: "u24k0001@univ-a.example",
        target_course_id: "データ活用入門",
        target_term: "2026",
        student_display_name: "山田 太郎",
      },
      jws: "x",
    };
    const grade: AuditEntry = {
      ts: 5,
      direction: "incoming",
      iss: HOST_ISS,
      request_id: REQ1,
      msg_type: "grade_report",
      message: {
        iss: HOST_ISS,
        aud: HOME_ISS,
        iat: 5,
        request_id: REQ1,
        msg_type: "grade_report",
        score: 85,
        student_shared_id: "u24k0001@univ-a.example",
        target_course_id: "データ活用入門",
        target_term: "2026",
      },
      jws: "x",
    };
    const { rows } = buildSisGradeRows([enrollment, grade], COURSE_MAP, undefined, {
      referenceColumns: true,
    });
    expect(rows[0]?.student_name).toBe("山田 太郎");
    // 既定(最小構成)では氏名も空欄
    const minimal = buildSisGradeRows([enrollment, grade], COURSE_MAP);
    expect(minimal.rows[0]?.student_name).toBe("");
  });

  it("student_no は送信時に保持した元の表記を転記する", () => {
    const enrollment: AuditEntry = {
      ts: 1,
      direction: "outgoing",
      iss: HOME_ISS,
      request_id: REQ1,
      msg_type: "enrollment_confirmation",
      message: {
        iss: HOME_ISS,
        aud: HOST_ISS,
        iat: 1,
        request_id: REQ1,
        msg_type: "enrollment_confirmation",
        student_shared_id: "u24k0001@univ-a.example",
        target_course_id: "データ活用入門",
        target_term: "2026",
      },
      jws: "x",
      local_context: { 学生ID: "24K0001" },
    };
    const grade: AuditEntry = {
      ts: 5,
      direction: "incoming",
      iss: HOST_ISS,
      request_id: REQ1,
      msg_type: "grade_report",
      message: {
        iss: HOST_ISS,
        aud: HOME_ISS,
        iat: 5,
        request_id: REQ1,
        msg_type: "grade_report",
        score: 85,
        student_shared_id: "u24k0001@univ-a.example",
        target_course_id: "データ活用入門",
        target_term: "2026",
      },
      jws: "x",
    };
    const { rows } = buildSisGradeRows([enrollment, grade], COURSE_MAP);
    expect(rows[0]?.student_no).toBe("24K0001"); // 共通学生ID の u24k0001 ではなく元の表記
  });
});

describe("サンプル教務システム 履修取消一覧アダプタ", () => {
  it("parses student_no / course_key / reason and requires the key columns", () => {
    const { rows, errors } = parseSisWithdrawalCsv(
      "student_no,course_key,reason\nu1,CX-105,本人申請\nu2,CX-105,\n,CX-105,x\n",
    );
    expect(rows).toEqual([
      { studentNo: "u1", courseKey: "CX-105", reason: "本人申請" },
      { studentNo: "u2", courseKey: "CX-105", reason: undefined },
    ]);
    expect(errors).toEqual([{ line: 4, message: "student_no・course_key は必須です" }]);
    expect(() => parseSisWithdrawalCsv("student_no,reason\nu1,x\n")).toThrow(/course_key/);
  });
});

describe("planCancellations — 取消の相関と guard", () => {
  const MAP: CourseMap = [
    {
      course_key: "CX-105",
      course1: "統計学入門",
      provider_iss: "https://univ-b.example",
      term: "2026",
      course_code: "XC-0105",
      course_title: "統計学入門(単位互換)",
      term_code: "S1",
    },
  ];
  const OPTS = {
    iss: HOME_ISS,
    sharedIdDomain: "univ-a.example",
    courseMap: MAP,
  };
  const outEnroll = (sid: string, rid: string): AuditEntry => ({
    ts: 1,
    direction: "outgoing",
    iss: HOME_ISS,
    request_id: rid,
    msg_type: "enrollment_confirmation",
    message: {
      iss: HOME_ISS,
      aud: "https://univ-b.example",
      iat: 1,
      request_id: rid,
      msg_type: "enrollment_confirmation",
      student_shared_id: sid,
      target_course_id: "統計学入門",
      target_term: "2026",
    } as Message,
    jws: "t",
  });

  it("受講登録済みは cancel、無い学生は no_enrollment、対応表なしは unmapped", () => {
    const entries = [outEnroll("u1@univ-a.example", REQ1)];
    const plan = planCancellations(
      [
        { studentNo: "u1", courseKey: "CX-105", reason: "本人申請" },
        { studentNo: "u2", courseKey: "CX-105" },
        { studentNo: "u3", courseKey: "CX-999" },
      ],
      entries,
      OPTS,
    );
    expect(plan.map((i) => i.kind)).toEqual(["cancel", "no_enrollment", "unmapped"]);
    expect(plan[0]).toMatchObject({
      requestId: REQ1,
      aud: "https://univ-b.example",
      reason: "本人申請",
    });
    const msg = cancellationMessageFor(plan[0] as never, HOME_ISS, 1);
    expect(msg).toMatchObject({
      msg_type: "enrollment_cancellation",
      request_id: REQ1,
      aud: "https://univ-b.example",
      reason: "本人申請",
    });
  });

  it("成績確定済みは completed(取消不可)、取消済みは already_cancelled", () => {
    const gradeIn: AuditEntry = {
      ts: 2,
      direction: "incoming",
      iss: "https://univ-b.example",
      request_id: REQ1,
      msg_type: "grade_report",
      message: {
        iss: "https://univ-b.example",
        aud: HOME_ISS,
        iat: 2,
        request_id: REQ1,
        msg_type: "grade_report",
        score: 80,
        target_course_id: "統計学入門",
        target_term: "2026",
      } as Message,
      jws: "t",
    };
    const cancelOut: AuditEntry = {
      ts: 2,
      direction: "outgoing",
      iss: HOME_ISS,
      request_id: REQ2,
      msg_type: "enrollment_cancellation",
      message: {
        iss: HOME_ISS,
        aud: "https://univ-b.example",
        iat: 2,
        request_id: REQ2,
        msg_type: "enrollment_cancellation",
        reason: "x",
      } as Message,
      jws: "t",
    };
    const entries = [
      outEnroll("u1@univ-a.example", REQ1),
      gradeIn,
      outEnroll("u2@univ-a.example", REQ2),
      cancelOut,
    ];
    const plan = planCancellations(
      [
        { studentNo: "u1", courseKey: "CX-105" },
        { studentNo: "u2", courseKey: "CX-105" },
      ],
      entries,
      OPTS,
    );
    expect(plan.map((i) => i.kind)).toEqual(["completed", "already_cancelled"]);
  });
});
