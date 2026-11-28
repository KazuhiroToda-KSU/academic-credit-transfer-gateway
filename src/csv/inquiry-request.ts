import { randomUUID } from "node:crypto";
import { parse } from "csv-parse/sync";
import { stringify } from "csv-stringify/sync";
import { z } from "zod";
import type { InquiryRequest } from "../messages/index.js";
import { validateCsvHeaders } from "./header-check.js";

/**
 * The 5-column CSV used at the inquiry phase (paper Fig. 2 Step 3).
 *
 * Direction:
 * - **Input** at the home Gateway: produced by the home registrar after
 *   aggregating individual student applications. **Contains no student PII**
 *   per the paper's data minimization principle — only `学生ID` (a
 *   home-internal identifier kept in audit local_context) and the course /
 *   term / prerequisite-attestation tuple flow.
 * - **Output** at the host Gateway: assembled from incoming JWS
 *   `inquiry_request` messages so the host registrar can review them.
 *
 * `学生ID` semantics by side:
 * - Home input: the home registrar's local application identifier
 *   (e.g., `APP-2026-001`). Stored in the home Gateway's audit local_context;
 *   never transmitted in the JWS payload.
 * - Host export: the JWS `request_id` (UUID), since the host has no
 *   home-side identifier. The host registrar uses this UUID as the join
 *   key when later producing the inquiry_response CSV.
 */
export const INQUIRY_REQUEST_CSV_COLUMNS = [
  "相手機関",
  "学生ID",
  "コースID",
  "年度",
  "修得済み前提単位",
] as const;

export const InquiryRequestCsvRow = z.object({
  // Counter-party `iss` (e.g., "https://univ-b.example"):
  // - Home input  : recipient = the host institution to send this row to.
  // - Host export : sender    = the home institution this inquiry came from.
  // Multi-host PoC requires this routing key per row.
  相手機関: z.string().min(1),
  学生ID: z.string().min(1),
  コースID: z.string().min(1),
  年度: z.string().min(1),
  // Semicolon-separated list of home-side course IDs (e.g. "MATH-101;MATH-102").
  // Empty string means "no prior completions to report".
  修得済み前提単位: z.string().default(""),
});
export type InquiryRequestCsvRow = z.infer<typeof InquiryRequestCsvRow>;

export function parseInquiryRequestCsv(csv: string): InquiryRequestCsvRow[] {
  const rows = parse(csv, {
    columns: (cols: string[]) => {
      validateCsvHeaders(cols, INQUIRY_REQUEST_CSV_COLUMNS, "履修照会 (inquiry_request)");
      return cols;
    },
    skip_empty_lines: true,
    trim: true,
    bom: true,
  }) as Record<string, string>[];
  return rows.map((r) => InquiryRequestCsvRow.parse(r));
}

export function serializeInquiryRequestCsv(rows: InquiryRequestCsvRow[]): string {
  return stringify(rows, {
    header: true,
    columns: [...INQUIRY_REQUEST_CSV_COLUMNS],
    bom: false,
    // Values chosen by the partner must not be read as spreadsheet formulas.
    escape_formulas: true,
  });
}

/**
 * Split a semicolon-separated 修得済み前提単位 cell into a list of home-side
 * course IDs. Whitespace around each ID is trimmed; empty IDs are dropped.
 * Both `;` (ASCII) and `；` (full-width) are accepted as separators.
 */
function parseCourseIdList(s: string): string[] {
  return s
    .split(/[;；]/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
}

/** Inverse of {@link parseCourseIdList} — joins with ASCII `;`. */
function serializeCourseIdList(ids: readonly string[]): string {
  return ids.join(";");
}

export interface InquiryRequestImportContext {
  iss: string;
  /** Recipient institution (spec v2 `aud`). */
  aud: string;
  iat?: number;
  request_id?: string;
}

export interface InquiryRequestImportResult {
  message: InquiryRequest;
  local_context: { 学生ID: string };
}

/**
 * Convert one CSV row to a signed-ready {@link InquiryRequest}.
 *
 * `学生ID` does NOT flow over the protocol (data minimization). It is
 * returned in `local_context` so the home Gateway can stash it in the audit
 * trail and join back on `request_id` when later receiving the matching
 * `inquiry_response`.
 */
export function rowToInquiryRequest(
  row: InquiryRequestCsvRow,
  ctx: InquiryRequestImportContext,
): InquiryRequestImportResult {
  const message: InquiryRequest = {
    iss: ctx.iss,
    aud: ctx.aud,
    iat: ctx.iat ?? Math.floor(Date.now() / 1000),
    request_id: ctx.request_id ?? randomUUID(),
    msg_type: "inquiry_request",
    target_course_id: row.コースID,
    target_term: row.年度,
    prerequisites_completed: parseCourseIdList(row.修得済み前提単位),
  };
  return { message, local_context: { 学生ID: row.学生ID } };
}

export interface InquiryRequestExportContext {
  /**
   * Institution-local 学生ID to put in the exported row. Comes from the
   * audit entry's `local_context.学生ID`, which the receiving Gateway
   * populates on receive: home reuses its own outgoing 学生ID; host
   * assigns a freshly-issued temporary student ID (e.g., `T-001`).
   *
   * The wire-level `request_id` (UUID) is deliberately NOT exposed in
   * the CSV — it stays inside Layer 2.
   */
  学生ID: string;
  /**
   * The counter-party institution's `iss` for the exported row. From the
   * exporter's perspective:
   * - Host exporting received inquiry_request → sender iss (the home that sent)
   * - Home exporting received message         → sender iss (the host that sent)
   * Read from the audit entry's `iss` (verified sender) for incoming rows.
   */
  相手機関: string;
}

/**
 * Convert a received {@link InquiryRequest} to a CSV row using the caller's
 * institution-local 学生ID and the verified sender `iss`.
 */
export function inquiryRequestToRow(
  msg: InquiryRequest,
  ctx: InquiryRequestExportContext,
): InquiryRequestCsvRow {
  return {
    相手機関: ctx.相手機関,
    学生ID: ctx.学生ID,
    コースID: msg.target_course_id,
    年度: msg.target_term,
    修得済み前提単位: serializeCourseIdList(msg.prerequisites_completed),
  };
}
