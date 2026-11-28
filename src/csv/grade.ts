import { parse } from "csv-parse/sync";
import { stringify } from "csv-stringify/sync";
import { z } from "zod";
import type { GradeReport } from "../messages/index.js";
import { validateCsvHeaders } from "./header-check.js";

/**
 * The 13-column CSV used at the credit-recognition phase (including the
 * leading `相手機関` routing column added for multi-host support).
 *
 * Ten message-content columns, plus `単位数` (credits) and `合否` (passed).
 *
 * `素点` is a numeric raw score on a 0–100 scale awarded by the host's
 * evaluation. Letter-grade conversion (A/B/...) and credit recognition are
 * the home institution's responsibility, based on this raw score and the
 * inter-institutional agreement.
 *
 * Direction:
 * - **Input** at Gateway B (host): produced by the host LMS as the course
 *   period closes.
 * - **Output** at Gateway A (home): assembled from incoming JWS
 *   `grade_report` messages so the home registrar can record the score.
 */
export const GRADE_CSV_COLUMNS = [
  "相手機関",
  "学生ID",
  "姓",
  "名",
  "バッジ名",
  "コースID",
  "コース名",
  "年度",
  "素点",
  "フィードバック",
  "ハッシュ",
  "単位数",
  "合否",
] as const;

export const GradeCsvRow = z.object({
  // Counter-party `iss` (home school for host input; sender for home export).
  相手機関: z.string().min(1),
  学生ID: z.string().min(1),
  姓: z.string(),
  名: z.string(),
  バッジ名: z.string(),
  コースID: z.string().min(1),
  コース名: z.string(),
  年度: z.string().min(1),
  // Range-checked at parse time: an out-of-range score
  // must reject the file BEFORE any per-row correlation/duplicate check
  // runs, otherwise those checks' messages mask the real problem.
  素点: z
    .string()
    .min(1)
    .refine(
      (s) => {
        const n = Number(s);
        return Number.isFinite(n) && n >= 0 && n <= 100;
      },
      { message: "素点は 0〜100 の数値で指定してください" },
    ),
  フィードバック: z.string(),
  ハッシュ: z.string(),
  // v2: 単位数・合否 are legacy columns — accepted (and exported) blank.
  単位数: z.string(),
  合否: z.string(),
});
export type GradeCsvRow = z.infer<typeof GradeCsvRow>;

export function parseGradeCsv(csv: string): GradeCsvRow[] {
  const rows = parse(csv, {
    columns: (cols: string[]) => {
      validateCsvHeaders(cols, GRADE_CSV_COLUMNS, "成績通知 (grade_report)");
      return cols;
    },
    skip_empty_lines: true,
    trim: true,
    bom: true,
  }) as Record<string, string>[];
  return rows.map((r, i) => {
    const parsed = GradeCsvRow.safeParse(r);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      // +2 = 1-based line number below the header row.
      throw new Error(
        `成績 CSV の ${i + 2} 行目 (学生ID=${r.学生ID || "?"}) が不正です: ` +
          `${issue?.path.join(".") ?? "?"} — ${issue?.message ?? "validation failed"}`,
      );
    }
    return parsed.data;
  });
}

export function serializeGradeCsv(rows: GradeCsvRow[]): string {
  return stringify(rows, {
    header: true,
    columns: [...GRADE_CSV_COLUMNS],
    bom: false,
    // Values chosen by the partner must not be read as spreadsheet formulas.
    escape_formulas: true,
  });
}

export interface GradeImportContext {
  iss: string;
  /** Recipient institution (spec v2 `aud`) — the home of the enrollment. */
  aud: string;
  /** Required: the request_id from the matching enrollment_confirmation. */
  request_id: string;
  iat?: number;
  /**
   * Agreement-defined shared student identifier to embed (spec v2,
   * recommended). Makes the grade self-describing.
   */
  student_shared_id?: string;
}

export interface GradeImportResult {
  message: GradeReport;
  local_context: { 学生ID: string };
}

/**
 * Spec v2 — 素点主義: 単位数・合否・評価(and the old evaluation_date) are
 * NOT sent. The legacy CSV columns are still accepted but their values are
 * ignored; pass/fail and credit recognition are the home institution's
 * responsibility under the agreement.
 */
export function rowToGradeReport(row: GradeCsvRow, ctx: GradeImportContext): GradeImportResult {
  const score = Number(row.素点);
  if (!Number.isFinite(score) || score < 0 || score > 100) {
    throw new Error(`素点 must be a number in [0, 100], got: ${row.素点}`);
  }
  const message: GradeReport = {
    iss: ctx.iss,
    aud: ctx.aud,
    iat: ctx.iat ?? Math.floor(Date.now() / 1000),
    request_id: ctx.request_id,
    msg_type: "grade_report",
    score,
    target_course_id: row.コースID,
    target_term: row.年度,
  };
  if (ctx.student_shared_id) message.student_shared_id = ctx.student_shared_id;
  if (row.バッジ名) message.badge_name = row.バッジ名;
  if (row.フィードバック) message.feedback = row.フィードバック;
  if (row.ハッシュ) message.hash = row.ハッシュ;
  return { message, local_context: { 学生ID: row.学生ID } };
}

export interface GradeExportContext {
  /**
   * Optional column overrides. The receiving Gateway fills these in by joining
   * the matching outgoing `enrollment_confirmation` audit entry (same
   * `request_id`) and reading its `local_context`.
   */
  学生ID?: string;
  姓?: string;
  名?: string;
  /** Counter-party `iss` — verified sender of the grade_report. */
  相手機関: string;
}

export function gradeReportToRow(msg: GradeReport, ctx: GradeExportContext): GradeCsvRow {
  // Spec v2: 単位数・合否・コース名 are not on the wire — columns stay
  // blank (credits come from the agreement's course master; pass/fail is
  // the home institution's decision; the course name is looked up from the
  // home-side course map).
  return {
    相手機関: ctx.相手機関,
    学生ID:
      ctx.学生ID ?? (msg.student_shared_id ? (msg.student_shared_id.split("@")[0] ?? "") : ""),
    姓: ctx.姓 ?? "",
    名: ctx.名 ?? "",
    バッジ名: msg.badge_name ?? "",
    コースID: msg.target_course_id,
    コース名: "",
    年度: msg.target_term,
    素点: String(msg.score),
    フィードバック: msg.feedback ?? "",
    ハッシュ: msg.hash ?? "",
    単位数: "",
    合否: "",
  };
}
