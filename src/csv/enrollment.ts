import { randomUUID } from "node:crypto";
import { parse } from "csv-parse/sync";
import { stringify } from "csv-stringify/sync";
import { z } from "zod";
import type { EnrollmentConfirmation } from "../messages/index.js";
import { validateCsvHeaders } from "./header-check.js";

/**
 * The 7-column CSV used at the enrollment-registration phase.
 *
 * Direction:
 * - **Input** at Gateway A (home): produced by the home registrar's records
 *   system; one row = one student × one course.
 * - **Output** at Gateway B (host): assembled from incoming JWS
 *   `enrollment_confirmation` messages so the host LMS / 事務 can
 *   pre-provision Moodle accounts.
 */
export const ENROLLMENT_CSV_COLUMNS = [
  "相手機関",
  "学生ID",
  "姓",
  "名",
  "メールアドレス",
  "学認subjectId",
  "コースID",
  "年度",
] as const;

export const EnrollmentCsvRow = z.object({
  // Counter-party `iss` (host school for home input; sender for host export).
  相手機関: z.string().min(1),
  学生ID: z.string().min(1),
  姓: z.string().min(1),
  名: z.string().min(1),
  メールアドレス: z.string().refine((v) => v === "" || /^\S+@\S+\.\S+$/.test(v), {
    message: "must be a valid email or empty",
  }),
  学認subjectId: z.string().min(1),
  コースID: z.string().min(1),
  年度: z.string().min(1),
});
export type EnrollmentCsvRow = z.infer<typeof EnrollmentCsvRow>;

export function parseEnrollmentCsv(csv: string): EnrollmentCsvRow[] {
  const rows = parse(csv, {
    columns: (cols: string[]) => {
      validateCsvHeaders(cols, ENROLLMENT_CSV_COLUMNS, "受講登録 (enrollment_confirmation)");
      return cols;
    },
    skip_empty_lines: true,
    trim: true,
    bom: true,
  }) as Record<string, string>[];
  return rows.map((r) => EnrollmentCsvRow.parse(r));
}

export function serializeEnrollmentCsv(rows: EnrollmentCsvRow[]): string {
  return stringify(rows, {
    header: true,
    columns: [...ENROLLMENT_CSV_COLUMNS],
    bom: false,
    // Values chosen by the partner must not be read as spreadsheet formulas.
    escape_formulas: true,
  });
}

export interface EnrollmentImportContext {
  iss: string;
  /** Recipient institution (spec v2 `aud`) — derived from the course map. */
  aud: string;
  /** Defaults to current epoch seconds. */
  iat?: number;
  /** Defaults to a fresh UUID. */
  request_id?: string;
  /**
   * GatewayConfig.send_student_name — true のとき CSV の 姓/名 を
   * `student_display_name` として送信する(既定 false = 送らない)。
   */
  sendStudentName?: boolean;
}

export interface EnrollmentImportResult {
  message: EnrollmentConfirmation;
  local_context: { 学生ID: string };
}

/**
 * Convert one CSV row to a signed-ready {@link EnrollmentConfirmation}.
 *
 * Spec v2 default: no name crosses the wire — 姓/名 columns are accepted
 * in the CSV but neither sent nor retained, unless the agreement opts in
 * via `ctx.sendStudentName`. `学生ID` does NOT flow over the
 * protocol either; it is returned in `local_context` for audit-trail
 * display.
 */
export function rowToEnrollmentConfirmation(
  row: EnrollmentCsvRow,
  ctx: EnrollmentImportContext,
): EnrollmentImportResult {
  const message: EnrollmentConfirmation = {
    iss: ctx.iss,
    aud: ctx.aud,
    iat: ctx.iat ?? Math.floor(Date.now() / 1000),
    request_id: ctx.request_id ?? randomUUID(),
    msg_type: "enrollment_confirmation",
    student_shared_id: row.学認subjectId,
    target_course_id: row.コースID,
    target_term: row.年度,
  };
  if (row.メールアドレス !== "") {
    message.student_email = row.メールアドレス;
  }
  if (ctx.sendStudentName) {
    const name = `${row.姓} ${row.名}`.trim();
    if (name) message.student_display_name = name;
  }
  return {
    message,
    local_context: { 学生ID: row.学生ID },
  };
}

export interface EnrollmentExportContext {
  /**
   * Institution-local 学生ID for this row. On host side this is the temp
   * student ID assigned at inquiry_request receive time and reused here
   * (resolved from `audit.local_context.学生ID`). On home side this is
   * the home registrar's own student ID echoed back from outgoing audit.
   */
  学生ID: string;
  /** Counter-party `iss` — read from the audit entry's verified sender. */
  相手機関: string;
}

/**
 * Convert a received {@link EnrollmentConfirmation} to a CSV row using the
 * caller's institution-local 学生ID (from the audit's `local_context`).
 */
export function enrollmentConfirmationToRow(
  msg: EnrollmentConfirmation,
  ctx: EnrollmentExportContext,
): EnrollmentCsvRow {
  // Spec v2 default: names do not cross the wire — the 姓/名 columns stay
  // blank. When the sender opted in (`send_student_name`), split
  // student_display_name on whitespace: 先頭トークン=姓、残り=名。分割
  // 不能なら 姓 に全部(spec/csv-formats.md の運用合意)。
  const [sei = "", ...rest] = (msg.student_display_name ?? "").split(/[\s　]+/);
  return {
    相手機関: ctx.相手機関,
    学生ID: ctx.学生ID,
    姓: sei,
    名: rest.join(" "),
    メールアドレス: msg.student_email ?? "",
    学認subjectId: msg.student_shared_id,
    コースID: msg.target_course_id,
    年度: msg.target_term,
  };
}
