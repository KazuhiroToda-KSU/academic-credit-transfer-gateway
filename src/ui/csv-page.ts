import { JsonlDownloadLog } from "../audit/downloads.js";
import type { AuditEntry, JsonlAuditTrail } from "../audit/jsonl.js";
import {
  type EnrollmentCancellationImportContext,
  enrollmentCancellationToRow,
  parseEnrollmentCancellationCsv,
  rowToEnrollmentCancellation,
  serializeEnrollmentCancellationCsv,
} from "../csv/enrollment-cancellation.js";
import {
  type EnrollmentImportContext,
  enrollmentConfirmationToRow,
  parseEnrollmentCsv,
  rowToEnrollmentConfirmation,
  serializeEnrollmentCsv,
} from "../csv/enrollment.js";
import {
  type GradeImportContext,
  gradeReportToRow,
  parseGradeCsv,
  rowToGradeReport,
  serializeGradeCsv,
} from "../csv/grade.js";
import {
  type InquiryRequestImportContext,
  inquiryRequestToRow,
  parseInquiryRequestCsv,
  rowToInquiryRequest,
  serializeInquiryRequestCsv,
} from "../csv/inquiry-request.js";
import {
  type InquiryResponseImportContext,
  inquiryResponseToRow,
  parseInquiryResponseCsv,
  rowToInquiryResponse,
  serializeInquiryResponseCsv,
} from "../csv/inquiry-response.js";
import { type ClientTls, sendMessage } from "../gateway/client.js";
import { signMessage } from "../jws/sign.js";
import type { AgreementList, Jwk } from "../keys/agreement-list.js";
import type { Message } from "../messages/index.js";
import {
  findActiveEnrollment,
  findPriorEnrollment,
  findPriorInquiry,
  findPriorOutgoingInquiry,
  hasPriorOutgoing,
} from "../workflow/category.js";
import { e } from "./escape.js";
import { formatJst } from "./format.js";
import { findInstitutionName, layout } from "./layout.js";
import { displayIdForOutgoing } from "./transaction-id.js";

export interface CsvPageDeps {
  /**
   * Pre-rendered pilot ("実証実験用") section HTML. When set, every render
   * of the CSV page — including error re-renders — keeps the section at
   * the top. Built once in routes.ts from the pilot config.
   */
  pilotSectionHtml?: string;
  /**
   * 大学様式でのエクスポート(受信→CSV)ボタン。該当 kind のカードに
   * 追加表示する(例: home の成績通知 → サンプル教務システム形式)。
   */
  pilotExports?: ReadonlyArray<{ kind: CsvKind; href: string; label: string }>;
  iss: string;
  privateJwk: Jwk;
  agreementList: AgreementList;
  audit: JsonlAuditTrail;
  downloadLog: JsonlDownloadLog;
  /** Own TLS materials for mTLS to peer Gateways. Undefined in legacy HTTP mode. */
  tls?: ClientTls;
  /**
   * Subset of protocol message types the Gateway is configured to handle
   * (mirrors `GatewayConfig.enabled_msg_types`). When set, only the
   * matching CSV kinds are shown in the import/export selectors. When
   * undefined, all CSV kinds are shown (legacy / generic default).
   */
  enabledMsgTypes?: ReadonlyArray<Message["msg_type"]>;
  /**
   * Operational role of this Gateway. When set, the import form
   * replaces the generic kind dropdown with role-driven primary /
   * secondary upload CTAs. Server-side handling is unaffected.
   */
  role?: "home" | "host";
  /** GatewayConfig.send_student_name — 受講登録に氏名を含めて送信。 */
  sendStudentName?: boolean;
  /**
   * Deployment-specific iss → short-code map used for transaction
   * display IDs on the import result page. See
   * `GatewayConfig.institution_codes`.
   */
  institutionCodes?: Readonly<Record<string, string>>;
}

export type CsvKind =
  | "inquiry-request"
  | "inquiry-response"
  | "enrollment"
  | "enrollment-cancellation"
  | "grade";

const KIND_TO_MSG_TYPE: Record<CsvKind, Message["msg_type"]> = {
  "inquiry-request": "inquiry_request",
  "inquiry-response": "inquiry_response",
  enrollment: "enrollment_confirmation",
  "enrollment-cancellation": "enrollment_cancellation",
  grade: "grade_report",
};

const KIND_LABEL: Record<CsvKind, string> = {
  "inquiry-request": "履修照会 (inquiry_request)",
  "inquiry-response": "照会応答 (inquiry_response)",
  enrollment: "受講登録 (enrollment_confirmation)",
  "enrollment-cancellation": "受講登録取消 (enrollment_cancellation)",
  grade: "成績通知 (grade_report)",
};

export const ALL_CSV_KINDS: readonly CsvKind[] = [
  "inquiry-request",
  "inquiry-response",
  "enrollment",
  "enrollment-cancellation",
  "grade",
];

/**
 * Filter the full CSV kind list down to those whose mapped `msg_type` is
 * in the Gateway's `enabled_msg_types` config (if set). When the deps
 * field is undefined, returns the full list (no filtering).
 */
export function enabledCsvKinds(deps: Pick<CsvPageDeps, "enabledMsgTypes">): readonly CsvKind[] {
  if (!deps.enabledMsgTypes) return ALL_CSV_KINDS;
  const allowed = new Set<string>(deps.enabledMsgTypes);
  return ALL_CSV_KINDS.filter((k) => allowed.has(KIND_TO_MSG_TYPE[k]));
}

/**
 * Which CSV kinds this Gateway *sends* (i.e. uploads via the dashboard
 * import form), in priority order. Computed from `role`:
 * - `"home"` sends inquiry-request → enrollment → enrollment-cancellation
 * - `"host"` sends inquiry-response → grade → enrollment-cancellation
 *
 * Intersected with `enabledMsgTypes` so e.g. a home Gateway in the pilot
 * (no inquiry) ends up sending [enrollment, enrollment-cancellation].
 *
 * Returns `[]` when no role is configured (caller falls back to the
 * legacy generic dropdown).
 */
export function sendableCsvKindsForRole(
  deps: Pick<CsvPageDeps, "role" | "enabledMsgTypes">,
): readonly CsvKind[] {
  if (!deps.role) return [];
  const ROLE_SEND_PRIORITY: Record<"home" | "host", readonly CsvKind[]> = {
    home: ["inquiry-request", "enrollment", "enrollment-cancellation"],
    host: ["inquiry-response", "grade", "enrollment-cancellation"],
  };
  const candidates = ROLE_SEND_PRIORITY[deps.role];
  if (!deps.enabledMsgTypes) return candidates;
  const allowed = new Set<string>(deps.enabledMsgTypes);
  return candidates.filter((k) => allowed.has(KIND_TO_MSG_TYPE[k]));
}

function isCsvKind(s: unknown): s is CsvKind {
  return (
    typeof s === "string" &&
    (s === "inquiry-request" ||
      s === "inquiry-response" ||
      s === "enrollment" ||
      s === "enrollment-cancellation" ||
      s === "grade")
  );
}

export function parseCsvKind(s: unknown): CsvKind | null {
  return isCsvKind(s) ? s : null;
}

// ---------------- index page ----------------

