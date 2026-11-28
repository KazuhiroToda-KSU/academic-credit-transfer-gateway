import { calculateJwkThumbprint } from "jose";
import { JsonlDownloadLog } from "../audit/downloads.js";
import type { JsonlAuditTrail } from "../audit/jsonl.js";
import type { JsonlOperationsLog, OperationRecord } from "../audit/operations.js";
import type { AgreementList, Jwk } from "../keys/agreement-list.js";
import type { MessageType } from "../messages/index.js";
import {
  STAGE_LABEL,
  type WorkflowDetail,
  type WorkflowStage,
  buildAllWorkflowDetails,
  buildMessageStats,
  buildStageBreakdown,
} from "../workflow/category.js";
import { e } from "./escape.js";
import { formatJst } from "./format.js";
import { findInstitutionName, layout } from "./layout.js";
import { displayIdForWorkflow } from "./transaction-id.js";
import { isFullyDone, needsGradeUpload } from "./workflow-page.js";

const TYPE_LABEL: Record<MessageType, string> = {
  inquiry_request: "履修照会 (inquiry_request)",
  inquiry_response: "照会応答 (inquiry_response)",
  enrollment_confirmation: "受講登録 (enrollment_confirmation)",
  grade_report: "成績通知 (grade_report)",
  enrollment_cancellation: "受講取消 (enrollment_cancellation)",
  protocol_error: "プロトコルエラー (protocol_error)",
};

/**
 * Inverse of `KIND_TO_MSG_TYPE` in csv-page.ts. Maps a wire-format
 * `msg_type` to the CSV kind slug used by `/ui/csv/select?kind=...`.
 * `protocol_error` has no CSV form (operator never downloads errors as
 * CSV) so it's intentionally absent — caller falls back to workflow view.
 */
const TYPE_TO_CSV_KIND: Partial<Record<MessageType, string>> = {
  inquiry_request: "inquiry-request",
  inquiry_response: "inquiry-response",
  enrollment_confirmation: "enrollment",
  grade_report: "grade",
  enrollment_cancellation: "enrollment-cancellation",
};

export interface DashboardDeps {
  iss: string;
  privateJwk: Jwk;
  agreementList: AgreementList;
  audit: JsonlAuditTrail;
  downloadLog: JsonlDownloadLog;
  operationsLog?: JsonlOperationsLog;
  /**
   * Mirrors `GatewayConfig.enabled_msg_types`. When set, the message
   * stats cards on the dashboard show only types in this list — e.g.
   * a pilot deployment hides `inquiry_request` / `inquiry_response`
   * which the deployment doesn't use.
   */
  enabledMsgTypes?: ReadonlyArray<MessageType>;
  /**
   * Deployment-specific iss → short-code map. See
   * `GatewayConfig.institution_codes`.
   */
  institutionCodes?: Readonly<Record<string, string>>;
  /**
   * Operational role of this Gateway. See `GatewayConfig.role`. Used to
   * resolve which stage the 受講中 drill-down points at (a home Gateway
   * has `grade_pending` workflows, a host has `grade_to_send`).
   */
  role?: "home" | "host";
}

export interface DashboardOptions {
  alert?: { kind: "info" | "success" | "error"; text: string };
}

function shortRid(rid: string): string {
  return `${rid.slice(0, 8)}…`;
}

/**
 * Build a small "operation timing log (PoC instrumentation)" block for the
 * dashboard. Reads `operations.jsonl` and aggregates per-event statistics.
 * Returns an empty string when no operations log is configured (so this
 * is safely opt-in).
 */
