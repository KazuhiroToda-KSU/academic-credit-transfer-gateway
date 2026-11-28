import type { AuditEntry } from "../../audit/jsonl.js";
import { applySharedIdLocalRule } from "../../gateway/config.js";
import type { CourseMap, SharedIdLocalRule } from "../../gateway/config.js";
import type { EnrollmentCancellation } from "../../messages/index.js";
import { deriveWorkflowState } from "../../workflow/state.js";
import { type RowError, parseSisCsvRecords } from "./sample-sis-enrollment.js";

/**
 * 入力アダプタ: サンプル教務システム (Sample SIS) の履修取消一覧 (home 側)。
 *
 * Sample SIS は架空の教務システムである(`spec/sample-sis-format.md`)。
 *
 * 列 (ヘッダ行あり、UTF-8):
 *
 *   student_no, course_key, reason
 *
 * `reason` は任意で、空なら既定の文言を使う。宛先・コース・年度は受講登録と
 * 同じくコース対応表から導出し、送信済みの受講登録
 * (student_shared_id × course1 × term) に相関させて、同じ request_id で
 * `enrollment_cancellation` を送る。
 */
export const SIS_WITHDRAWAL_REQUIRED = ["student_no", "course_key"] as const;

export interface SisWithdrawalRow {
  studentNo: string;
  courseKey: string;
  reason?: string;
}

export function parseSisWithdrawalCsv(text: string): {
  rows: SisWithdrawalRow[];
  errors: RowError[];
} {
  const raw = parseSisCsvRecords(text, SIS_WITHDRAWAL_REQUIRED, "受講取消");
  const errors: RowError[] = [];
  const rows: SisWithdrawalRow[] = [];
  raw.forEach((r, i) => {
    const studentNo = r.student_no ?? "";
    const courseKey = r.course_key ?? "";
    if (!studentNo || !courseKey) {
      errors.push({ line: i + 2, message: "student_no・course_key は必須です" });
      return;
    }
    rows.push({ studentNo, courseKey, reason: r.reason || undefined });
  });
  return { rows, errors };
}

export type CancelPlanKind =
  | "cancel" // 受講登録済み・成績未確定 → 取消送信
  | "already_cancelled" // 既に取消済み → スキップ
  | "completed" // 成績確定済み(COMPLETED) → 取消不可
  | "no_enrollment" // 対応する送信済み受講登録が無い
  | "unmapped"; // course_key がコース対応表に無い

export interface CancelPlanItem {
  /** 1-based line number below the header. */
  line: number;
  studentNo: string;
  sharedId: string;
  kind: CancelPlanKind;
  course1?: string;
  term?: string;
  requestId?: string;
  /** 宛先 (course map の provider_iss)。kind=cancel のとき必ず設定。 */
  aud?: string;
  reason: string;
}

export interface CancelPlanOptions {
  iss: string;
  sharedIdDomain: string;
  /** 学籍番号 → 共通学生ID ローカル部の変換規則 (GatewayConfig.shared_id_local_rule)。 */
  sharedIdLocalRule?: SharedIdLocalRule;
  courseMap: CourseMap;
  defaultReason?: string;
}

/**
 * Plan cancellations from parsed rows against the home audit trail.
 * Correlation: outgoing enrollment_confirmation with the same
 * (student_shared_id, target_course_id, target_term).
 */
export function planCancellations(
  rows: ReadonlyArray<SisWithdrawalRow & { line?: number }>,
  entries: readonly AuditEntry[],
  opts: CancelPlanOptions,
): CancelPlanItem[] {
  const defaultReason = opts.defaultReason ?? "履修取消";
  return rows.map((row, i) => {
    const line = row.line ?? i + 2;
    const sharedId = `${applySharedIdLocalRule(row.studentNo, opts.sharedIdLocalRule)}@${opts.sharedIdDomain}`;
    const reason = row.reason?.trim() || defaultReason;
    const base = { line, studentNo: row.studentNo, sharedId, reason };

    const map = opts.courseMap.find((m) => m.course_key === row.courseKey);
    if (!map) return { ...base, kind: "unmapped" as const };

    const enrollment = entries.find(
      (en) =>
        en.direction === "outgoing" &&
        en.msg_type === "enrollment_confirmation" &&
        en.message.msg_type === "enrollment_confirmation" &&
        en.message.student_shared_id === sharedId &&
        en.message.target_course_id === map.course1 &&
        en.message.target_term === map.term,
    );
    const scoped = {
      ...base,
      course1: map.course1,
      term: map.term,
      aud: map.provider_iss,
    };
    if (!enrollment) return { ...scoped, kind: "no_enrollment" as const };

    const state = deriveWorkflowState(entries, enrollment.request_id);
    if (state === "CANCELLED") {
      return { ...scoped, kind: "already_cancelled" as const, requestId: enrollment.request_id };
    }
    if (state === "COMPLETED") {
      return { ...scoped, kind: "completed" as const, requestId: enrollment.request_id };
    }
    return { ...scoped, kind: "cancel" as const, requestId: enrollment.request_id };
  });
}

/** Build the signed-ready enrollment_cancellation for a plan item (kind=cancel). */
export function cancellationMessageFor(
  item: CancelPlanItem,
  selfIss: string,
  iat?: number,
): EnrollmentCancellation {
  if (item.kind !== "cancel" || !item.requestId || !item.aud) {
    throw new Error(`cancellationMessageFor: kind=cancel の項目のみ (got ${item.kind})`);
  }
  return {
    iss: selfIss,
    aud: item.aud,
    iat: iat ?? Math.floor(Date.now() / 1000),
    request_id: item.requestId,
    msg_type: "enrollment_cancellation",
    reason: item.reason,
  };
}
