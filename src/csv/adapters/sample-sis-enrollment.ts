import { randomUUID } from "node:crypto";
import { parse } from "csv-parse/sync";
import type { AuditEntry } from "../../audit/jsonl.js";
import { applySharedIdLocalRule } from "../../gateway/config.js";
import type { CourseMap, SharedIdLocalRule } from "../../gateway/config.js";
import type { EnrollmentConfirmation } from "../../messages/index.js";
import { findActiveEnrollment } from "../../workflow/category.js";

/**
 * 入力アダプタ: サンプル教務システム (Sample SIS) の履修者一覧。
 *
 * Sample SIS は、このリポジトリのために定義した**架空の**教務システムで
 * ある。在籍大学 (home) の教務システムが出力する CSV を、共通メッセージ
 * `enrollment_confirmation` に変換する層の例として置いている。実在の
 * システムの様式ではない(様式の定義は `spec/sample-sis-format.md`)。
 *
 * 列 (ヘッダ行あり、UTF-8):
 *
 *   student_no, student_name, course_key, academic_year, enrollment_status, note
 *
 * - 読む列: `student_no`(→ 共通学生ID の生成)、`course_key`(→ コース
 *   対応表で course1・宛先・年度を導出)
 * - 設定で読む列: `student_name` — `send_student_name` が有効なときだけ
 *   `student_display_name` として送信する(表示用。相関には使わない)
 * - 読まない列: `academic_year`・`enrollment_status`・`note`
 *
 * 列の過不足には寛容で、必須列(student_no・course_key)があれば取り込む。
 */
export const SIS_ENROLLMENT_REQUIRED = ["student_no", "course_key"] as const;

export interface SisEnrollmentRow {
  studentNo: string;
  courseKey: string;
  /** 任意列。氏名送信 (`send_student_name`) が有効な場合のみ使う。 */
  studentName?: string;
}

export interface RowError {
  /** 1-based line number below the header. */
  line: number;
  message: string;
}

/** ヘッダ付き CSV を読み、必須列の有無を確かめる(両アダプタ共通)。 */
export function parseSisCsvRecords(
  text: string,
  required: readonly string[],
  label: string,
): Record<string, string>[] {
  const raw = parse(text, {
    columns: true,
    skip_empty_lines: true,
    trim: true,
    bom: true,
    relax_column_count: true,
  }) as Record<string, string>[];
  if (raw.length > 0) {
    const cols = Object.keys(raw[0] ?? {});
    for (const req of required) {
      if (!cols.includes(req)) {
        throw new Error(`${label} CSV に必須列「${req}」がありません(検出列: ${cols.join(", ")})`);
      }
    }
  }
  return raw;
}

export function parseSisEnrollmentCsv(text: string): {
  rows: SisEnrollmentRow[];
  errors: RowError[];
} {
  const raw = parseSisCsvRecords(text, SIS_ENROLLMENT_REQUIRED, "受講登録");
  const errors: RowError[] = [];
  const rows: SisEnrollmentRow[] = [];
  raw.forEach((r, i) => {
    const studentNo = r.student_no ?? "";
    const courseKey = r.course_key ?? "";
    if (!studentNo || !courseKey) {
      errors.push({ line: i + 2, message: "student_no・course_key は必須です" });
      return;
    }
    rows.push({ studentNo, courseKey, studentName: r.student_name || undefined });
  });
  return { rows, errors };
}

export interface SisEnrollmentBuildOptions {
  iss: string;
  /** 学籍番号に付ける共通学生ID のスコープ (GatewayConfig.shared_id_domain)。 */
  sharedIdDomain: string;
  courseMap: CourseMap;
  iat?: number;
  /**
   * GatewayConfig.send_student_name — true のとき CSV の student_name 列を
   * `student_display_name` として送信メッセージに含める(既定 false)。
   */
  sendStudentName?: boolean;
  /** 学籍番号 → 共通学生ID ローカル部の変換規則 (GatewayConfig.shared_id_local_rule)。 */
  sharedIdLocalRule?: SharedIdLocalRule;
}

export interface BuiltEnrollment {
  message: EnrollmentConfirmation;
  local_context: { 学生ID: string };
}

/**
 * Join each row against the course map and build signed-ready messages.
 * Rows whose course_key has no map entry become errors (協定別紙の不足)。
 */
export function buildEnrollmentsFromSisRows(
  rows: readonly SisEnrollmentRow[],
  opts: SisEnrollmentBuildOptions,
): { built: BuiltEnrollment[]; errors: RowError[] } {
  const byKey = new Map(opts.courseMap.map((c) => [c.course_key, c]));
  const built: BuiltEnrollment[] = [];
  const errors: RowError[] = [];
  rows.forEach((row, i) => {
    const entry = byKey.get(row.courseKey);
    if (!entry) {
      errors.push({
        line: i + 2,
        message: `course_key「${row.courseKey}」がコース対応表にありません(協定別紙を確認してください)`,
      });
      return;
    }
    const message: EnrollmentConfirmation = {
      iss: opts.iss,
      aud: entry.provider_iss,
      iat: opts.iat ?? Math.floor(Date.now() / 1000),
      request_id: randomUUID(),
      msg_type: "enrollment_confirmation",
      student_shared_id: `${applySharedIdLocalRule(row.studentNo, opts.sharedIdLocalRule)}@${opts.sharedIdDomain}`,
      target_course_id: entry.course1,
      target_term: entry.term,
    };
    if (opts.sendStudentName && row.studentName) {
      message.student_display_name = row.studentName;
    }
    built.push({ message, local_context: { 学生ID: row.studentNo } });
  });
  return { built, errors };
}

export interface EnrollmentPlanItem extends BuiltEnrollment {
  /** send = 送信対象 / duplicate = 送信済みスキップ。 */
  kind: "send" | "duplicate";
  /** kind="duplicate" のとき、既存ワークフローの request_id。 */
  priorRequestId?: string;
}

/**
 * 送信済み重複のスキップ計画。相関キー 3 つ組+宛先で自分の送信履歴と
 * 突合し、**取り消されていない**既存の受講登録がある行を duplicate にする。
 * 取消済みは send(再登録可)。判定は成績取込の送信済みスキップと同じ語彙。
 */
export function planEnrollmentSend(
  built: readonly BuiltEnrollment[],
  entries: readonly AuditEntry[],
): EnrollmentPlanItem[] {
  return built.map((b) => {
    const prior = findActiveEnrollment(
      entries,
      "outgoing",
      b.message.student_shared_id,
      b.message.target_course_id,
      b.message.target_term,
      b.message.aud,
    );
    return prior
      ? { ...b, kind: "duplicate" as const, priorRequestId: prior.request_id }
      : { ...b, kind: "send" as const };
  });
}