async function buildOperationsBlock(log: JsonlOperationsLog | undefined): Promise<string> {
  if (!log) return "";
  let recs: OperationRecord[];
  try {
    recs = await log.readAll();
  } catch {
    return "";
  }
  if (recs.length === 0) {
    return `
    <h2 style="margin-top:2rem">操作ログ <span class="muted" style="font-size:0.875rem;font-weight:normal">(PoC instrumentation)</span></h2>
    <p class="muted" style="font-size:0.8125rem">操作記録はまだありません。CSV のプレビュー・送信・エクスポート等を行うと、ここに集計が表示されます。</p>`;
  }
  type EventKind = OperationRecord["event"];
  const eventLabel: Record<EventKind, string> = {
    csv_preview: "CSV プレビュー",
    csv_send_completed: "CSV 送信",
    csv_export: "CSV エクスポート",
    audit_view: "監査ログ閲覧",
    workflow_view: "ワークフロー閲覧",
    reset: "リセット",
  };
  const buckets = new Map<EventKind, OperationRecord[]>();
  for (const r of recs) {
    const arr = buckets.get(r.event) ?? [];
    arr.push(r);
    buckets.set(r.event, arr);
  }
  const order: EventKind[] = [
    "csv_preview",
    "csv_send_completed",
    "csv_export",
    "audit_view",
    "workflow_view",
    "reset",
  ];
  const cells = order
    .map((ev) => {
      const arr = buckets.get(ev) ?? [];
      if (arr.length === 0) {
        return `<div class="card" style="padding:0.75rem 1rem;background:var(--gray-50)">
          <div class="muted" style="font-size:0.75rem">${e(eventLabel[ev])}</div>
          <div style="font-size:1.5rem;font-weight:600;color:var(--gray-400)">0</div>
        </div>`;
      }
      const durations = arr
        .map((r) => r.duration_ms)
        .filter((d): d is number => typeof d === "number");
      const avg =
        durations.length > 0
          ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length)
          : null;
      const totalRows = arr.map((r) => r.rows ?? 0).reduce((a, b) => a + b, 0);
      return `<div class="card" style="padding:0.75rem 1rem">
        <div class="muted" style="font-size:0.75rem">${e(eventLabel[ev])}</div>
        <div style="font-size:1.5rem;font-weight:600">${e(arr.length)}</div>
        <div class="muted" style="font-size:0.75rem;margin-top:0.25rem">
          ${avg !== null ? `平均 ${e(avg)} ms` : ""}
          ${totalRows > 0 ? `／ 累計 ${e(totalRows)} 行` : ""}
        </div>
      </div>`;
    })
    .join("");
  return `
    <h2 style="margin-top:2rem">操作ログ <span class="muted" style="font-size:0.875rem;font-weight:normal">(PoC instrumentation)</span></h2>
    <p class="muted" style="font-size:0.8125rem">
      <code>operations.jsonl</code> 集計（${e(recs.length)} 件）。研究設計
      H1（プロセス変化と合理化貢献）の指標として、UI 操作の頻度・所要時間を
      自動記録しています。
    </p>
    <div class="card-grid" style="grid-template-columns:repeat(auto-fit,minmax(180px,1fr))">
      ${cells}
    </div>`;
}

/**
 * Resolve which workflow stage the dashboard "受講中" tile should drill
 * into. 受講中 aggregates two stages that are mutually exclusive per
 * role:
 *   - home Gateway: `grade_pending` (waiting to receive a grade_report)
 *   - host Gateway: `grade_to_send`  (needs to send a grade_report)
 *
 * A fixed-role pilot Gateway has only one of these populated, so we point
 * the link there. For a generic (role-unset) Gateway we fall back to
 * whichever side actually has workflows; when BOTH sides are non-empty
 * (a genuinely bidirectional deployment) there is no single correct
 * destination, so we return null and the caller renders the number
 * without a link rather than sending the operator to the wrong list.
 */
export function gradeShortcutStage(
  role: "home" | "host" | undefined,
  byStage: Pick<Record<WorkflowStage, number>, "grade_pending" | "grade_to_send">,
): WorkflowStage | null {
  const pending = byStage.grade_pending ?? 0;
  const toSend = byStage.grade_to_send ?? 0;
  if (role === "home") return pending > 0 ? "grade_pending" : null;
  if (role === "host") return toSend > 0 ? "grade_to_send" : null;
  if (pending > 0 && toSend === 0) return "grade_pending";
  if (toSend > 0 && pending === 0) return "grade_to_send";
  return null;
}

/**
 * Which direction column(s) of a message-stats card carry meaning for
 * this Gateway's role. The protocol fixes who sends what:
 *   home sends  inquiry_request, enrollment_confirmation
 *   host sends  inquiry_response, grade_report
 * so a role-fixed Gateway only ever participates in ONE direction per
 * type — the other column is permanently 0 and just adds noise. A
 * role-unset (相互) Gateway plays both sides, so it shows both columns.
 *
 * Only ever called with the four ALL_MAIN_TYPES that have stats cards;
 * those partition cleanly into home-sends / host-sends.
 */
export function cardDirections(
  role: "home" | "host" | undefined,
  type: MessageType,
): { received: boolean; sent: boolean } {
  if (!role) return { received: true, sent: true };
  const HOME_SENDS: MessageType[] = ["inquiry_request", "enrollment_confirmation"];
  const sendsThis = role === "home" ? HOME_SENDS.includes(type) : !HOME_SENDS.includes(type);
  return { received: !sendsThis, sent: sendsThis };
}

function pillCount(count: number, color: "neutral" | "warn" | "ok" = "neutral"): string {
  if (count === 0) {
    return `<span class="badge" style="background:var(--gray-100);color:var(--gray-500)">0</span>`;
  }
  if (color === "warn") {
    return `<span class="badge badge-error">${e(count)}</span>`;
  }
  if (color === "ok") {
    return `<span class="badge badge-success">${e(count)}</span>`;
  }
  return `<span class="badge" style="background:var(--gray-100);color:var(--gray-700)">${e(count)}</span>`;
}