interface ExportSummary {
  kind: CsvKind;
  /** Total received messages of this kind in the audit. */
  total: number;
  /** Subset that has not yet appeared in the download log. */
  unexported: number;
}

export async function gatherExportSummaries(deps: CsvPageDeps): Promise<ExportSummary[]> {
  const audit = await deps.audit.readAll();
  const downloadedKeys = await JsonlDownloadLog.downloadedKeys(deps.downloadLog);
  return enabledCsvKinds(deps).map((kind) => {
    const targetType = KIND_TO_MSG_TYPE[kind];
    const incoming = audit.filter(
      (en) => en.direction === "incoming" && en.msg_type === targetType,
    );
    const unexported = incoming.filter(
      (en) => !downloadedKeys.has(JsonlDownloadLog.keyOf(en.request_id, en.msg_type)),
    ).length;
    return { kind, total: incoming.length, unexported };
  });
}

export async function renderCsvPage(
  deps: CsvPageDeps,
  alert?: { kind: "info" | "success" | "error"; html: string },
  pilotSectionHtml?: string,
): Promise<string> {
  const kindOptions = enabledCsvKinds(deps)
    .map((k) => `<option value="${e(k)}">${e(KIND_LABEL[k])}</option>`)
    .join("");

  const alertBlock = alert ? `<div class="alert alert-${alert.kind}">${alert.html}</div>` : "";
  const pilotBlock = pilotSectionHtml ?? deps.pilotSectionHtml ?? "";

  const summaries = await gatherExportSummaries(deps);
  const totalUnexported = summaries.reduce((sum, s) => sum + s.unexported, 0);

  const exportRows = summaries
    .map((s) => {
      const has = s.unexported > 0;
      const empty = s.total === 0;
      return `<div class="card" style="display:flex;align-items:center;justify-content:space-between;gap:1rem;${
        has ? "border-color:var(--red-600)" : empty ? "background:var(--gray-50)" : ""
      }">
        <div>
          <div style="font-weight:500">${e(KIND_LABEL[s.kind])}</div>
          <div class="muted" style="font-size:0.8125rem;margin-top:0.25rem">
            未エクスポート ${
              has
                ? `<span class="badge badge-error">${e(s.unexported)}</span>`
                : `<span class="badge" style="background:var(--gray-100);color:var(--gray-500)">0</span>`
            }
            ／ 受信合計 <code>${e(s.total)}</code>
          </div>
        </div>
        <div style="display:flex;gap:0.5rem;align-items:center;flex-wrap:wrap;justify-content:flex-end">
          ${(deps.pilotExports ?? [])
            .filter((p) => p.kind === s.kind)
            .map((p) =>
              s.unexported > 0
                ? `<a href="${e(p.href)}" class="button">${e(p.label)}(未処理 ${e(s.unexported)} 件)</a>`
                : "",
            )
            .join("")}
          <a href="/ui/csv/select?kind=${e(s.kind)}"
             class="button button-secondary">
            選択画面へ →
          </a>
        </div>
      </div>`;
    })
    .join("");

  const exportSummaryHeader =
    totalUnexported > 0
      ? `<p class="muted">受信した JWS のうち、まだ CSV エクスポートしていないものが <strong>${e(totalUnexported)} 件</strong> あります。種別を選んで選択画面へ進んでください。</p>`
      : `<p class="muted">受信した JWS で未エクスポートのものはありません。新たな受信があれば下記カウントが更新されます。</p>`;

  // Pilot 構成では大学別 CSV カード(pilotBlock)が唯一の送信入口 —
  // 汎用「インポート (CSV → JWS → 送信)」フォームは pilot 構成では使わない
  // ため表示しない(事務担当者の入口を 1 つに絞る)。汎用 deployment
  // (pilot 設定なし)では従来どおり表示する。
  const importSection = pilotBlock
    ? ""
    : `
    <h2 id="import" style="margin-top:2rem">インポート (CSV → JWS → 送信)</h2>
    ${renderImportForms(deps, kindOptions)}`;

  const content = `
    <h1>CSV 入出力</h1>
    ${alertBlock}
    ${pilotBlock}

    <h2 style="margin-top:1rem">エクスポート (受信 → CSV)</h2>
    ${exportSummaryHeader}
    <div class="card-grid" style="grid-template-columns:repeat(auto-fit, minmax(380px, 1fr))">
      ${exportRows}
    </div>
    ${importSection}
  `;

  return layout(content, {
    title: "CSV 入出力",
    iss: deps.iss,
    displayName: findInstitutionName(deps.iss, deps.agreementList),
    active: "csv",
  });
}

/**
 * Render the import form section. When `deps.role` is set, the generic
 * kind dropdown is replaced by role-driven CTAs: a primary (large)
 * upload form for the role's main message kind, and a secondary
 * (smaller) form for `enrollment_cancellation` if it is in the
 * sendable set. When `deps.role` is unset, falls back to the legacy
 * single form with a dropdown.
 *
 * Role-driven layout was added for the pilot deployment:
 * the registrar uses one Gateway with a fixed role, so making them
 * select the kind every upload was redundant.
 */
function renderImportForms(
  deps: Pick<CsvPageDeps, "role" | "enabledMsgTypes">,
  kindOptionsForLegacy: string,
): string {
  const sendKinds = sendableCsvKindsForRole(deps);
  const intro = `
    <p class="muted" style="margin-top:0">
      CSV をアップロードしてプレビュー → 確認後に送信。
      送信先は CSV の <code>相手機関</code> 列から行ごとに自動解決します。
    </p>`;

  if (sendKinds.length === 0) {
    // Legacy / generic UI: a single dropdown over all enabled kinds.
    return `
    <div class="card">
      ${intro}
      <form method="POST" action="/ui/csv/preview" enctype="multipart/form-data">
        <div class="field">
          <label for="kind-import">メッセージ種別</label>
          <select name="kind" id="kind-import" required>${kindOptionsForLegacy}</select>
        </div>
        <div class="field">
          <label for="csv">CSV ファイル</label>
          <input type="file" name="csv" id="csv" accept=".csv,text/csv" required>
        </div>
        <div class="actions">
          <button type="submit">プレビュー →</button>
        </div>
      </form>
    </div>`;
  }

  const [primary, ...secondaries] = sendKinds;
  if (!primary) return ""; // Defensive — sendKinds is non-empty here.

  const primaryForm = `
    <div class="card" style="border-color:var(--blue-600,#2563eb)">
      ${intro}
      <form method="POST" action="/ui/csv/preview" enctype="multipart/form-data">
        <input type="hidden" name="kind" value="${e(primary)}">
        <div class="field">
          <label for="csv-primary">${e(KIND_LABEL[primary])} CSV ファイル</label>
          <input type="file" name="csv" id="csv-primary" accept=".csv,text/csv" required>
        </div>
        <div class="actions">
          <button type="submit">${e(KIND_LABEL[primary])} をプレビュー →</button>
        </div>
      </form>
    </div>`;

  const secondaryForms = secondaries
    .map(
      (k, i) => `
    <div class="card" style="background:var(--gray-50,#f9fafb);margin-top:1rem">
      <details${i === 0 ? "" : ""}>
        <summary class="muted" style="cursor:pointer">
          ${e(KIND_LABEL[k])} を送る場合はこちら
        </summary>
        <form method="POST" action="/ui/csv/preview" enctype="multipart/form-data" style="margin-top:0.75rem">
          <input type="hidden" name="kind" value="${e(k)}">
          <div class="field">
            <label for="csv-${e(k)}">${e(KIND_LABEL[k])} CSV ファイル</label>
            <input type="file" name="csv" id="csv-${e(k)}" accept=".csv,text/csv" required>
          </div>
          <div class="actions">
            <button type="submit">${e(KIND_LABEL[k])} をプレビュー →</button>
          </div>
        </form>
      </details>
    </div>`,
    )
    .join("");

  return primaryForm + secondaryForms;
}

