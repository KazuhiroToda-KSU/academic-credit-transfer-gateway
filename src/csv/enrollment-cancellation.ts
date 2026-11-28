import { parse } from "csv-parse/sync";
import { stringify } from "csv-stringify/sync";
import { z } from "zod";
import type { EnrollmentCancellation } from "../messages/index.js";
import { validateCsvHeaders } from "./header-check.js";

/**
 * The 4-column CSV used to issue enrollment_cancellation against a previously
 * exchanged enrollment_confirmation. Symmetric: either home or host can
 * upload one to cancel a workflow they participate in (取消伝票方式 —
 * see `spec/state-management.md` §1.2).
 *
 * Direction:
 * - **Home input**: registrar wants to cancel a previously sent enrollment
 *   (e.g., student withdrew). 学生ID は home の真の学生 ID。
 * - **Host input**: registrar wants to cancel a previously received
 *   enrollment (e.g., course closed, capacity issue post-confirmation).
 *   学生ID は host の temp 学生 ID。
 *
 * In both cases, the Gateway looks up the matching enrollment_confirmation
 * audit entry by `(local_context.学生ID, target_course_id, target_term)`
 * and reuses its `request_id`. No new request_id is generated — cancellation
 * stays bound to the original workflow.
 */
export const ENROLLMENT_CANCELLATION_CSV_COLUMNS = [
  "相手機関",
  "学生ID",
  "コースID",
  "年度",
  "理由",
] as const;

export const EnrollmentCancellationCsvRow = z.object({
  相手機関: z.string().min(1),
  学生ID: z.string().min(1),
  コースID: z.string().min(1),
  年度: z.string().min(1),
  理由: z.string().min(1),
});
export type EnrollmentCancellationCsvRow = z.infer<typeof EnrollmentCancellationCsvRow>;

export function parseEnrollmentCancellationCsv(csv: string): EnrollmentCancellationCsvRow[] {
  const rows = parse(csv, {
    columns: (cols: string[]) => {
      validateCsvHeaders(
        cols,
        ENROLLMENT_CANCELLATION_CSV_COLUMNS,
        "受講登録取消 (enrollment_cancellation)",
      );
      return cols;
    },
    skip_empty_lines: true,
    trim: true,
    bom: true,
  }) as Record<string, string>[];
  return rows.map((r) => EnrollmentCancellationCsvRow.parse(r));
}

export function serializeEnrollmentCancellationCsv(rows: EnrollmentCancellationCsvRow[]): string {
  return stringify(rows, {
    header: true,
    columns: [...ENROLLMENT_CANCELLATION_CSV_COLUMNS],
    bom: false,
    // Values chosen by the partner must not be read as spreadsheet formulas.
    escape_formulas: true,
  });
}

export interface EnrollmentCancellationImportContext {
  iss: string;
  /** Recipient institution (spec v2 `aud`). */
  aud: string;
  iat?: number;
  /**
   * Resolved `request_id` of the enrollment workflow being cancelled.
   * The caller looks this up from audit by matching the matching
   * enrollment_confirmation's `(local_context.学生ID, target_course_id,
   * target_term)`.
   */
  request_id: string;
}

export interface EnrollmentCancellationImportResult {
  message: EnrollmentCancellation;
}

/**
 * Convert one CSV row to a signed-ready {@link EnrollmentCancellation}.
 * The wire payload only carries the request_id (binding to the original
 * workflow) and the reason — student PII is not re-included.
 */
export function rowToEnrollmentCancellation(
  row: EnrollmentCancellationCsvRow,
  ctx: EnrollmentCancellationImportContext,
): EnrollmentCancellationImportResult {
  const message: EnrollmentCancellation = {
    iss: ctx.iss,
    aud: ctx.aud,
    iat: ctx.iat ?? Math.floor(Date.now() / 1000),
    request_id: ctx.request_id,
    msg_type: "enrollment_cancellation",
    reason: row.理由,
  };
  return { message };
}

export interface EnrollmentCancellationExportContext {
  /**
   * Institution-local 学生ID for this row (from the audit entry's
   * `local_context.学生ID`). On home side this is the registrar's real
   * student ID; on host side it is the temp student ID assigned at
   * inquiry / enrollment receive time.
   */
  学生ID: string;
  /**
   * Course / term carried from the matching enrollment_confirmation
   * (the cancellation message itself only has request_id + reason).
   */
  コースID: string;
  年度: string;
  /** Counter-party `iss` — read from the audit entry's verified sender. */
  相手機関: string;
}

export function enrollmentCancellationToRow(
  msg: EnrollmentCancellation,
  ctx: EnrollmentCancellationExportContext,
): EnrollmentCancellationCsvRow {
  return {
    相手機関: ctx.相手機関,
    学生ID: ctx.学生ID,
    コースID: ctx.コースID,
    年度: ctx.年度,
    理由: msg.reason,
  };
}