/**
 * Derive the peer iss for a workflow detail. Mirrors `partnerIssOf` in
 * workflow-page.ts: incoming sender first, outgoing recipient second,
 * lone-peer fallback last.
 */
function dashboardPeerIss(
  detail: WorkflowDetail,
  iss: string,
  agreementList: AgreementList,
): string | null {
  const fromIncoming = detail.entries.find((en) => en.direction === "incoming" && en.iss !== iss);
  if (fromIncoming) return fromIncoming.iss;
  const fromOutgoing = detail.entries.find((en) => en.direction === "outgoing" && en.recipient_iss);
  if (fromOutgoing?.recipient_iss) return fromOutgoing.recipient_iss;
  const others = agreementList.members.filter((m) => m.iss !== iss);
  if (others.length === 1 && others[0]) return others[0].iss;
  return null;
}

export async function renderDashboard(
  deps: DashboardDeps,
  options: DashboardOptions = {},
): Promise<string> {
  const entries = await deps.audit.readAll();
  const recent = entries.slice(-10).reverse();

  const downloadedKeys = await JsonlDownloadLog.downloadedKeys(deps.downloadLog);
  const stats = buildMessageStats(entries, downloadedKeys);
  // downloadedKeys feeds the download-aware stuck flag (terminal-but-
  // undownloaded counts as unfinished) — keeps the 停滞 count consistent
  // with the workflow list.
  const stageBreak = buildStageBreakdown(
    entries,
    deps.iss,
    Math.floor(Date.now() / 1000),
    downloadedKeys,
  );

  // Per-peer workflow counts for the multi-host overview. Mirrors the
  // top-level "ワークフロー全体" breakdown but keyed by counter-party.
  const now = Math.floor(Date.now() / 1000);
  const allDetails = buildAllWorkflowDetails(entries, deps.iss, now, downloadedKeys);
  const emptyStageMap = (): Record<WorkflowStage, number> => ({
    inquiry_pending: 0,
    inquiry_to_reply: 0,
    enroll_to_send: 0,
    enroll_to_receive: 0,
    grade_pending: 0,
    grade_to_send: 0,
    completed: 0,
    cancelled: 0,
    rejected: 0,
  });
  const perPeer = new Map<
    string,
    { total: number; stuck: number; by_stage: Record<WorkflowStage, number> }
  >();
  for (const d of allDetails) {
    const p = dashboardPeerIss(d, deps.iss, deps.agreementList);
    if (!p) continue;
    const cur = perPeer.get(p) ?? { total: 0, stuck: 0, by_stage: emptyStageMap() };
    cur.total += 1;
    if (d.stuck) cur.stuck += 1;
    cur.by_stage[d.stage] += 1;
    perPeer.set(p, cur);
  }

  const selfMember = deps.agreementList.members.find((m) => m.iss === deps.iss);
  const selfKid = deps.privateJwk.kid ?? "(no kid)";
  const selfThumbprint = await calculateJwkThumbprint(deps.privateJwk, "sha256").catch(
    () => "(thumbprint failed)",
  );

  const peers = deps.agreementList.members.filter((m) => m.iss !== deps.iss);

  const operationsBlock = await buildOperationsBlock(deps.operationsLog);

  const visibleStats = deps.enabledMsgTypes
    ? stats.filter((s) => (deps.enabledMsgTypes as readonly string[]).includes(s.type))
    : stats;
  /**
   * Build the URL that the dashboard's message-stats badges link to.
   * Falls back gracefully when stage doesn't apply.
   */
  const wfHref = (
    type: MessageType,
    extra: { direction?: "incoming" | "outgoing"; stage?: WorkflowStage } = {},
  ): string => {
    const params: string[] = [`msg_type=${encodeURIComponent(type)}`];
    if (extra.direction) params.push(`direction=${extra.direction}`);
    if (extra.stage) params.push(`stage=${extra.stage}`);
    return `/ui/workflows?${params.join("&")}`;
  };
  // Stages used for 返事待ち / 完了 breakdown — depends on msg_type.
  const waitingStage = (type: MessageType): WorkflowStage | undefined => {
    switch (type) {
      case "inquiry_request":
        return "inquiry_pending";
      case "inquiry_response":
        return "enroll_to_receive";
      case "enrollment_confirmation":
        return "grade_pending";
      default:
        return undefined;
    }
  };
  /**
   * Shortcut for the most common operator intent: from the dashboard
   * "受信 未処理" badge, drop straight into the CSV download selection
   * page so the registrar can grab the new arrivals without a second
   * hop through the workflow list. Returns null for msg_types with no
   * CSV form (e.g. `protocol_error`) — caller falls back to the
   * workflow filter href.
   */
  const csvSelectHref = (type: MessageType): string | null => {
    const kind = TYPE_TO_CSV_KIND[type];
    return kind ? `/ui/csv/select?kind=${encodeURIComponent(kind)}` : null;
  };
  const linkedValue = (value: number, href: string, color?: string): string => {
    if (value === 0) {
      return `<span class="stat-value" style="color:var(--gray-400)${color ? `;${color}` : ""}">${e(value)}</span>`;
    }
    return `<a class="stat-value" href="${e(href)}" style="display:inline-block;text-decoration:none;color:inherit${color ? `;${color}` : ""}">${e(value)}</a>`;
  };
  const subLink = (label: string, value: number, href: string): string => {
    const styled =
      value > 0
        ? `<a href="${e(href)}" style="color:var(--primary);text-decoration:none;font-weight:600">${e(value)}</a>`
        : `<span style="color:var(--gray-400)">${e(value)}</span>`;
    return `<span class="muted" style="font-size:0.75rem;margin-right:0.25rem">${e(label)}</span>${styled}`;
  };
  // Action-required headline (要CSVダウンロード / 要CSVアップロード): when the
  // count is non-zero the registrar has something to do, so tint the label
  // amber to draw the eye. Amber (not red) — red is reserved for 停滞/エラー
  // (a problem); this is a normal pending task. Zero → default muted label.
  const attnLabel = (text: string, active: boolean): string =>
    `<div class="stat-label" style="margin-bottom:0.25rem${active ? ";color:var(--amber-700)" : ""}">${e(text)}</div>`;
  const attnColor = (active: boolean): string | undefined =>
    active ? "color:var(--amber-700)" : undefined;
  // "要CSVアップロード" for the grade_report send card: the number of
  // grade CSVs the host still owes. This is NOT every grade_to_send
  // workflow — it is only those whose enrollment the host has already
  // **downloaded** (i.e. imported into its own LMS). Until the host
  // downloads the enrollment CSV, the item sits in the 受講登録 card's
  // 「要CSVダウンロード」bucket; downloading it is what moves it into the
  // 成績通知「要CSVアップロード」bucket. Gating on downloadedKeys keeps
  // the two buckets mutually exclusive so an incoming enrollment doesn't
  // inflate both cards at once.
  const gradeToUploadCount = allDetails.filter((d) =>
    needsGradeUpload(d.entries, downloadedKeys),
  ).length;
  // 全完了 on a download basis: a workflow is "done" once completed AND
  // (for the home side) the received grade has been downloaded into the
  // credit system. A completed-but-grade-not-yet-downloaded workflow is
  // excluded here — it belongs in the 成績通知「要CSVダウンロード」bucket
  // until imported. host workflows have an outgoing grade, so they are
  // always fully done once completed (isFullyDone is role-agnostic).
  const completedDoneCount = allDetails.filter(
    (d) => d.stage === "completed" && isFullyDone(d.entries, downloadedKeys),
  ).length;
  // enrollment_cancellation isn't one of the 4 message-stats types, but a
  // received cancellation still has to be downloaded and applied to the LMS
  // (un-enrol the student). Surface it as its own card, activity-driven:
  // the side that receives sees a 要CSVダウンロード, the side that sends sees
  // a 送信合計. Cancellation is bidirectional, so this isn't role-gated.
  const cancelIncoming = entries.filter(
    (en) => en.direction === "incoming" && en.msg_type === "enrollment_cancellation",
  );
  const cancelReceivedTotal = cancelIncoming.length;
  const cancelReceivedUndownloaded = cancelIncoming.filter(
    (en) => !downloadedKeys.has(JsonlDownloadLog.keyOf(en.request_id, en.msg_type)),
  ).length;
  const cancelSentTotal = entries.filter(
    (en) => en.direction === "outgoing" && en.msg_type === "enrollment_cancellation",
  ).length;
  const cancelEnabled =
    !deps.enabledMsgTypes ||
    (deps.enabledMsgTypes as readonly string[]).includes("enrollment_cancellation");
  const statCardEntries = visibleStats.map((s) => {
    const recTotal = s.received_unprocessed + s.received_processed;
    const sentTotal = s.sent_waiting + s.sent_completed;
    const waiting = waitingStage(s.type);
    const dirs = cardDirections(deps.role, s.type);

    const receivedCol = `<div>
            ${attnLabel("受信｜要CSVダウンロード", s.received_unprocessed > 0)}
            ${linkedValue(
              s.received_unprocessed,
              csvSelectHref(s.type) ?? wfHref(s.type, { direction: "incoming" }),
              attnColor(s.received_unprocessed > 0),
            )}
            <div style="display:flex;gap:0.75rem;align-items:center;margin-top:0.5rem;flex-wrap:wrap">
              ${subLink("受信合計", recTotal, wfHref(s.type, { direction: "incoming" }))}
            </div>
          </div>`;

    const sentInner =
      s.type === "grade_report"
        ? `${attnLabel("送信｜要CSVアップロード", gradeToUploadCount > 0)}
            ${linkedValue(gradeToUploadCount, "/ui/workflows?awaiting_upload=1", attnColor(gradeToUploadCount > 0))}
            <div style="display:flex;gap:0.75rem;align-items:center;margin-top:0.5rem;flex-wrap:wrap">
              ${subLink("送信合計", sentTotal, wfHref(s.type, { direction: "outgoing" }))}
            </div>`
        : waiting
          ? // Use the stage count (cancellation-aware), not the message-
            // stats sent_waiting. A cancelled enrollment leaves grade_pending
            // (so 受講中 drops) but its outgoing enrollment entry is still in
            // audit, so sent_waiting would keep counting it as "waiting" —
            // the count and its ?stage= drill-down would then disagree.
            `<div class="stat-label" style="margin-bottom:0.25rem">送信｜${e(STAGE_LABEL[waiting])}</div>
            ${linkedValue(stageBreak.by_stage[waiting] ?? 0, wfHref(s.type, { direction: "outgoing", stage: waiting }))}
            <div style="display:flex;gap:0.75rem;align-items:center;margin-top:0.5rem;flex-wrap:wrap">
              ${subLink("送信合計", sentTotal, wfHref(s.type, { direction: "outgoing" }))}
            </div>`
          : `<div class="stat-label" style="margin-bottom:0.25rem">送信</div>
            ${linkedValue(sentTotal, wfHref(s.type, { direction: "outgoing" }))}`;
    const sentCol = `<div>${sentInner}</div>`;

    const cols = [dirs.received ? receivedCol : "", dirs.sent ? sentCol : ""].filter(Boolean);
    const gridCols = cols.length === 2 ? "1fr 1fr" : "1fr";
    const html = `<div class="card" style="padding:1rem 1.25rem">
        <div class="muted" style="font-size:0.75rem;text-transform:uppercase;letter-spacing:0.05em;font-weight:500">
          ${e(TYPE_LABEL[s.type])}
        </div>
        <div style="display:grid;grid-template-columns:${gridCols};gap:0.75rem;margin-top:0.5rem">
          ${cols.join("")}
        </div>
      </div>`;
    return { type: s.type, html };
  });

  const cancelCard =
    cancelEnabled && (cancelReceivedTotal > 0 || cancelSentTotal > 0)
      ? (() => {
          const cols: string[] = [];
          if (cancelReceivedTotal > 0) {
            cols.push(`<div>
            ${attnLabel("受信｜要CSVダウンロード", cancelReceivedUndownloaded > 0)}
            ${linkedValue(
              cancelReceivedUndownloaded,
              "/ui/csv/select?kind=enrollment-cancellation",
              attnColor(cancelReceivedUndownloaded > 0),
            )}
            <div style="display:flex;gap:0.75rem;align-items:center;margin-top:0.5rem;flex-wrap:wrap">
              ${subLink("受信合計", cancelReceivedTotal, wfHref("enrollment_cancellation", { direction: "incoming" }))}
            </div>
          </div>`);
          }
          if (cancelSentTotal > 0) {
            // Sending side (home): cancellation is not actionable here — it
            // was already sent — so no attention tint. Still show the big
            // 送信 number like the other cards' non-waiting send column:
            // an invisible placeholder here reads as a missing value.
            cols.push(`<div>
            <div class="stat-label" style="margin-bottom:0.25rem">送信</div>
            ${linkedValue(cancelSentTotal, wfHref("enrollment_cancellation", { direction: "outgoing" }))}
          </div>`);
          }
          const gridCols = cols.length === 2 ? "1fr 1fr" : "1fr";
          return `<div class="card" style="padding:1rem 1.25rem">
        <div class="muted" style="font-size:0.75rem;text-transform:uppercase;letter-spacing:0.05em;font-weight:500">
          ${e(TYPE_LABEL.enrollment_cancellation)}
        </div>
        <div style="display:grid;grid-template-columns:${gridCols};gap:0.75rem;margin-top:0.5rem">
          ${cols.join("")}
        </div>
      </div>`;
        })()
      : "";

  // Card order: 受講登録 → 受講取消 → 成績通知. The cancellation card slots
  // in right after enrollment (an enrolment can be cancelled before it is
  // graded); if enrollment isn't shown, it falls to the end.
  const orderedCards: string[] = [];
  let cancelInserted = false;
  for (const c of statCardEntries) {
    orderedCards.push(c.html);
    if (c.type === "enrollment_confirmation" && cancelCard) {
      orderedCards.push(cancelCard);
      cancelInserted = true;
    }
  }
  if (cancelCard && !cancelInserted) orderedCards.push(cancelCard);
  const statCards = orderedCards.join("");

  const detailByReq = new Map(allDetails.map((d) => [d.request_id, d]));
  const recentRows =
    recent.length === 0
      ? `<tr><td colspan="5" class="muted">まだ通信がありません</td></tr>`
      : recent
          .map((en) => {
            const detail = detailByReq.get(en.request_id);
            const tx = detail
              ? displayIdForWorkflow(
                  en.request_id,
                  deps.iss,
                  detail.role === "unknown" ? undefined : detail.role,
                  detail.entries,
                  deps.institutionCodes,
                )
              : shortRid(en.request_id);
            return `<tr>
        <td class="mono">${e(formatJst(en.ts))}</td>
        <td><span class="badge badge-${en.direction}">${e(en.direction)}</span></td>
        <td><code>${e(en.msg_type)}</code></td>
        <td class="mono">${e(en.iss)}</td>
        <td class="mono" title="${e(en.request_id)}">${e(tx)}</td>
      </tr>`;
          })
          .join("");

  const peerRows = peers
    .map(
      (p) =>
        `<tr>
        <td><strong>${e(p.name)}</strong></td>
        <td class="mono">${e(p.iss)}</td>
        <td class="mono">${e(p.gateway_url)}</td>
      </tr>`,
    )
    .join("");

  const optionalAlert = options.alert
    ? `<div class="alert alert-${options.alert.kind}">${e(options.alert.text)}</div>`
    : "";

  // Per-peer breakdown block (multi-host overview). Only render when there
  // are 2+ peers in the agreement list — for a single peer it adds noise.
  // Non-terminal stages: shown only when count > 0 (consistent with the
  // top-level breakdown).
  const NON_TERMINAL_STAGES: WorkflowStage[] = [
    "inquiry_pending",
    "inquiry_to_reply",
    "enroll_to_send",
    "enroll_to_receive",
    "grade_pending",
    "grade_to_send",
  ];

  /**
   * Render the stage-breakdown row for one peer. Mirrors the top-level
   * "ワークフロー全体" tiles, but per-peer and slightly compact, with
   * stage tiles linking to `/ui/workflows?stage=X&peer=Y` (combined filter).
   */
  function renderPeerStageTiles(peerIss: string, by_stage: Record<WorkflowStage, number>): string {
    const tileStyle =
      "border:1px solid var(--gray-200);padding:0.5rem 0.625rem;border-radius:0.375rem;min-width:7rem";
    const peerQ = encodeURIComponent(peerIss);
    const nonTerminal = NON_TERMINAL_STAGES.filter((s) => by_stage[s] > 0)
      .map(
        (stage) => `<a href="/ui/workflows?stage=${e(stage)}&peer=${e(peerQ)}"
            style="${tileStyle};text-decoration:none;color:inherit;display:block">
            <div class="muted" style="font-size:0.6875rem">${e(STAGE_LABEL[stage])}</div>
            <div style="font-size:1.125rem;font-weight:600">${e(by_stage[stage])}</div>
          </a>`,
      )
      .join("");
    // Always render terminal stages (0 included), in muted style.
    const terminal = [
      { stage: "completed" as WorkflowStage, color: "var(--green-600)" },
      { stage: "cancelled" as WorkflowStage, color: "var(--gray-700)" },
      { stage: "rejected" as WorkflowStage, color: "var(--gray-700)" },
    ]
      .map(
        ({ stage, color }) => `<a href="/ui/workflows?stage=${e(stage)}&peer=${e(peerQ)}"
            style="${tileStyle};text-decoration:none;color:inherit;display:block">
            <div class="muted" style="font-size:0.6875rem">${e(STAGE_LABEL[stage])}</div>
            <div style="font-size:1.125rem;font-weight:600;color:${color}">${e(by_stage[stage])}</div>
          </a>`,
      )
      .join("");
    return `<div style="display:flex;flex-wrap:wrap;gap:0.5rem;margin-top:0.625rem">
      ${nonTerminal}${terminal}
    </div>`;
  }

  const peerBreakdownBlock =
    peers.length >= 2
      ? `<h2 style="margin-top:1.5rem">相手機関別ワークフロー</h2>
        <div style="display:flex;flex-direction:column;gap:0.75rem">
          ${peers
            .map((p) => {
              const c = perPeer.get(p.iss) ?? {
                total: 0,
                stuck: 0,
                by_stage: emptyStageMap(),
              };
              return `<div class="card" style="padding:1rem 1.25rem">
                <div style="display:flex;align-items:baseline;justify-content:space-between;gap:1rem;flex-wrap:wrap">
                  <div style="display:flex;align-items:baseline;gap:0.75rem;flex-wrap:wrap;flex:1 1 auto;min-width:14rem">
                    <strong>${e(p.name)}</strong>
                    <span class="muted mono" style="font-size:0.6875rem;word-break:break-all">${e(p.iss)}</span>
                  </div>
                  <div style="display:flex;gap:1rem;align-items:baseline">
                    <div>
                      <span class="muted" style="font-size:0.75rem">合計</span>
                      <strong style="font-size:1rem;margin-left:0.25rem">${e(c.total)}</strong>
                    </div>
                    ${c.stuck > 0 ? `<div class="error" style="font-size:0.8125rem">⚠️ 停滞 ${e(c.stuck)}</div>` : ""}
                    <a href="/ui/workflows?peer=${e(encodeURIComponent(p.iss))}" class="button button-secondary" style="font-size:0.8125rem;padding:0.25rem 0.625rem">一覧 →</a>
                  </div>
                </div>
                ${renderPeerStageTiles(p.iss, c.by_stage)}
              </div>`;
            })
            .join("")}
        </div>`
      : "";

  // 受講中 = grade_pending (home, 通知待ち) + grade_to_send (host, 通知準備).
  // On the host side we count grade_to_send on the same download basis as
  // 要CSVアップロード: only enrollments already imported (downloaded) into
  // the LMS count as "in-course", so a just-received-but-not-yet-imported
  // enrollment doesn't inflate this tile. (home's grade_pending has no
  // download concept — home sent the enrollment, so the student is
  // genuinely mid-course — and is left as-is.)
  const inCourseCount = (stageBreak.by_stage.grade_pending ?? 0) + gradeToUploadCount;
  // The drill-down stage depends on this Gateway's role; see
  // gradeShortcutStage. When it returns null (ambiguous bidirectional
  // deployment) or the gated count is 0, we render the count without a
  // link. grade_to_send drill-downs carry awaiting_upload=1 so the list
  // matches this download-gated count.
  const inCourseStage = gradeShortcutStage(deps.role, stageBreak.by_stage);
  const inCourseHref =
    inCourseStage === "grade_to_send"
      ? "/ui/workflows?awaiting_upload=1"
      : inCourseStage
        ? `/ui/workflows?stage=${inCourseStage}`
        : null;
  const inCourseValue =
    inCourseHref && inCourseCount > 0
      ? `<a href="${e(inCourseHref)}" style="color:inherit;text-decoration:none">${e(inCourseCount)}</a>`
      : `${e(inCourseCount)}`;

  const content = `
    <h1>ダッシュボード</h1>

    ${optionalAlert}

    <h2 style="margin-top:1.5rem">ワークフロー全体</h2>
    <p class="muted" style="margin-top:0">
      合計 <strong>${e(stageBreak.total)}</strong> 件のワークフロー
      ${stageBreak.stuck > 0 ? ` ／ <span class="error">⚠️ 停滞中 <strong>${e(stageBreak.stuck)}</strong> 件</span>` : ""}
      ／ <a href="/ui/workflows">ワークフロー一覧へ →</a>
    </p>
    <div class="stats">
      ${(
        [
          "inquiry_pending",
          "inquiry_to_reply",
          "enroll_to_send",
          "enroll_to_receive",
        ] as WorkflowStage[]
      )
        .filter((stage) => (stageBreak.by_stage[stage] ?? 0) > 0)
        .map(
          (stage) => `<div class="stat" style="border:1px solid var(--gray-200)">
            <div class="stat-label">${e(STAGE_LABEL[stage])}</div>
            <div class="stat-value"><a href="/ui/workflows?stage=${e(stage)}" style="color:inherit;text-decoration:none">${e(stageBreak.by_stage[stage])}</a></div>
          </div>`,
        )
        .join("")}
      <div class="stat">
        <div class="stat-label">受講中</div>
        <div class="stat-value">${inCourseValue}</div>
      </div>
      <div class="stat">
        <div class="stat-label">全完了</div>
        <div class="stat-value" style="color:var(--green-600)"><a href="/ui/workflows?stage=completed&fully_done=1" style="color:inherit;text-decoration:none">${e(completedDoneCount)}</a></div>
      </div>
      ${
        // "拒否済" stage is only reachable via inquiry_response /
        // not_acceptable. When inquiry messages are off (pilot config
        // sets enabled_msg_types to drop inquiry_*), this card has no
        // way to be non-zero, so hide it instead of confusing operators
        // with a perma-zero stat.
        !deps.enabledMsgTypes ||
        (deps.enabledMsgTypes as readonly string[]).includes("inquiry_response")
          ? `<div class="stat">
        <div class="stat-label">拒否済</div>
        <div class="stat-value">${e(stageBreak.by_stage.rejected)}</div>
        <div class="stat-sub muted">inquiry_response not_acceptable で終了</div>
      </div>`
          : ""
      }
    </div>

    ${peerBreakdownBlock}

    <h2>メッセージ統計</h2>
    <div class="card-grid">${statCards}</div>

    <div class="card-grid">
      <div class="card">
        <h3 style="margin-top:0">この機関 (Self)</h3>
        <div class="muted">iss</div>
        <div class="mono">${e(deps.iss)}</div>
        <div class="muted" style="margin-top:0.5rem">kid / thumbprint (SHA-256)</div>
        <div class="mono"><code>${e(selfKid)}</code> ${e(selfThumbprint)}</div>
        <div class="muted" style="margin-top:0.5rem">name (in trust list)</div>
        <div>${e(selfMember?.name ?? "(self entry not in trust list)")}</div>
      </div>

      <div class="card">
        <h3 style="margin-top:0">提携機関 (${e(peers.length)})</h3>
        ${
          peers.length === 0
            ? '<div class="muted">提携機関がトラストリストにありません。<a href="/ui/trust-list">確認</a></div>'
            : `<table style="margin-top:0.5rem"><thead><tr><th>名称</th><th>iss</th><th>gateway_url</th></tr></thead><tbody>${peerRows}</tbody></table>`
        }
      </div>
    </div>

    <h2>最近のアクティビティ</h2>
    <table>
      <thead>
        <tr><th>時刻 (JST)</th><th>方向</th><th>msg_type</th><th>iss</th><th>トランザクション番号</th></tr>
      </thead>
      <tbody>${recentRows}</tbody>
    </table>
    <p class="muted" style="margin-top:0.5rem">
      <a href="/ui/audit">→ 全履歴を見る</a>
    </p>

    ${operationsBlock}

    <details style="margin-top:3rem">
      <summary class="muted" style="font-size:0.8125rem">災害復旧 / テスト用機能</summary>
      <div class="card" style="margin-top:0.5rem;background:var(--blue-50);border-color:var(--blue-300)">
        <h3 style="margin-top:0;font-size:0.9375rem">peer 復旧支援 (audit-replay)</h3>
        <p class="muted" style="font-size:0.8125rem">
          相手機関の Gateway が <strong>audit を喪失した</strong>場合
          （ディスク障害・誤削除等）、こちら側の outgoing 全エントリの
          JWS を相手 Gateway に再 POST します。<br>
          相手側で既知のエントリは <code>409 duplicate_message</code> として
          無害に吸収され、未知のエントリは新規 incoming として復元されます。
          自分の audit は変更されません（read-only 操作）。
        </p>
        <form method="POST" action="/ui/admin/audit-replay"
              onsubmit="return confirm('peer Gateway に対して outgoing audit を再 POST します。よろしいですか？\\n\\n相手側で既知のエントリは 409 で吸収されます（無害）。')">
          <div class="field-row">
            <div class="field">
              <label for="audit-replay-peer">peer iss（任意、未指定なら自動）</label>
              <input type="text" name="peer" id="audit-replay-peer"
                     placeholder="https://univ-b.example" style="width:100%">
            </div>
            <div class="field">
              <label for="audit-replay-since">since（任意、Unix epoch 秒）</label>
              <input type="text" name="since" id="audit-replay-since"
                     placeholder="(空欄で全期間)" style="width:100%">
            </div>
          </div>
          <div class="actions">
            <button type="submit" class="button-secondary">
              audit-replay を実行
            </button>
          </div>
        </form>
      </div>

      <div class="card" style="margin-top:0.5rem;background:var(--gray-50);border-color:var(--gray-300)">
        <h3 style="margin-top:0;font-size:0.9375rem">送受信ステータスを全リセット</h3>
        <p class="muted" style="font-size:0.8125rem">
          送受信した JWS の<strong>監査ログ (audit.jsonl)</strong> と
          <strong>CSV ダウンロード履歴 (downloads.jsonl)</strong>を全て削除し、
          まっさらな状態に戻します。鍵 / 設定 / トラストリストは保持されます。<br>
          PoC 開始前のテスト期間に動作確認をやり直すための機能で、本番では使用しません。
        </p>
        <form method="POST" action="/ui/admin/reset"
              onsubmit="return confirm('全ての送受信ステータスをリセットします。よろしいですか？\\n\\n削除されるもの:\\n  - audit.jsonl (監査ログ)\\n  - downloads.jsonl (ダウンロード履歴)\\n\\n保持されるもの:\\n  - 鍵 (keys/)\\n  - Gateway 設定\\n  - トラストリスト')">
          <button type="submit" class="button-secondary"
                  style="color:var(--red-600);border-color:var(--red-600)">
            送受信ステータスを全リセット
          </button>
        </form>
      </div>
    </details>
  `;

  return layout(content, {
    title: "ダッシュボード",
    iss: deps.iss,
    displayName: findInstitutionName(deps.iss, deps.agreementList),
    active: "dashboard",
  });
}