// ---------------- preview page ----------------

export interface PreviewArgs {
  kind: CsvKind;
  csvText: string;
}

export interface ParsedPreview {
  kind: CsvKind;
  rowCount: number;
  /** Column headers in display order. */
  columns: string[];
  /** First N rows as cell arrays. */
  rows: string[][];
}

export function parseCsvForPreview(kind: CsvKind, csvText: string): ParsedPreview {
  switch (kind) {
    case "inquiry-request": {
      const rows = parseInquiryRequestCsv(csvText);
      return {
        kind,
        rowCount: rows.length,
        columns: ["相手機関", "学生ID", "コースID", "年度", "修得済み前提単位"],
        rows: rows.map((r) => [r.相手機関, r.学生ID, r.コースID, r.年度, r.修得済み前提単位]),
      };
    }
    case "inquiry-response": {
      const rows = parseInquiryResponseCsv(csvText);
      return {
        kind,
        rowCount: rows.length,
        columns: ["相手機関", "学生ID", "ステータス", "理由"],
        rows: rows.map((r) => [r.相手機関, r.学生ID, r.ステータス, r.理由]),
      };
    }
    case "enrollment": {
      const rows = parseEnrollmentCsv(csvText);
      return {
        kind,
        rowCount: rows.length,
        columns: [
          "相手機関",
          "学生ID",
          "姓",
          "名",
          "メールアドレス",
          "学認subjectId",
          "コースID",
          "年度",
        ],
        rows: rows.map((r) => [
          r.相手機関,
          r.学生ID,
          r.姓,
          r.名,
          r.メールアドレス,
          r.学認subjectId,
          r.コースID,
          r.年度,
        ]),
      };
    }
    case "enrollment-cancellation": {
      const rows = parseEnrollmentCancellationCsv(csvText);
      return {
        kind,
        rowCount: rows.length,
        columns: ["相手機関", "学生ID", "コースID", "年度", "理由"],
        rows: rows.map((r) => [r.相手機関, r.学生ID, r.コースID, r.年度, r.理由]),
      };
    }
    case "grade": {
      const rows = parseGradeCsv(csvText);
      return {
        kind,
        rowCount: rows.length,
        columns: [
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
        ],
        rows: rows.map((r) => [
          r.相手機関,
          r.学生ID,
          r.姓,
          r.名,
          r.バッジ名,
          r.コースID,
          r.コース名,
          r.年度,
          r.素点,
          r.フィードバック,
          r.ハッシュ,
          r.単位数,
          r.合否,
        ]),
      };
    }
  }
}

export function renderCsvPreview(
  deps: CsvPageDeps,
  args: PreviewArgs,
  preview: ParsedPreview,
): string {
  const head = `<tr>${preview.columns.map((c) => `<th>${e(c)}</th>`).join("")}</tr>`;
  const body =
    preview.rows.length === 0
      ? `<tr><td colspan="${preview.columns.length}" class="muted">行がありません</td></tr>`
      : preview.rows
          .map((cells) => `<tr>${cells.map((c) => `<td>${e(c)}</td>`).join("")}</tr>`)
          .join("");

  // Per-peer summary derived from the CSV's 相手機関 column.
  const peerColIdx = preview.columns.indexOf("相手機関");
  const peerCounts = new Map<string, number>();
  if (peerColIdx >= 0) {
    for (const cells of preview.rows) {
      const peer = cells[peerColIdx] ?? "";
      peerCounts.set(peer, (peerCounts.get(peer) ?? 0) + 1);
    }
  }
  const peerSummary =
    peerCounts.size === 0
      ? '<span class="muted">(相手機関列が見つかりません)</span>'
      : Array.from(peerCounts.entries())
          .sort()
          .map(([peer, n]) => `<code>${e(peer)}</code>: <strong>${e(n)}</strong> 件`)
          .join(" / ");

  const content = `
    <h1>送信プレビュー</h1>
    <p class="muted">
      <code>${e(args.kind)}</code> の CSV、<strong>${e(preview.rowCount)} 行</strong>を
      行ごとの <code>相手機関</code> 列に従って送信します。
    </p>
    <p class="muted" style="margin-top:0.25rem">
      宛先内訳: ${peerSummary}
    </p>

    <table>
      <thead>${head}</thead>
      <tbody>${body}</tbody>
    </table>

    <form method="POST" action="/ui/csv/import" style="margin-top:1.5rem">
      <input type="hidden" name="kind" value="${e(args.kind)}">
      <input type="hidden" name="csv" value="${e(args.csvText)}">
      <div class="actions">
        <button type="submit">確定して送信 →</button>
        <a href="/ui/csv" class="button button-secondary">キャンセル</a>
      </div>
    </form>
  `;

  return layout(content, {
    title: "送信プレビュー",
    iss: deps.iss,
    displayName: findInstitutionName(deps.iss, deps.agreementList),
    active: "csv",
  });
}

// ---------------- send page ----------------

export interface ImportResultRow {
  request_id: string;
  /**
   * Recipient iss for outgoing rows. Used by the result page to render
   * the transaction display ID (e.g. `UNA-UNB-12345678`). Optional —
   * skip / pre-resolve failures may not have resolved the recipient.
   */
  recipient_iss?: string;
  ok: boolean;
  msg_type: string;
  status?: number;
  error?: string;
}

export interface ImportResult {
  kind: CsvKind;
  rows: ImportResultRow[];
}

