import { parse } from "csv-parse/sync";
import { stringify } from "csv-stringify/sync";
import { z } from "zod";
import type { InquiryResponse, InquiryResponseStatus } from "../messages/index.js";
import { validateCsvHeaders } from "./header-check.js";

/**
 * The 4-column CSV used at the inquiry-reply phase (paper Fig. 2 Step 4).
 *
 * The `request_id` (UUID) is **not** in this CSV — it stays inside Layer 2
 * audit and is never seen by either institution's office staff. Both sides
 * key on `学生ID`, but its meaning is institution-local:
 *
 * - **Input** at the host Gateway: `学生ID` is the host's own temporary
 *   student ID (e.g., `T-001`) assigned by the host Gateway when it
 *   received the inquiry_request. The host registrar reviews each row
 *   and writes `acceptable` / `not_acceptable`. The host Gateway looks
 *   up the corresponding `request_id` from its incoming inquiry_request
 *   audit by matching `local_context.学生ID === row.学生ID`.
 * - **Output** at the home Gateway: `学生ID` is reconstructed from the
 *   home audit's outgoing inquiry_request `local_context.学生ID`
 *   (e.g., `2024001` — the home registrar's actual student record key)
 *   joined by `request_id`. So the same wire response shows different
 *   `学生ID` values on the two sides, but each side sees its own
 *   familiar identifier.
 */
export const INQUIRY_RESPONSE_CSV_COLUMNS = ["相手機関", "学生ID", "ステータス", "理由"] as const;

export const InquiryResponseCsvRow = z.object({
  // Counter-party `iss`:
  // - Host input  : recipient = the home institution this response is sent to.
  // - Home export : sender    = the host institution that produced this response.
  相手機関: z.string().min(1),
  学生ID: z.string().min(1),
  ステータス: z.string().min(1),
  理由: z.string().default(""),
});
export type InquiryResponseCsvRow = z.infer<typeof InquiryResponseCsvRow>;

export function parseInquiryResponseCsv(csv: string): InquiryResponseCsvRow[] {
  const rows = parse(csv, {
    columns: (cols: string[]) => {
      validateCsvHeaders(cols, INQUIRY_RESPONSE_CSV_COLUMNS, "照会応答 (inquiry_response)");
      return cols;
    },
    skip_empty_lines: true,
    trim: true,
    bom: true,
  }) as Record<string, string>[];
  return rows.map((r) => InquiryResponseCsvRow.parse(r));
}

export function serializeInquiryResponseCsv(rows: InquiryResponseCsvRow[]): string {
  return stringify(rows, {
    header: true,
    columns: [...INQUIRY_RESPONSE_CSV_COLUMNS],
    bom: false,
    // Values chosen by the partner must not be read as spreadsheet formulas.
    escape_formulas: true,
  });
}

const ACCEPTABLE_LITERALS = new Set(["acceptable", "受入可", "受入れ可", "ok", "yes", "可", "○"]);
const NOT_ACCEPTABLE_LITERALS = new Set([
  "not_acceptable",
  "受入不可",
  "受入れ不可",
  "ng",
  "no",
  "不可",
  "×",
]);

function parseStatus(s: string): InquiryResponseStatus {
  const v = s.trim().toLowerCase();
  if (ACCEPTABLE_LITERALS.has(v)) return "acceptable";
  if (NOT_ACCEPTABLE_LITERALS.has(v)) return "not_acceptable";
  throw new Error(
    `ステータス must be acceptable / not_acceptable (or a Japanese equivalent); got: "${s}"`,
  );
}

export interface InquiryResponseImportContext {
  iss: string;
  /** Recipient institution (spec v2 `aud`). */
  aud: string;
  iat?: number;
  /**
   * Resolved `request_id` for this row. The caller looks this up from the
   * host Gateway's incoming inquiry_request audit, matching
   * `local_context.学生ID === row.学生ID`. The 学生ID itself stays out of
   * the wire payload (data minimization).
   */
  request_id: string;
}

export interface InquiryResponseImportResult {
  message: InquiryResponse;
}

/**
 * Convert one CSV row to a signed-ready {@link InquiryResponse}. The host
 * Gateway runs this with `request_id` already resolved by the caller from
 * the `学生ID` column via audit lookup.
 */
export function rowToInquiryResponse(
  row: InquiryResponseCsvRow,
  ctx: InquiryResponseImportContext,
): InquiryResponseImportResult {
  const message: InquiryResponse = {
    iss: ctx.iss,
    aud: ctx.aud,
    iat: ctx.iat ?? Math.floor(Date.now() / 1000),
    request_id: ctx.request_id,
    msg_type: "inquiry_response",
    status: parseStatus(row.ステータス),
  };
  if (row.理由 !== "") message.reason = row.理由;
  return { message };
}

export interface InquiryResponseExportContext {
  /**
   * The institution-local `学生ID` to put in the exported row. On the home
   * side this is recovered from the outgoing inquiry_request's
   * `local_context.学生ID` (joined on `request_id`); on the host side it
   * is the host's own temp ID, also from `local_context.学生ID` of the
   * incoming inquiry_request. The receiving Gateway always populates
   * `local_context` at audit-append time, so the caller passes its value
   * here directly.
   */
  学生ID: string;
  /**
   * Counter-party `iss` from the exporter's perspective. For incoming rows
   * this is the verified sender `iss`; the caller reads it from the
   * audit entry's `iss` field.
   */
  相手機関: string;
}

export function inquiryResponseToRow(
  msg: InquiryResponse,
  ctx: InquiryResponseExportContext,
): InquiryResponseCsvRow {
  return {
    相手機関: ctx.相手機関,
    学生ID: ctx.学生ID,
    ステータス: msg.status,
    理由: msg.reason ?? "",
  };
}