export async function executeCsvImport(
  deps: CsvPageDeps,
  args: PreviewArgs,
): Promise<ImportResult> {
  const iat = Math.floor(Date.now() / 1000);
  const results: ImportResultRow[] = [];

  /**
   * Send one signed message to `recipientIss`. The recipient is passed in
   * (per-row) rather than read from `args` so we can route different rows
   * of the same CSV import to different host institutions (multi-host PoC).
   */
  const sendOne = async (
    msg: Message,
    localContext: Record<string, string>,
    recipientIss: string,
  ): Promise<void> => {
    try {
      const result = await sendMessage(msg, recipientIss, {
        agreementList: deps.agreementList,
        privateJwk: deps.privateJwk,
        tls: deps.tls,
      });
      const ok = result.status >= 200 && result.status < 300;
      const errorBody =
        !ok && result.body
          ? typeof result.body === "string"
            ? result.body
            : JSON.stringify(result.body)
          : undefined;
      // Always record outgoing in audit (success or fail) for forensics
      await deps.audit.append({
        ts: Math.floor(Date.now() / 1000),
        direction: "outgoing",
        iss: msg.iss,
        request_id: msg.request_id,
        msg_type: msg.msg_type,
        message: msg,
        jws: result.jws,
        local_context: ok ? localContext : { ...localContext, _failed: String(result.status) },
        recipient_iss: recipientIss,
      });
      results.push({
        request_id: msg.request_id,
        recipient_iss: recipientIss,
        msg_type: msg.msg_type,
        ok,
        status: result.status,
        ...(errorBody ? { error: errorBody } : {}),
      });
    } catch (err) {
      const jws = await signMessage(msg, deps.privateJwk).catch(() => "");
      if (jws) {
        await deps.audit.append({
          ts: Math.floor(Date.now() / 1000),
          direction: "outgoing",
          iss: msg.iss,
          request_id: msg.request_id,
          msg_type: msg.msg_type,
          message: msg,
          jws,
          local_context: {
            ...localContext,
            _exception: err instanceof Error ? err.message : String(err),
          },
          recipient_iss: recipientIss,
        });
      }
      results.push({
        request_id: msg.request_id,
        recipient_iss: recipientIss,
        msg_type: msg.msg_type,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  /**
   * Resolve the recipient `iss` for a single row from its 相手機関 column.
   * All CSV formats now require this column (zod min(1)), so a missing
   * value here means a malformed row that slipped past parsing.
   */
  function resolveRecipient(rowRecipient: string | undefined): string {
    if (!rowRecipient) {
      throw new Error("CSV の `相手機関` 列が空です。");
    }
    if (rowRecipient === deps.iss) {
      throw new Error(`相手機関 '${rowRecipient}' が自機関と同じです。送信できません。`);
    }
    const member = deps.agreementList.members.find((m) => m.iss === rowRecipient);
    if (!member) {
      const others = deps.agreementList.members
        .filter((m) => m.iss !== deps.iss)
        .map((m) => m.iss)
        .join(", ");
      throw new Error(
        `相手機関 '${rowRecipient}' は agreement_list に存在しません。協定済みの iss: ${others}`,
      );
    }
    return rowRecipient;
  }

  switch (args.kind) {
    case "inquiry-request": {
      const rows = parseInquiryRequestCsv(args.csvText);
      const auditEntries = await deps.audit.readAll();
      for (const row of rows) {
        let recipientIss: string;
        try {
          recipientIss = resolveRecipient(row.相手機関);
        } catch (err) {
          results.push({
            request_id: "",
            msg_type: "inquiry_request",
            ok: false,
            error: `学生ID=${row.学生ID}: ${(err as Error).message}`,
          });
          continue;
        }
        // Multi-host: dedup must be scoped to (学生ID, コース, 年度, recipient).
        // The same (学生ID, コース, 年度) at a DIFFERENT host is a different
        // workflow and should be allowed.
        const existing = findPriorOutgoingInquiry(
          auditEntries,
          row.学生ID,
          row.コースID,
          row.年度,
          recipientIss,
        );
        if (existing) {
          results.push({
            request_id: existing.request_id,
            msg_type: "inquiry_request",
            ok: false,
            error: `学生ID=${row.学生ID} → ${recipientIss} (コースID=${row.コースID}, 年度=${row.年度}): 既に送信済 (request_id=${existing.request_id})。重複送信は防止されました。`,
          });
          continue;
        }
        const ctx: InquiryRequestImportContext = { iss: deps.iss, aud: recipientIss, iat };
        const built = rowToInquiryRequest(row, ctx);
        await sendOne(built.message, built.local_context, recipientIss);
      }
      break;
    }
    case "inquiry-response": {
      const rows = parseInquiryResponseCsv(args.csvText);
      const auditEntries = await deps.audit.readAll();
      for (const row of rows) {
        let recipientIss: string;
        try {
          recipientIss = resolveRecipient(row.相手機関);
        } catch (err) {
          results.push({
            request_id: "",
            msg_type: "inquiry_response",
            ok: false,
            error: `学生ID=${row.学生ID}: ${(err as Error).message}`,
          });
          continue;
        }
        // 学生ID is host-local (e.g., T-001) and only unique per sender.
        // Scope the lookup to (sender = recipientIss, 学生ID) so the same
        // T-NNN at different home schools doesn't collide.
        const matching = auditEntries.find(
          (e) =>
            e.direction === "incoming" &&
            e.msg_type === "inquiry_request" &&
            e.iss === recipientIss &&
            e.local_context?.学生ID === row.学生ID,
        );
        if (!matching) {
          results.push({
            request_id: "",
            msg_type: "inquiry_response",
            ok: false,
            error: `inquiry-response 学生ID=${row.学生ID}: 対応する受信済み inquiry_request が audit にありません`,
          });
          continue;
        }
        if (hasPriorOutgoing(auditEntries, "inquiry_response", matching.request_id)) {
          results.push({
            request_id: matching.request_id,
            msg_type: "inquiry_response",
            ok: false,
            error: `学生ID=${row.学生ID}: 既に送信済 (request_id=${matching.request_id})。重複送信は防止されました。`,
          });
          continue;
        }
        const ctx: InquiryResponseImportContext = {
          iss: deps.iss,
          aud: recipientIss,
          iat,
          request_id: matching.request_id,
        };
        const built = rowToInquiryResponse(row, ctx);
        await sendOne(built.message, {}, recipientIss);
      }
      break;
    }
    case "enrollment": {
      const rows = parseEnrollmentCsv(args.csvText);
      const auditEntries = await deps.audit.readAll();
      for (const row of rows) {
        let recipientIss: string;
        try {
          recipientIss = resolveRecipient(row.相手機関);
        } catch (err) {
          results.push({
            request_id: "",
            msg_type: "enrollment_confirmation",
            ok: false,
            error: `学生ID=${row.学生ID}: ${(err as Error).message}`,
          });
          continue;
        }
        const prior = findPriorInquiry(
          auditEntries,
          row.学生ID,
          row.コースID,
          row.年度,
          recipientIss,
        );
        let requestId: string | undefined;
        if (prior.kind === "found") {
          if (prior.inquiry_status === "not_acceptable") {
            results.push({
              request_id: prior.request_id,
              msg_type: "enrollment_confirmation",
              ok: false,
              error: `学生ID=${row.学生ID} → ${recipientIss} (コースID=${row.コースID}, 年度=${row.年度}) は照会が拒否されています (理由: ${prior.reason ?? "(理由なし)"})。受講登録できません。`,
            });
            continue;
          }
          if (prior.inquiry_status === "no_response") {
            // See csv-import.ts comment: once inquiry has started, enrollment
            // must wait for the response. Sending early would lock the
            // receiver into ENROLLED and reject the later inquiry_response
            // as invalid_state_transition.
            results.push({
              request_id: prior.request_id,
              msg_type: "enrollment_confirmation",
              ok: false,
              error: `学生ID=${row.学生ID} → ${recipientIss} (コースID=${row.コースID}, 年度=${row.年度}): 照会応答 (request_id=${prior.request_id}) が未受信です。応答到着後に再送してください。`,
            });
            continue;
          }
          requestId = prior.request_id;
        }
        // prior.kind === "not_found" → requestId undefined → 直送 mode.
        if (requestId && hasPriorOutgoing(auditEntries, "enrollment_confirmation", requestId)) {
          results.push({
            request_id: requestId,
            msg_type: "enrollment_confirmation",
            ok: false,
            error: `学生ID=${row.学生ID} → ${recipientIss} (コースID=${row.コースID}, 年度=${row.年度}): 既に送信済 (request_id=${requestId})。重複送信は防止されました。`,
          });
          continue;
        }
        // 直送モードでも相関キー 3 つ組で送信済み(未取消)重複を防ぐ。
        if (!requestId) {
          const active = findActiveEnrollment(
            auditEntries,
            "outgoing",
            row.学認subjectId,
            row.コースID,
            row.年度,
            recipientIss,
          );
          if (active) {
            results.push({
              request_id: active.request_id,
              msg_type: "enrollment_confirmation",
              ok: false,
              error: `学生ID=${row.学生ID} → ${recipientIss} (コースID=${row.コースID}, 年度=${row.年度}): 既に送信済 (request_id=${active.request_id})。重複送信は防止されました。`,
            });
            continue;
          }
        }
        const ctx: EnrollmentImportContext = {
          iss: deps.iss,
          aud: recipientIss,
          iat,
          sendStudentName: deps.sendStudentName,
          ...(requestId ? { request_id: requestId } : {}),
        };
        const built = rowToEnrollmentConfirmation(row, ctx);
        await sendOne(built.message, built.local_context, recipientIss);
      }
      break;
    }
    case "enrollment-cancellation": {
      const rows = parseEnrollmentCancellationCsv(args.csvText);
      const auditEntries = await deps.audit.readAll();
      for (const row of rows) {
        let recipientIss: string;
        try {
          recipientIss = resolveRecipient(row.相手機関);
        } catch (err) {
          results.push({
            request_id: "",
            msg_type: "enrollment_cancellation",
            ok: false,
            error: `学生ID=${row.学生ID}: ${(err as Error).message}`,
          });
          continue;
        }
        const prior = findPriorEnrollment(
          auditEntries,
          row.学生ID,
          row.コースID,
          row.年度,
          recipientIss,
        );
        if (prior.kind !== "found") {
          results.push({
            request_id: "",
            msg_type: "enrollment_cancellation",
            ok: false,
            error: `学生ID=${row.学生ID} → ${recipientIss} (コースID=${row.コースID}, 年度=${row.年度}): 対応する受講登録が audit に見つかりません`,
          });
          continue;
        }
        if (prior.cancelled) {
          results.push({
            request_id: prior.request_id,
            msg_type: "enrollment_cancellation",
            ok: false,
            error: `学生ID=${row.学生ID} / コースID=${row.コースID} / 年度=${row.年度} は既に取消済 (request_id=${prior.request_id})`,
          });
          continue;
        }
        const ctx: EnrollmentCancellationImportContext = {
          iss: deps.iss,
          aud: recipientIss,
          iat,
          request_id: prior.request_id,
        };
        const built = rowToEnrollmentCancellation(row, ctx);
        await sendOne(built.message, {}, recipientIss);
      }
      break;
    }
    case "grade": {
      const rows = parseGradeCsv(args.csvText);
      const auditEntries = await deps.audit.readAll();
      const evalDate = new Date().toISOString().slice(0, 10);
      for (const row of rows) {
        let recipientIss: string;
        try {
          recipientIss = resolveRecipient(row.相手機関);
        } catch (err) {
          results.push({
            request_id: "",
            msg_type: "grade_report",
            ok: false,
            error: `学生ID=${row.学生ID}: ${(err as Error).message}`,
          });
          continue;
        }
        // Host-side grade: the enrollment was an INCOMING entry from
        // the recipient (home). Scope the lookup by peerIss=recipient.
        const prior = findPriorEnrollment(
          auditEntries,
          row.学生ID,
          row.コースID,
          row.年度,
          recipientIss,
        );
        let requestId: string;
        if (prior.kind === "found") {
          if (prior.cancelled) {
            results.push({
              request_id: prior.request_id,
              msg_type: "grade_report",
              ok: false,
              error: `学生ID=${row.学生ID} → ${recipientIss} (コースID=${row.コースID}, 年度=${row.年度}) は取消済 (request_id=${prior.request_id})。成績通知できません。`,
            });
            continue;
          }
          if (hasPriorOutgoing(auditEntries, "grade_report", prior.request_id)) {
            results.push({
              request_id: prior.request_id,
              msg_type: "grade_report",
              ok: false,
              error: `学生ID=${row.学生ID} → ${recipientIss} (コースID=${row.コースID}, 年度=${row.年度}): 既に送信済 (request_id=${prior.request_id})。重複送信は防止されました。`,
            });
            continue;
          }
          requestId = prior.request_id;
        } else {
          results.push({
            request_id: "(no match)",
            msg_type: "grade_report",
            ok: false,
            error: `学生ID=${row.学生ID} → ${recipientIss} (コースID=${row.コースID}, 年度=${row.年度}): 対応する受講登録が audit に見つかりません`,
          });
          continue;
        }
        const ctx: GradeImportContext = {
          iss: deps.iss,
          aud: recipientIss,
          request_id: requestId,
          iat,
        };
        const built = rowToGradeReport(row, ctx);
        await sendOne(built.message, built.local_context, recipientIss);
      }
      break;
    }
  }

  return { kind: args.kind, rows: results };
}

export function renderImportResult(deps: CsvPageDeps, result: ImportResult): string {
  const ok = result.rows.filter((r) => r.ok).length;
  const failed = result.rows.length - ok;

  const rows = result.rows
    .map((r, idx) => {
      const displayTx = r.request_id
        ? r.recipient_iss
          ? displayIdForOutgoing(
              r.request_id,
              deps.iss,
              r.recipient_iss,
              deps.role,
              deps.institutionCodes,
            )
          : r.request_id.replace(/-/g, "").slice(0, 8)
        : "—";
      return `<tr>
      <td>${e(idx + 1)}</td>
      <td><span class="badge badge-${r.ok ? "success" : "error"}">${
        r.ok ? "ok" : `${e(r.status ?? "fail")}`
      }</span></td>
      <td><code>${e(r.msg_type)}</code></td>
      <td>
        <div class="mono" title="${e(r.request_id)}"><strong>${e(displayTx)}</strong></div>
        <div class="muted" style="font-size:0.75rem;font-family:var(--mono,monospace)" title="${e(r.request_id)}">${e(r.request_id || "—")}</div>
      </td>
      <td class="mono">${e(r.error ?? "")}</td>
    </tr>`;
    })
    .join("");

  const content = `
    <h1>送信結果</h1>
    <p>
      <code>${e(result.kind)}</code><br>
      <span class="success">成功 ${e(ok)} 件</span> ／
      <span class="${failed > 0 ? "error" : "muted"}">失敗 ${e(failed)} 件</span>
    </p>
    <p class="muted" style="font-size:0.8125rem">
      送信先は CSV の <code>相手機関</code> 列で行ごとに決定されました。
      相手機関別の集計は <a href="/ui/workflows">ワークフロー一覧</a> でご確認ください。
    </p>
    <p class="muted" style="font-size:0.8125rem">
      <strong>トランザクション番号</strong> は <code>UNA-UNB-12345678</code> 形式で、
      <code>HOME-HOST-</code> プレフィックス付きの先頭 8 桁。相手機関と電話などで照会する際に使えます。
      下の薄い文字列がフル <code>request_id</code> (UUID、システム内部の正本)。
    </p>
    <table>
      <thead>
        <tr><th>#</th><th>結果</th><th>msg_type</th><th>トランザクション番号 / request_id</th><th>エラー</th></tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>
    <div class="actions">
      <a href="/ui/csv" class="button">続けて他の CSV を送信</a>
      <a href="/ui/audit" class="button button-secondary">監査ログを確認</a>
    </div>
  `;

  return layout(content, {
    title: "送信結果",
    iss: deps.iss,
    displayName: findInstitutionName(deps.iss, deps.agreementList),
    active: "csv",
  });
}

// ---------------- export selection ----------------

const KIND_FILENAME: Record<CsvKind, string> = {
  "inquiry-request": "inquiry-requests.csv",
  "inquiry-response": "inquiry-responses.csv",
  enrollment: "incoming-enrollments.csv",
  "enrollment-cancellation": "incoming-cancellations.csv",
  grade: "incoming-grades.csv",
};

interface SelectableEntry {
  entry: AuditEntry;
  /** Display label for the row — typically a recovered local id. */
  displayId: string;
  /** Other columns to preview, like course / term. */
  details: string;
  /** Most recent download timestamp (epoch s) if any. */
  lastDownloadedAt: number | null;
}

export async function gatherSelectableEntries(
  deps: CsvPageDeps,
  kind: CsvKind,
): Promise<SelectableEntry[]> {
  const audit = await deps.audit.readAll();
  const targetType = KIND_TO_MSG_TYPE[kind];
  const incoming = audit.filter((en) => en.direction === "incoming" && en.msg_type === targetType);

  const downloadRecords = await deps.downloadLog.readAll();
  const downloadedAt = new Map<string, number>();
  for (const r of downloadRecords) {
    const key = JsonlDownloadLog.keyOf(r.request_id, r.msg_type);
    const prev = downloadedAt.get(key);
    if (prev === undefined || r.ts > prev) downloadedAt.set(key, r.ts);
  }

  // Lookups for displayId recovery (mirrors the existing export logic):
  const outgoingInquiry = new Map<string, Record<string, string>>();
  const outgoingEnrollment = new Map<string, Record<string, string>>();
  for (const en of audit) {
    if (en.direction !== "outgoing" || !en.local_context) continue;
    if (en.msg_type === "inquiry_request") {
      outgoingInquiry.set(en.request_id, en.local_context);
    } else if (en.msg_type === "enrollment_confirmation") {
      outgoingEnrollment.set(en.request_id, en.local_context);
    }
  }

  return incoming.map((en) => {
    let displayId = en.request_id;
    let details = "";
    switch (en.message.msg_type) {
      case "inquiry_request":
        displayId = en.request_id;
        details = `${en.message.target_course_id} / ${en.message.target_term} / 修得済: ${
          en.message.prerequisites_completed.length > 0
            ? en.message.prerequisites_completed.join(", ")
            : "(なし)"
        }`;
        break;
      case "inquiry_response": {
        const homeCtx = outgoingInquiry.get(en.request_id);
        displayId = homeCtx?.学生ID ?? en.request_id;
        details = `ステータス: ${en.message.status}${
          en.message.reason ? ` (${en.message.reason})` : ""
        }`;
        break;
      }
      case "enrollment_confirmation":
        displayId = en.local_context?.学生ID ?? en.message.student_shared_id;
        details = `${en.message.student_shared_id} / ${en.message.target_course_id} / ${en.message.target_term}`;
        break;
      case "enrollment_cancellation": {
        displayId = en.local_context?.学生ID ?? en.request_id;
        details = `理由: ${en.message.reason}`;
        break;
      }
      case "grade_report": {
        const homeCtx = outgoingEnrollment.get(en.request_id);
        displayId = homeCtx?.学生ID ?? en.request_id;
        const name = homeCtx ? `${homeCtx.姓 ?? ""} ${homeCtx.名 ?? ""}`.trim() : "";
        details = `${name ? `${name} / ` : ""}${en.message.target_course_id} / 素点: ${en.message.score}`;
        break;
      }
      default:
        break;
    }
    return {
      entry: en,
      displayId,
      details,
      lastDownloadedAt:
        downloadedAt.get(JsonlDownloadLog.keyOf(en.request_id, en.msg_type)) ?? null,
    };
  });
}

/** Rows per page on the CSV download selection screen. */
export const CSV_SELECT_PAGE_SIZE = 50;

export interface SelectionFilters {
  course?: string;
  term?: string;
  /** 受信日の範囲 (JST, "YYYY-MM-DD")。 */
  from?: string;
  to?: string;
}

/** JST の日付文字列 → epoch 秒(その日の 00:00 / 24:00)。不正なら null。 */
function jstDayStart(day: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const t = Date.parse(`${day}T00:00:00+09:00`);
  return Number.isNaN(t) ? null : Math.floor(t / 1000);
}

/**
 * 選択画面の検索: コース・年度・受信期間で絞り込む。
 * (再ダウンロードは「全件」ではなく、ここで条件を絞って行う想定)
 */
export function filterSelectables(
  selectables: SelectableEntry[],
  f: SelectionFilters,
): SelectableEntry[] {
  const fromTs = f.from ? jstDayStart(f.from) : null;
  const toDayStart = f.to ? jstDayStart(f.to) : null;
  const toTs = toDayStart !== null ? toDayStart + 86400 : null;
  return selectables.filter((s) => {
    const m = s.entry.message as { target_course_id?: string; target_term?: string };
    if (f.course && m.target_course_id !== f.course) return false;
    if (f.term && m.target_term !== f.term) return false;
    if (fromTs !== null && s.entry.ts < fromTs) return false;
    if (toTs !== null && s.entry.ts >= toTs) return false;
    return true;
  });
}

export function renderCsvSelectionPage(
  deps: CsvPageDeps,
  kind: CsvKind,
  selectables: SelectableEntry[],
  page = 1,
  /** 適用済みフィルタ(フォーム初期値・ページャ URL・POST 引き継ぎ用)。 */
  filters: SelectionFilters = {},
  /** 全受信(フィルタ前)— フィルタの選択肢を出すため。 */
  unfiltered: SelectableEntry[] = selectables,
): string {
  // Newest first within each group; undownloaded (actionable) before
  // downloaded so page 1 is always "what needs doing".
  const byTsDesc = (a: SelectableEntry, b: SelectableEntry) => b.entry.ts - a.entry.ts;
  const undownloaded = selectables.filter((s) => s.lastDownloadedAt === null).sort(byTsDesc);
  const downloaded = selectables.filter((s) => s.lastDownloadedAt !== null).sort(byTsDesc);
  const ordered = [...undownloaded, ...downloaded];

  const totalPages = Math.max(1, Math.ceil(ordered.length / CSV_SELECT_PAGE_SIZE));
  const curPage = Math.min(Math.max(1, page), totalPages);
  const pageRows = ordered.slice(
    (curPage - 1) * CSV_SELECT_PAGE_SIZE,
    curPage * CSV_SELECT_PAGE_SIZE,
  );

  const renderRow = (s: SelectableEntry) => `<tr>
    <td><input type="checkbox" name="request_ids" value="${e(s.entry.request_id)}"${
      s.lastDownloadedAt === null ? " checked" : ""
    }></td>
    <td class="mono">${e(s.displayId)}</td>
    <td class="muted" style="font-size:0.8125rem">${e(s.details)}</td>
    <td class="mono">${e(formatJst(s.entry.ts))}</td>
    <td>${
      s.lastDownloadedAt
        ? `<span class="badge" style="background:var(--gray-100);color:var(--gray-500)">${e(formatJst(s.lastDownloadedAt))}</span>`
        : `<span class="badge badge-error">未ダウンロード</span>`
    }</td>
  </tr>`;

  const tableBody =
    ordered.length === 0
      ? `<tr><td colspan="5" class="muted">受信メッセージがまだありません</td></tr>`
      : pageRows.map(renderRow).join("");

  const filterQs = [
    filters.course ? `course=${encodeURIComponent(filters.course)}` : "",
    filters.term ? `term=${encodeURIComponent(filters.term)}` : "",
    filters.from ? `from=${encodeURIComponent(filters.from)}` : "",
    filters.to ? `to=${encodeURIComponent(filters.to)}` : "",
  ]
    .filter(Boolean)
    .join("&");
  const pageHref = (p: number) =>
    `/ui/csv/select?kind=${e(kind)}&page=${e(p)}${filterQs ? `&${e(filterQs)}` : ""}`;

  const distinct = (pick: (m: Record<string, unknown>) => unknown): string[] =>
    [
      ...new Set(
        unfiltered
          .map((s) => pick(s.entry.message as Record<string, unknown>))
          .filter((v): v is string => typeof v === "string" && v !== ""),
      ),
    ].sort((a, b) => b.localeCompare(a, "ja"));
  const courseOptions = distinct((m) => m.target_course_id);
  const termOptions = distinct((m) => m.target_term);
  const filterActive = Boolean(filters.course || filters.term || filters.from || filters.to);
  const filterForm = `
    <form method="GET" action="/ui/csv/select" class="card" style="margin-bottom:0.75rem;display:flex;gap:0.75rem;align-items:flex-end;flex-wrap:wrap">
      <input type="hidden" name="kind" value="${e(kind)}">
      ${
        courseOptions.length > 0
          ? `<label style="font-size:0.8125rem">コース<br><select name="course"><option value="">(すべて)</option>${courseOptions
              .map(
                (c) =>
                  `<option value="${e(c)}"${filters.course === c ? " selected" : ""}>${e(c)}</option>`,
              )
              .join("")}</select></label>`
          : ""
      }
      ${
        termOptions.length > 0
          ? `<label style="font-size:0.8125rem">年度<br><select name="term"><option value="">(すべて)</option>${termOptions
              .map(
                (t) =>
                  `<option value="${e(t)}"${filters.term === t ? " selected" : ""}>${e(t)}</option>`,
              )
              .join("")}</select></label>`
          : ""
      }
      <label style="font-size:0.8125rem">受信日(から)<br><input type="date" name="from" value="${e(filters.from ?? "")}"></label>
      <label style="font-size:0.8125rem">受信日(まで)<br><input type="date" name="to" value="${e(filters.to ?? "")}"></label>
      <button type="submit" class="button-secondary">絞り込む</button>
      ${filterActive ? `<a href="/ui/csv/select?kind=${e(kind)}" class="muted" style="font-size:0.8125rem">解除</a>` : ""}
    </form>`;

  // 大学様式でのダウンロード(pilot 構成で該当 kind のみ)。
  const uniExport = (deps.pilotExports ?? []).find((p) => p.kind === kind);
  const uniLabel = uniExport ? uniExport.label.replace(/でダウンロード$/, "") : "";
  const pager =
    totalPages > 1
      ? `<div class="pager">
        ${curPage > 1 ? `<a class="button button-secondary" href="${pageHref(curPage - 1)}">← 前へ</a>` : ""}
        <span class="muted">ページ ${e(curPage)} / ${e(totalPages)}（全 ${e(ordered.length)} 件、${e(CSV_SELECT_PAGE_SIZE)} 件/ページ）</span>
        ${curPage < totalPages ? `<a class="button button-secondary" href="${pageHref(curPage + 1)}">次へ →</a>` : ""}
      </div>`
      : "";

  const content = `
    <h1>CSV ダウンロード選択</h1>
    <p class="muted">
      <code>${e(kind)}</code> ／ ${filterActive ? `絞り込み ${e(ordered.length)} 件(受信合計 ${e(unfiltered.length)} 件)` : `受信合計 ${e(selectables.length)} 件`}
      （未ダウンロード ${e(undownloaded.length)} 件 ／ ダウンロード済 ${e(downloaded.length)} 件）
    </p>
    ${filterForm}

    <form method="POST" action="${uniExport ? "/ui/csv/download?format=university" : "/ui/csv/download"}" id="download-form">
      <input type="hidden" name="kind" value="${e(kind)}">
      <input type="hidden" name="course" value="${e(filters.course ?? "")}">
      <input type="hidden" name="term" value="${e(filters.term ?? "")}">
      <input type="hidden" name="from" value="${e(filters.from ?? "")}">
      <input type="hidden" name="to" value="${e(filters.to ?? "")}">
      <div style="position:sticky;top:0;z-index:10;background:var(--gray-50);padding:0.75rem 0;border-bottom:1px solid var(--gray-200);display:flex;gap:0.5rem;align-items:center;flex-wrap:wrap">
        <button type="submit" name="select_mode" value="unexported" id="download-all-btn"${
          undownloaded.length === 0 ? " disabled" : ""
        }>未DL分${filterActive ? "(絞り込み内)" : ""}を${uniExport ? e(uniLabel) : "CSV"}でダウンロード (${e(undownloaded.length)} 件) ↓</button>
        <button type="submit" class="button-secondary" id="download-btn"${ordered.length === 0 ? " disabled" : ""}>チェックした行を${uniExport ? e(uniLabel) : "CSV"}でダウンロード ↓</button>
        <a href="/ui/csv" class="button button-secondary">← CSV ハブに戻る</a>
      </div>
      <p class="muted" style="margin-top:0.75rem">
        「すべてダウンロード」は<strong>全ページの未ダウンロード分</strong>を対象にします（チェック不要）。
        個別にやり直したい場合は、行をチェックして「チェックした行をダウンロード」を使ってください（このページ内のみ）。
      </p>
      ${pager}
      <table>
        <thead>
          <tr>
            <th style="width:2.5rem"><input type="checkbox" id="select-all"></th>
            <th>表示 ID</th>
            <th>内容</th>
            <th>受信時刻 (JST)</th>
            <th>ダウンロード状況</th>
          </tr>
        </thead>
        <tbody>${tableBody}</tbody>
      </table>
      ${pager}
    </form>
    <script>
      // Select-all checkbox
      document.getElementById("select-all")?.addEventListener("change", (e) => {
        const checked = e.target.checked;
        document.querySelectorAll('input[name="request_ids"]').forEach((c) => {
          c.checked = checked;
        });
      });

      // Intercept the download form so we can trigger the file save via
      // fetch + blob, then refresh the page so "ダウンロード状況" updates
      // without the user having to reload manually. The form has TWO
      // submit buttons: the bulk one carries name=select_mode
      // value=unexported (server-side selection, no checkboxes needed);
      // the other downloads the explicitly checked rows on this page.
      (function () {
        const form = document.getElementById("download-form");
        if (!form) return;
        form.addEventListener("submit", async (ev) => {
          ev.preventDefault();
          const submitter = ev.submitter;
          const btn = submitter || document.getElementById("download-btn");
          const bulk = !!(submitter && submitter.name === "select_mode");
          const originalLabel = btn.textContent;
          const params = new URLSearchParams();
          new FormData(form).forEach((v, k) => {
            params.append(k, typeof v === "string" ? v : "");
          });
          if (bulk) {
            params.set("select_mode", submitter.value);
          } else if (!params.getAll("request_ids").length) {
            alert("1 行以上選択してください。");
            return;
          }
          btn.disabled = true;
          btn.textContent = "ダウンロード中…";
          try {
            const resp = await fetch(form.action, {
              method: "POST",
              headers: {
                "content-type": "application/x-www-form-urlencoded",
                accept: "text/csv",
              },
              body: params.toString(),
            });
            if (!resp.ok) {
              const t = await resp.text();
              alert("ダウンロードに失敗しました (HTTP " + resp.status + ")\\n" + t.slice(0, 200));
              btn.disabled = false;
              btn.textContent = originalLabel;
              return;
            }
            const cd = resp.headers.get("content-disposition") || "";
            const m = cd.match(/filename\\s*=\\s*"?([^";]+)"?/i);
            const filename = m ? m[1] : "download.csv";
            const blob = await resp.blob();
            const url = URL.createObjectURL(blob);
            const a = document.createElement("a");
            a.href = url;
            a.download = filename;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            // Revoke URL after a short delay so Safari finishes the save
            setTimeout(() => URL.revokeObjectURL(url), 1000);
            // Reload to refresh the "ダウンロード状況" column
            window.location.reload();
          } catch (err) {
            alert("ダウンロード中にエラー: " + (err && err.message ? err.message : err));
            btn.disabled = false;
            btn.textContent = originalLabel;
          }
        });
      })();
    </script>
  `;

  return layout(content, {
    title: "CSV ダウンロード選択",
    iss: deps.iss,
    displayName: findInstitutionName(deps.iss, deps.agreementList),
    active: "csv",
  });
}

export interface BuildExportArgs {
  kind: CsvKind;
  /** Subset of incoming-message request_ids to include. */
  selectedRequestIds: ReadonlySet<string>;
}

export async function buildSelectedExportCsv(
  deps: CsvPageDeps,
  args: BuildExportArgs,
): Promise<{ filename: string; body: string; rowCount: number }> {
  const audit = await deps.audit.readAll();
  const targetType = KIND_TO_MSG_TYPE[args.kind];
  const incoming = audit.filter(
    (en) =>
      en.direction === "incoming" &&
      en.msg_type === targetType &&
      args.selectedRequestIds.has(en.request_id),
  );

  switch (args.kind) {
    case "inquiry-request": {
      const rows = incoming
        .filter((en) => en.message.msg_type === "inquiry_request")
        .map((en) => {
          if (en.message.msg_type !== "inquiry_request") throw new Error("narrow failed");
          return inquiryRequestToRow(en.message, {
            学生ID: en.local_context?.学生ID ?? "",
            相手機関: en.iss,
          });
        });
      return {
        filename: KIND_FILENAME[args.kind],
        body: rows.length === 0 ? "" : serializeInquiryRequestCsv(rows),
        rowCount: rows.length,
      };
    }
    case "inquiry-response": {
      const rows = incoming
        .filter((en) => en.message.msg_type === "inquiry_response")
        .map((en) => {
          if (en.message.msg_type !== "inquiry_response") throw new Error("narrow failed");
          return inquiryResponseToRow(en.message, {
            学生ID: en.local_context?.学生ID ?? "",
            相手機関: en.iss,
          });
        });
      return {
        filename: KIND_FILENAME[args.kind],
        body: rows.length === 0 ? "" : serializeInquiryResponseCsv(rows),
        rowCount: rows.length,
      };
    }
    case "enrollment": {
      const rows = incoming
        .filter((en) => en.message.msg_type === "enrollment_confirmation")
        .map((en) => {
          if (en.message.msg_type !== "enrollment_confirmation") throw new Error("narrow failed");
          return enrollmentConfirmationToRow(en.message, {
            学生ID: en.local_context?.学生ID ?? "",
            相手機関: en.iss,
          });
        });
      return {
        filename: KIND_FILENAME[args.kind],
        body: rows.length === 0 ? "" : serializeEnrollmentCsv(rows),
        rowCount: rows.length,
      };
    }
    case "enrollment-cancellation": {
      // The cancellation wire payload only carries reason, so course/term
      // are recovered from the matching enrollment_confirmation in audit
      // (sent or received). 学生ID comes from the cancellation entry's
      // own local_context (which the resolver populated on receive).
      const rows = incoming
        .filter((en) => en.message.msg_type === "enrollment_cancellation")
        .map((en) => {
          if (en.message.msg_type !== "enrollment_cancellation") throw new Error("narrow failed");
          // Find the matching enrollment_confirmation entry for course/term
          const enrollEntry = audit.find(
            (x) =>
              x.msg_type === "enrollment_confirmation" &&
              x.request_id === en.request_id &&
              x.message.msg_type === "enrollment_confirmation",
          );
          const course =
            enrollEntry && enrollEntry.message.msg_type === "enrollment_confirmation"
              ? enrollEntry.message.target_course_id
              : "";
          const term =
            enrollEntry && enrollEntry.message.msg_type === "enrollment_confirmation"
              ? enrollEntry.message.target_term
              : "";
          return enrollmentCancellationToRow(en.message, {
            学生ID: en.local_context?.学生ID ?? "",
            コースID: course,
            年度: term,
            相手機関: en.iss,
          });
        });
      return {
        filename: KIND_FILENAME[args.kind],
        body: rows.length === 0 ? "" : serializeEnrollmentCancellationCsv(rows),
        rowCount: rows.length,
      };
    }
    case "grade": {
      const rows = incoming
        .filter((en) => en.message.msg_type === "grade_report")
        .map((en) => {
          if (en.message.msg_type !== "grade_report") throw new Error("narrow failed");
          return gradeReportToRow(en.message, {
            学生ID: en.local_context?.学生ID,
            姓: en.local_context?.姓,
            名: en.local_context?.名,
            相手機関: en.iss,
          });
        });
      return {
        filename: KIND_FILENAME[args.kind],
        body: rows.length === 0 ? "" : serializeGradeCsv(rows),
        rowCount: rows.length,
      };
    }
  }
}

export async function recordDownloads(
  deps: CsvPageDeps,
  kind: CsvKind,
  request_ids: readonly string[],
): Promise<void> {
  const ts = Math.floor(Date.now() / 1000);
  const msg_type = KIND_TO_MSG_TYPE[kind];
  for (const rid of request_ids) {
    await deps.downloadLog.append({
      ts,
      request_id: rid,
      msg_type,
      kind,
    });
  }
}
