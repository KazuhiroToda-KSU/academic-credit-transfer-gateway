import { JsonlDownloadLog } from "../audit/downloads.js";
import type { AuditEntry, JsonlAuditTrail } from "../audit/jsonl.js";
import type { AgreementList } from "../keys/agreement-list.js";
import type { MessageType } from "../messages/index.js";
import {
  STAGE_IS_TERMINAL,
  STAGE_LABEL,
  STUCK_THRESHOLD_SECONDS,
  type WorkflowDetail,
  type WorkflowStage,
  buildAllWorkflowDetails,
  buildWorkflowDetail,
  pendingCsvDownloads,
} from "../workflow/category.js";

export { pendingCsvDownloads };
import { e } from "./escape.js";
import { formatJst } from "./format.js";
import { findInstitutionName, layout } from "./layout.js";
import { displayIdForWorkflow } from "./transaction-id.js";

export interface WorkflowPageDeps {
  iss: string;
  audit: JsonlAuditTrail;
  agreementList: AgreementList;
  /**
   * Deployment-specific iss → short-code map. See
   * `GatewayConfig.institution_codes`.
   */
  institutionCodes?: Readonly<Record<string, string>>;
  /**
   * Operational role of this Gateway. See `GatewayConfig.role`. When set,
   * stage filter pills are pruned to the stages this role can reach (see
   * relevantStagesForRole).
   */
  role?: "home" | "host";
  /**
   * Download log. Required only for the `awaiting_upload` filter, which
   * needs to know whether a workflow's incoming enrollment has been
   * exported (downloaded) yet.
   */
  downloadLog?: JsonlDownloadLog;
  /**
   * Message types this Gateway accepts (see `GatewayConfig.enabled_msg_types`).
   * Prunes the 受信/送信 message filter pills to the deployment's subset.
   * When unset, all types are offered.
   */
  enabledMsgTypes?: readonly string[];
}

/** ワークフロー一覧の 1 ページあたりの行数。 */
const WORKFLOWS_PAGE_SIZE = 50;

const MSG_TYPE_LABEL: Record<MessageType, string> = {
  inquiry_request: "履修照会",
  inquiry_response: "照会応答",
  enrollment_confirmation: "受講登録",
  grade_report: "成績通知",
  enrollment_cancellation: "受講取消",
  protocol_error: "プロトコルエラー",
};

/**
 * Inverse of `KIND_TO_MSG_TYPE` in csv-page.ts. When the operator has
 * filtered the workflow list to a single incoming `msg_type`, we surface
 * a CSV-download shortcut so they don't have to detour via the CSV hub.
 * `protocol_error` has no CSV form.
 */
const TYPE_TO_CSV_KIND: Partial<Record<MessageType, string>> = {
  inquiry_request: "inquiry-request",
  inquiry_response: "inquiry-response",
  enrollment_confirmation: "enrollment",
  grade_report: "grade",
  enrollment_cancellation: "enrollment-cancellation",
};

/**
 * Stages where THIS Gateway still owes the peer an outgoing message that
 * is produced by uploading a CSV. When the workflow list is filtered to
 * one of these, surface a shortcut to the CSV import (upload) screen so
 * the registrar can act without hunting for the CSV hub. The label names
 * the message they need to send.
 */
const STAGE_TO_UPLOAD: Partial<Record<WorkflowStage, string>> = {
  grade_to_send: "成績通知",
  enroll_to_send: "受講登録",
  inquiry_to_reply: "照会応答",
};

/**
 * The stages a Gateway with a fixed role can actually reach. Each
 * non-terminal stage belongs to exactly one side of the exchange:
 *   home drives  inquiry_pending / enroll_to_send / grade_pending
 *   host drives  inquiry_to_reply / enroll_to_receive / grade_to_send
 * so a role-fixed Gateway never reaches the peer's non-terminal stages —
 * pruning those filter pills declutters the search UI. Terminal stages
 * (completed / cancelled / rejected) are reachable by both sides. A
 * role-unset (相互) Gateway keeps every stage.
 */
export function relevantStagesForRole(role: "home" | "host" | undefined): WorkflowStage[] {
  const all = Object.keys(STAGE_LABEL) as WorkflowStage[];
  if (!role) return all;
  const HOME_STAGES: WorkflowStage[] = ["inquiry_pending", "enroll_to_send", "grade_pending"];
  const HOST_STAGES: WorkflowStage[] = ["inquiry_to_reply", "enroll_to_receive", "grade_to_send"];
  const peerStages = role === "home" ? HOST_STAGES : HOME_STAGES;
  return all.filter((st) => !peerStages.includes(st));
}

/**
 * Stages that can only be entered via a message type this deployment has
 * disabled. E.g. with the pilot subset (no inquiry phase), a workflow is
 * born the moment the enrollment_confirmation arrives — 受講登録待ち
 * (enroll_to_receive) and the whole inquiry family are unreachable, and a
 * pill named like a message that "never has the messages in it" reads as
 * a bug to operators. Prune them.
 */
const STAGE_REQUIRES_MSG_TYPE: Partial<Record<WorkflowStage, MessageType>> = {
  inquiry_pending: "inquiry_request",
  inquiry_to_reply: "inquiry_request",
  enroll_to_send: "inquiry_response",
  enroll_to_receive: "inquiry_response",
  rejected: "inquiry_response",
  cancelled: "enrollment_cancellation",
};

export function reachableStages(
  role: "home" | "host" | undefined,
  enabledMsgTypes: readonly string[] | undefined,
): WorkflowStage[] {
  const byRole = relevantStagesForRole(role);
  if (!enabledMsgTypes) return byRole;
  return byRole.filter((st) => {
    const required = STAGE_REQUIRES_MSG_TYPE[st];
    return !required || enabledMsgTypes.includes(required);
  });
}

function roleBadge(role: WorkflowDetail["role"]): string {
  if (role === "home") {
    return '<span class="badge" style="background:var(--blue-50);color:var(--blue-700)">home (送信側)</span>';
  }
  if (role === "host") {
    return '<span class="badge" style="background:var(--purple-50);color:var(--purple-700)">host (受信側)</span>';
  }
  return '<span class="badge" style="background:var(--gray-100);color:var(--gray-500)">不明</span>';
}

function stageBadge(stage: WorkflowStage): string {
  if (stage === "completed") {
    return `<span class="badge badge-success">${e(STAGE_LABEL[stage])}</span>`;
  }
  if (stage === "rejected" || stage === "cancelled") {
    return `<span class="badge" style="background:var(--gray-100);color:var(--gray-500)">${e(STAGE_LABEL[stage])}</span>`;
  }
  return `<span class="badge" style="background:var(--blue-50);color:var(--blue-700)">${e(STAGE_LABEL[stage])}</span>`;
}

function elapsedLabel(ts: number, now: number): string {
  const diff = Math.max(0, now - ts);
  const days = Math.floor(diff / 86400);
  const hours = Math.floor((diff % 86400) / 3600);
  const minutes = Math.floor((diff % 3600) / 60);
  if (days > 0) return `${days}日${hours}時間前`;
  if (hours > 0) return `${hours}時間${minutes}分前`;
  if (minutes > 0) return `${minutes}分前`;
  return "1分以内";
}

/**
 * Resolve the peer `iss` for a workflow:
 * 1. Any incoming entry's verified sender iss
 * 2. Otherwise, any outgoing entry's recorded `recipient_iss`
 * 3. Otherwise, the lone peer in a 2-party trust list
 * Returns null when the workflow has no peer-side evidence and >1 peer exists.
 */
function partnerIssOf(deps: WorkflowPageDeps, detail: WorkflowDetail): string | null {
  const fromIncoming = detail.entries.find(
    (en) => en.direction === "incoming" && en.iss !== deps.iss,
  );
  if (fromIncoming) return fromIncoming.iss;
  const fromOutgoing = detail.entries.find((en) => en.direction === "outgoing" && en.recipient_iss);
  if (fromOutgoing?.recipient_iss) return fromOutgoing.recipient_iss;
  const others = deps.agreementList.members.filter((m) => m.iss !== deps.iss);
  if (others.length === 1 && others[0]) return others[0].iss;
  return null;
}

function partnerName(deps: WorkflowPageDeps, detail: WorkflowDetail): string {
  const iss = partnerIssOf(deps, detail);
  if (!iss) return "(提携機関未特定)";
  const member = deps.agreementList.members.find((m) => m.iss === iss);
  return member ? `${member.name} (${iss})` : iss;
}

function shortPeer(deps: WorkflowPageDeps, iss: string | null): string {
  if (!iss) return "(未特定)";
  const member = deps.agreementList.members.find((m) => m.iss === iss);
  return member ? member.name : iss;
}

/**
 * Does the host still owe a grade CSV upload for this workflow? True when
 * ALL of:
 *  - the enrollment has been downloaded (student imported into the LMS);
 *  - no grade_report has been sent yet;
 *  - no received cancellation has been **downloaded**.
 *
 * The cancellation rule is download-gated on purpose: a cancellation only
 * removes the student from the host LMS once the host downloads it and
 * applies the un-enrolment. A received-but-not-yet-downloaded cancellation
 * still counts — the student is in the LMS (and would still be graded)
 * until the host acts on it — so the count drops on the *download*, not on
 * receipt. Shared by the dashboard 要CSVアップロード count and the
 * awaiting_upload list filter so the two stay consistent.
 */
export function needsGradeUpload(
  entries: readonly AuditEntry[],
  downloadedKeys: ReadonlySet<string>,
): boolean {
  const downloaded = (en: AuditEntry) =>
    downloadedKeys.has(JsonlDownloadLog.keyOf(en.request_id, en.msg_type));
  const enrolledInLms = entries.some(
    (en) =>
      en.direction === "incoming" && en.msg_type === "enrollment_confirmation" && downloaded(en),
  );
  if (!enrolledInLms) return false;
  if (entries.some((en) => en.direction === "outgoing" && en.msg_type === "grade_report")) {
    return false;
  }
  const cancellationApplied = entries.some(
    (en) =>
      en.direction === "incoming" && en.msg_type === "enrollment_cancellation" && downloaded(en),
  );
  return !cancellationApplied;
}

/**
 * Is this (completed) workflow fully done from this Gateway's operational
 * view? True unless it has an incoming grade_report that has NOT been
 * downloaded yet. The protocol marks a workflow completed the instant the
 * grade_report is exchanged, but the home institution isn't operationally
 * done until it downloads the grade into its credit system — so a
 * received-but-not-downloaded grade is excluded here (it sits in the
 * 成績通知「要CSVダウンロード」bucket instead). A host workflow's grade is
 * OUTGOING, so it is always fully done once completed. Backs the dashboard
 * 全完了 count and the fully_done list filter.
 */
export function isFullyDone(
  entries: readonly AuditEntry[],
  downloadedKeys: ReadonlySet<string>,
): boolean {
  return !entries.some(
    (en) =>
      en.direction === "incoming" &&
      en.msg_type === "grade_report" &&
      !downloadedKeys.has(JsonlDownloadLog.keyOf(en.request_id, en.msg_type)),
  );
}

// --------------- list ---------------

function buildWorkflowsHref(filters: WorkflowListFilters): string {
  const params: string[] = [];
  if (filters.stage) params.push(`stage=${encodeURIComponent(filters.stage)}`);
  if (filters.stuck_only) params.push("stuck_only=1");
  if (filters.peer) params.push(`peer=${encodeURIComponent(filters.peer)}`);
  if (filters.msg_type) params.push(`msg_type=${encodeURIComponent(filters.msg_type)}`);
  if (filters.direction) params.push(`direction=${encodeURIComponent(filters.direction)}`);
  if (filters.awaiting_upload) params.push("awaiting_upload=1");
  if (filters.fully_done) params.push("fully_done=1");
  if (filters.q) params.push(`q=${encodeURIComponent(filters.q)}`);
  if (filters.page && filters.page > 1) params.push(`page=${filters.page}`);
  return params.length === 0 ? "/ui/workflows" : `/ui/workflows?${params.join("&")}`;
}

interface FilterPill {
  label: string;
  href: string;
  active: boolean;
  count: number;
}

function pillHtml(p: FilterPill): string {
  return `<a href="${e(p.href)}" class="button${p.active ? "" : " button-secondary"}" style="font-size:0.8125rem;padding:0.25rem 0.625rem">
    ${e(p.label)} ${p.count > 0 ? `<span class="badge" style="background:rgba(255,255,255,0.3);margin-left:0.25rem">${e(p.count)}</span>` : ""}
  </a>`;
}

export interface WorkflowListFilters {
  /** 1-origin のページ番号(絞り込み後の一覧に対して適用)。 */
  page?: number;
  stage?: string;
  stuck_only?: boolean;
  /** Counter-party `iss` to restrict the listing to a single peer. */
  peer?: string;
  /**
   * Restrict to workflows that contain at least one audit entry with
   * this `msg_type`. Used by dashboard message-stats badges to drill
   * into "workflows touched by X message".
   */
  msg_type?: string;
  /**
   * Restrict to workflows that contain at least one audit entry with
   * this `direction` from THIS Gateway's perspective. Combined with
   * `msg_type` filters to e.g. "workflows where I received an
   * enrollment_confirmation".
   */
  direction?: "incoming" | "outgoing";
  /**
   * Restrict to workflows whose incoming message has already been
   * exported (downloaded) — i.e. the host has imported the enrollment
   * into its own LMS and now owes a grade. Backs the dashboard
   * 「送信｜要CSVアップロード」drill-down, which counts only downloaded-
   * but-ungraded workflows (a not-yet-downloaded enrollment still sits in
   * the 受講登録「要CSVダウンロード」bucket). Needs `deps.downloadLog`.
   */
  awaiting_upload?: boolean;
  /**
   * Restrict to workflows that are fully done — completed AND with no
   * incoming grade_report still awaiting download. Backs the dashboard
   * 全完了 drill-down, which counts a home workflow as done only once the
   * grade has been imported. Needs `deps.downloadLog`.
   */
  fully_done?: boolean;
  /**
   * 検索語。トランザクション番号(表示形式・プレフィックス込み)、
   * 素の request_id、学生ID・氏名・共通学生ID に部分一致。
   */
  q?: string;
}

export async function renderWorkflowsList(
  deps: WorkflowPageDeps,
  filters: WorkflowListFilters = {},
): Promise<string> {
  const audit = await deps.audit.readAll();
  const now = Math.floor(Date.now() / 1000);
  // Download state feeds the stuck flag (terminal-but-undownloaded counts
  // as unfinished), the download-aware filters, and the per-row
  // 次のアクション override.
  const downloadedKeys = deps.downloadLog
    ? await JsonlDownloadLog.downloadedKeys(deps.downloadLog)
    : null;
  const all = buildAllWorkflowDetails(audit, deps.iss, now, downloadedKeys ?? undefined);

  // Resolve peer iss for each workflow once.
  const peerOf = new Map<string, string | null>();
  for (const d of all) {
    peerOf.set(d.request_id, partnerIssOf(deps, d));
  }

  let shown = all;
  if (filters.stage) {
    shown = shown.filter((d) => d.stage === filters.stage);
  }
  if (filters.stuck_only) {
    shown = shown.filter((d) => d.stuck);
  }
  if (filters.peer) {
    shown = shown.filter((d) => peerOf.get(d.request_id) === filters.peer);
  }
  if (filters.msg_type) {
    shown = shown.filter((d) =>
      d.entries.some(
        (en) =>
          en.msg_type === filters.msg_type &&
          (!filters.direction || en.direction === filters.direction),
      ),
    );
  } else if (filters.direction) {
    shown = shown.filter((d) => d.entries.some((en) => en.direction === filters.direction));
  }
  if (downloadedKeys) {
    // Download-aware filters. Both mirror a download-gated dashboard count
    // so their drill-downs list exactly the workflows that number
    // represents.
    if (filters.awaiting_upload) {
      shown = shown.filter((d) => needsGradeUpload(d.entries, downloadedKeys));
    }
    if (filters.fully_done) {
      shown = shown.filter((d) => isFullyDone(d.entries, downloadedKeys));
    }
  }

  const stageCounts: Record<string, number> = {};
  for (const d of all) {
    stageCounts[d.stage] = (stageCounts[d.stage] ?? 0) + 1;
  }
  const stuckCount = all.filter((d) => d.stuck).length;

  // Per-peer counts (only on workflows that match the non-peer filters).
  const peerScoped = all.filter(
    (d) => (!filters.stage || d.stage === filters.stage) && (!filters.stuck_only || d.stuck),
  );
  const peerCounts = new Map<string, number>();
  for (const d of peerScoped) {
    const p = peerOf.get(d.request_id);
    if (p) peerCounts.set(p, (peerCounts.get(p) ?? 0) + 1);
  }

  // The dashboard's host-side 受講中 / 要CSVアップロード tiles drill down via
  // `awaiting_upload=1` WITHOUT a stage param: the download-gated count
  // deliberately includes workflows whose cancellation arrived but is not
  // yet downloaded (stage=cancelled), so pinning stage=grade_to_send would
  // make the list count diverge from the tile. awaiting_upload is thus the
  // download-gated refinement of 成績通知準備 — highlight that pill so the
  // operator sees which stage they landed on.
  const stagePills = [
    {
      label: "すべての段階",
      href: buildWorkflowsHref({ ...filters, stage: undefined, stuck_only: false }),
      active: !filters.stage && !filters.stuck_only && !filters.awaiting_upload,
      count: all.length,
    },
    ...reachableStages(deps.role, deps.enabledMsgTypes).map((stage) => {
      const active =
        filters.stage === stage ||
        (stage === "grade_to_send" && !!filters.awaiting_upload && !filters.stage);
      return {
        label: STAGE_LABEL[stage],
        // Pills toggle: clicking the active pill clears its filter
        // (including the awaiting_upload drill-down that lit it up).
        href: active
          ? buildWorkflowsHref({
              ...filters,
              stage: undefined,
              stuck_only: false,
              awaiting_upload: false,
            })
          : buildWorkflowsHref({ ...filters, stage, stuck_only: false }),
        active,
        count: stageCounts[stage] ?? 0,
      };
    }),
    {
      label: `⚠️ 停滞 (${STUCK_THRESHOLD_SECONDS / 86400}日以上)`,
      href: buildWorkflowsHref({
        ...filters,
        stage: undefined,
        stuck_only: !filters.stuck_only,
      }),
      active: !!filters.stuck_only,
      count: stuckCount,
    },
  ]
    .map(pillHtml)
    .join("");

  /**
   * 受信/送信 × message-type filter pills. The CSV-download shortcut
   * below only appears when the list is filtered to a single incoming
   * msg_type; these pills are the on-page control that sets that filter
   * (it is otherwise reachable only via the dashboard's 受信合計 sub-links).
   */
  const pillMsgTypes = (Object.keys(MSG_TYPE_LABEL) as MessageType[]).filter(
    (t) =>
      t !== "protocol_error" &&
      (!deps.enabledMsgTypes || (deps.enabledMsgTypes as readonly string[]).includes(t)),
  );
  const msgCount = (t: MessageType, dir: "incoming" | "outgoing"): number =>
    all.filter((d) => d.entries.some((en) => en.msg_type === t && en.direction === dir)).length;
  const msgPill = (t: MessageType, dir: "incoming" | "outgoing", label: string): string => {
    const active = filters.msg_type === t && filters.direction === dir;
    return pillHtml({
      label,
      // Pills toggle: clicking the active pill clears the filter.
      href: active
        ? buildWorkflowsHref({ ...filters, msg_type: undefined, direction: undefined })
        : buildWorkflowsHref({ ...filters, msg_type: t, direction: dir }),
      active,
      count: msgCount(t, dir),
    });
  };
  /**
   * Which way each message type flows for this Gateway's role. With a
   * fixed role every type has exactly one direction that can occur
   * (enrollment_cancellation follows the pilot convention home→host), so
   * the 受信/送信 split collapses into ONE pill row — the two-row layout
   * confusingly overlapped with the stage pills and half its pills were
   * permanently 0.
   */
  const directionForRole = (t: MessageType, role: "home" | "host"): "incoming" | "outgoing" => {
    const homeSends =
      t === "inquiry_request" || t === "enrollment_confirmation" || t === "enrollment_cancellation";
    if (role === "home") return homeSends ? "outgoing" : "incoming";
    return homeSends ? "incoming" : "outgoing";
  };
  const msgPillBlocks = deps.role
    ? `
    <div style="margin-bottom:0.75rem">
      <div class="muted" style="font-size:0.75rem;margin-bottom:0.25rem">メッセージで絞り込み</div>
      <div class="flex" style="flex-wrap:wrap;gap:0.5rem">${pillMsgTypes
        .map((t) => {
          const dir = directionForRole(t, deps.role as "home" | "host");
          return msgPill(t, dir, `${MSG_TYPE_LABEL[t]} (${dir === "incoming" ? "受信" : "送信"})`);
        })
        .join("")}</div>
    </div>`
    : `
    <div style="margin-bottom:0.75rem">
      <div class="muted" style="font-size:0.75rem;margin-bottom:0.25rem">受信メッセージで絞り込み</div>
      <div class="flex" style="flex-wrap:wrap;gap:0.5rem">${pillMsgTypes
        .map((t) => msgPill(t, "incoming", MSG_TYPE_LABEL[t]))
        .join("")}</div>
    </div>

    <div style="margin-bottom:0.75rem">
      <div class="muted" style="font-size:0.75rem;margin-bottom:0.25rem">送信メッセージで絞り込み</div>
      <div class="flex" style="flex-wrap:wrap;gap:0.5rem">${pillMsgTypes
        .map((t) => msgPill(t, "outgoing", MSG_TYPE_LABEL[t]))
        .join("")}</div>
    </div>`;

  /**
   * When the operator has filtered to a single incoming msg_type (e.g.
   * via the dashboard "受信" tile), the next action is almost always
   * "download these as CSV for the LMS". Surface that shortcut directly
   * so they don't have to detour via the CSV hub.
   */
  // Three states, so the button always means "work remains" (matching the
  // dashboard's 要CSVダウンロード language):
  //   undownloaded > 0 → primary button with the pending count
  //   all downloaded   → muted note + re-download link (button silently
  //                      vanishing would read as a bug)
  //   no matches       → nothing (hidden with the empty list)
  let csvExportShortcut = "";
  if (
    shown.length > 0 &&
    filters.msg_type &&
    filters.direction === "incoming" &&
    TYPE_TO_CSV_KIND[filters.msg_type as MessageType]
  ) {
    const t = filters.msg_type as MessageType;
    const selectHref = `/ui/csv/select?kind=${e(
      encodeURIComponent(TYPE_TO_CSV_KIND[t] as string),
    )}`;
    const undownloaded = downloadedKeys
      ? shown.reduce(
          (acc, d) =>
            acc +
            d.entries.filter(
              (en) =>
                en.direction === "incoming" &&
                en.msg_type === t &&
                !downloadedKeys.has(JsonlDownloadLog.keyOf(en.request_id, en.msg_type)),
            ).length,
          0,
        )
      : null;
    csvExportShortcut =
      undownloaded === null || undownloaded > 0
        ? `<div style="margin-bottom:1rem">
          <a class="button" href="${selectHref}" style="font-size:0.875rem">
            この種別の受信メッセージを CSV ダウンロード (${e(MSG_TYPE_LABEL[t] ?? t)}${
              undownloaded !== null ? `・未DL ${e(undownloaded)} 件` : ""
            }) →
          </a>
          <span class="muted" style="font-size:0.75rem;margin-left:0.5rem">
            CSV 入出力ページの選択画面に進みます
          </span>
        </div>`
        : `<div class="muted" style="margin-bottom:1rem;font-size:0.8125rem">
          この種別の受信メッセージはすべてダウンロード済みです
          (<a href="${selectHref}">再ダウンロードはこちら →</a>)
        </div>`;
  }

  /**
   * Mirror of csvExportShortcut for the send side: when the operator has
   * drilled into a "still owe an outgoing message" stage (e.g. the
   * dashboard "送信｜要CSVアップロード" tile → grade_to_send), surface a
   * direct link to the CSV upload screen.
   */
  const uploadKindLabel = filters.awaiting_upload
    ? "成績通知"
    : filters.stage
      ? STAGE_TO_UPLOAD[filters.stage as WorkflowStage]
      : undefined;
  const csvUploadShortcut: string =
    shown.length > 0 && uploadKindLabel
      ? `<div style="margin-bottom:1rem">
          <a class="button" href="/ui/csv#import" style="font-size:0.875rem">
            ${e(uploadKindLabel)} CSV をアップロードして送信 →
          </a>
          <span class="muted" style="font-size:0.75rem;margin-left:0.5rem">
            CSV 入出力ページに進みます
          </span>
        </div>`
      : "";

  const peers = deps.agreementList.members.filter((m) => m.iss !== deps.iss);
  const peerPills = [
    {
      label: "すべての相手機関",
      href: buildWorkflowsHref({ ...filters, peer: undefined }),
      active: !filters.peer,
      count: peerScoped.length,
    },
    ...peers.map((m) => ({
      label: m.name,
      href: buildWorkflowsHref({ ...filters, peer: m.iss }),
      active: filters.peer === m.iss,
      count: peerCounts.get(m.iss) ?? 0,
    })),
  ]
    .map(pillHtml)
    .join("");

  // 次のアクション column: translate protocol state into the operator's
  // pipeline language. A workflow whose incoming message is still
  // undownloaded shows the download task (matching the dashboard's
  // 要CSVダウンロード buckets) instead of "(終了)" / the next protocol step.
  const nextActionCell = (d: WorkflowDetail): string => {
    const pending = downloadedKeys ? pendingCsvDownloads(d.entries, downloadedKeys) : [];
    if (pending.length > 0) {
      return `<span style="color:var(--amber-700);font-weight:600">要CSVダウンロード (${pending
        .map((t) => e(MSG_TYPE_LABEL[t]))
        .join("・")})</span>`;
    }
    return e(d.expected_next ?? "(終了)");
  };

  // 学生・科目 columns: registrars scan the list for a specific student
  // right after a CSV operation — forcing a detail-page round trip per row
  // does not scale to 100 workflows. Best-effort extraction: name from
  // local_context (姓・名, recorded by the home import) or the enrollment's
  // student_display_name; course from any message carrying it. When no
  // name is available the cell shows just the 学生ID.
  const studentCourse = (
    d: WorkflowDetail,
  ): { name: string; studentId: string; courseId: string; courseName: string } => {
    let sei = "";
    let mei = "";
    let display = "";
    let studentId = "";
    let courseId = "";
    let courseName = "";
    for (const en of d.entries) {
      const lc = en.local_context;
      if (lc?.学生ID) studentId = lc.学生ID;
      if (lc?.姓) sei = lc.姓;
      if (lc?.名) mei = lc.名;
      const m = en.message as Record<string, unknown>;
      if (typeof m.student_display_name === "string" && m.student_display_name) {
        display = m.student_display_name;
      }
      if (typeof m.target_course_id === "string" && m.target_course_id) {
        courseId = m.target_course_id;
      }
      if (typeof m.course_name === "string" && m.course_name) courseName = m.course_name;
    }
    const name = sei || mei ? `${sei} ${mei}`.trim() : display;
    return { name, studentId, courseId, courseName };
  };

  // 検索語での絞り込み。表示しているトランザクション番号(略称
  // プレフィックス込み)でヒットさせたいので、表示 ID を都度計算する。
  if (filters.q) {
    const q = filters.q.toLowerCase();
    shown = shown.filter((d) => {
      if (d.request_id.toLowerCase().includes(q)) return true;
      const tx = displayIdForWorkflow(
        d.request_id,
        deps.iss,
        d.role === "unknown" ? undefined : d.role,
        d.entries,
        deps.institutionCodes,
      );
      if (tx.toLowerCase().includes(q)) return true;
      const sc = studentCourse(d);
      if (sc.studentId.toLowerCase().includes(q) || sc.name.toLowerCase().includes(q)) return true;
      return d.entries.some((en) => {
        const m = en.message as Record<string, unknown>;
        return (
          typeof m.student_shared_id === "string" && m.student_shared_id.toLowerCase().includes(q)
        );
      });
    });
  }

  // With a fixed role every row shows the same 役割 badge — drop the column
  // to make room for 学生 / 科目 (role-unset gateways keep it).
  const showRoleColumn = !deps.role;
  const colCount = showRoleColumn ? 9 : 8;
  // ページ分割は表示行のみ。件数・pill・ショートカットはフィルタ後の全件基準。
  const page = Math.max(1, filters.page ?? 1);
  const totalPages = Math.max(1, Math.ceil(shown.length / WORKFLOWS_PAGE_SIZE));
  const pageStart = (Math.min(page, totalPages) - 1) * WORKFLOWS_PAGE_SIZE;
  const pageSlice = shown.slice(pageStart, pageStart + WORKFLOWS_PAGE_SIZE);
  const prevHref = page > 1 ? buildWorkflowsHref({ ...filters, page: page - 1 }) : null;
  const nextHref = page < totalPages ? buildWorkflowsHref({ ...filters, page: page + 1 }) : null;
  const pagerHtml =
    totalPages > 1
      ? `<div class="flex" style="gap:0.5rem;align-items:center;margin-top:1rem">
      ${
        prevHref
          ? `<a href="${e(prevHref)}" class="button button-secondary">← 前のページ</a>`
          : "<button disabled>← 前のページ</button>"
      }
      <span class="muted" style="font-size:0.8125rem">ページ ${e(Math.min(page, totalPages))} / ${e(totalPages)}(${e(pageStart + 1)}〜${e(pageStart + pageSlice.length)} 件目)</span>
      ${
        nextHref
          ? `<a href="${e(nextHref)}" class="button button-secondary">次のページ →</a>`
          : "<button disabled>次のページ →</button>"
      }
    </div>`
      : "";

  const rows =
    pageSlice.length === 0
      ? `<tr><td colspan="${colCount}" class="muted">該当ワークフローがありません</td></tr>`
      : pageSlice
          .map((d) => {
            const sc = studentCourse(d);
            return `<tr>
        <td class="mono">
          <a href="/ui/workflow/${e(d.request_id)}" title="${e(d.request_id)}">${e(displayIdForWorkflow(d.request_id, deps.iss, d.role === "unknown" ? undefined : d.role, d.entries, deps.institutionCodes))}</a>
          ${d.stuck ? '<span title="3日以上停滞" style="margin-left:0.25rem">⚠️</span>' : ""}
          <div class="muted" style="font-size:0.6875rem" title="${e(d.request_id)}">${e(d.request_id.slice(0, 8))}…</div>
        </td>
        <td>
          ${e(sc.name || "—")}
          ${sc.studentId ? `<div class="muted mono" style="font-size:0.6875rem">${e(sc.studentId)}</div>` : ""}
        </td>
        <td style="font-size:0.8125rem">
          ${e(sc.courseId || "—")}
          ${sc.courseName ? `<div class="muted" style="font-size:0.6875rem">${e(sc.courseName)}</div>` : ""}
        </td>
        <td>${e(shortPeer(deps, peerOf.get(d.request_id) ?? null))}</td>
        ${showRoleColumn ? `<td>${roleBadge(d.role)}</td>` : ""}
        <td>${stageBadge(d.stage)}</td>
        <td class="muted" style="font-size:0.8125rem">${nextActionCell(d)}</td>
        <td class="mono" style="font-size:0.8125rem">${e(formatJst(d.last_activity_ts))}<br>${e(elapsedLabel(d.last_activity_ts, now))}</td>
        <td><a href="/ui/workflow/${e(d.request_id)}" class="button button-secondary" style="padding:0.25rem 0.625rem;font-size:0.75rem">詳細 →</a></td>
      </tr>`;
          })
          .join("");

  const content = `
    <h1>ワークフロー</h1>
    <p class="muted">request_id 単位の進捗一覧。全 ${e(all.length)} 件・絞り込み後 ${e(shown.length)} 件${
      totalPages > 1 ? `(${e(pageStart + 1)}〜${e(pageStart + pageSlice.length)} 件目を表示)` : ""
    }。${
      stuckCount > 0
        ? `<span class="error">⚠️ 停滞中 ${e(stuckCount)} 件 — 提携機関への連絡を検討してください</span>`
        : ""
    }</p>

    <form method="GET" action="/ui/workflows" class="flex" style="gap:0.5rem;align-items:center;margin-bottom:0.75rem;flex-wrap:wrap">
      ${filters.stage ? `<input type="hidden" name="stage" value="${e(filters.stage)}">` : ""}
      ${filters.peer ? `<input type="hidden" name="peer" value="${e(filters.peer)}">` : ""}
      ${filters.msg_type ? `<input type="hidden" name="msg_type" value="${e(filters.msg_type)}">` : ""}
      ${filters.direction ? `<input type="hidden" name="direction" value="${e(filters.direction)}">` : ""}
      <input type="search" name="q" value="${e(filters.q ?? "")}" placeholder="トランザクション番号・学生ID・氏名で検索 (例: A-B-0a4d8f12)" style="min-width:20rem;max-width:100%">
      <button type="submit">検索</button>
      ${filters.q ? `<a href="${e(buildWorkflowsHref({ ...filters, q: undefined, page: undefined }))}" class="button button-secondary">クリア</a>` : ""}
    </form>

    <div style="margin-bottom:0.75rem">
      <div class="muted" style="font-size:0.75rem;margin-bottom:0.25rem">段階で絞り込み</div>
      <div class="flex" style="flex-wrap:wrap;gap:0.5rem">${stagePills}</div>
    </div>

    ${msgPillBlocks}

    <div style="margin-bottom:1rem">
      <div class="muted" style="font-size:0.75rem;margin-bottom:0.25rem">相手機関で絞り込み</div>
      <div class="flex" style="flex-wrap:wrap;gap:0.5rem">${peerPills}</div>
    </div>

    ${csvExportShortcut}
    ${csvUploadShortcut}

    <table>
      <thead>
        <tr>
          <th>トランザクション番号</th>
          <th>学生</th>
          <th>科目</th>
          <th>相手機関</th>
          ${showRoleColumn ? "<th>役割</th>" : ""}
          <th>段階</th>
          <th>次のアクション</th>
          <th>最終活動 (JST)</th>
          <th style="width:5rem">詳細</th>
        </tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>
    ${pagerHtml}
  `;

  return layout(content, {
    title: "ワークフロー",
    iss: deps.iss,
    displayName: findInstitutionName(deps.iss, deps.agreementList),
    active: "workflows",
  });
}

// --------------- detail ---------------

export async function renderWorkflowDetail(
  deps: WorkflowPageDeps,
  request_id: string,
  /**
   * Internal path to return to (e.g. the /ui/send-result/<id> page that
   * linked here). Rendered as an extra back link so the operator can get
   * back to the one-shot send-result screen. Caller must validate.
   */
  backTo?: string,
): Promise<string | null> {
  const audit = await deps.audit.readAll();
  if (!audit.some((en) => en.request_id === request_id)) {
    return null;
  }
  const now = Math.floor(Date.now() / 1000);
  const downloadedKeys = deps.downloadLog
    ? await JsonlDownloadLog.downloadedKeys(deps.downloadLog)
    : null;
  const detail = buildWorkflowDetail(request_id, audit, deps.iss, now, downloadedKeys ?? undefined);
  const pendingDl = downloadedKeys ? pendingCsvDownloads(detail.entries, downloadedKeys) : [];
  // Same operational-language override as the list's 次のアクション column:
  // an undownloaded incoming message is the real next task even when the
  // protocol stage is already terminal.
  const pendingDlBlock =
    pendingDl.length > 0
      ? `<div class="alert" style="background:var(--amber-50);color:var(--amber-700)">
          <strong>要CSVダウンロード</strong> 受信した ${pendingDl
            .map((t) => e(MSG_TYPE_LABEL[t]))
            .join("・")} がまだ CSV ダウンロードされていません(学内システムへの取り込み待ち)。
          ${pendingDl
            .map(
              (t) =>
                `<a href="/ui/csv/select?kind=${e(encodeURIComponent(TYPE_TO_CSV_KIND[t] as string))}" style="margin-left:0.5rem">${e(MSG_TYPE_LABEL[t])} CSV をダウンロード →</a>`,
            )
            .join("")}
         </div>`
      : "";

  const partner = partnerName(deps, detail);
  const stuckBlock = detail.stuck
    ? `<div class="alert alert-error" style="display:flex;justify-content:space-between;align-items:center">
        <div>
          <strong>⚠️ 停滞中</strong> 最終活動から ${e(elapsedLabel(detail.last_activity_ts, now))} 経過しています。
          ${
            pendingDl.length > 0
              ? "受信メッセージの CSV ダウンロードが済んでいません。下のリンクからダウンロードして取り込みを進めてください。"
              : detail.action_needed_here
                ? "自校での処理が滞っています。CSV のエクスポート / 送信を進めてください。"
                : `相手機関 (<strong>${e(partner)}</strong>) からの応答がありません。<strong>別途連絡</strong>してください。`
          }
        </div>
       </div>`
    : "";

  const expectedBlock = detail.expected_next
    ? `<div class="alert alert-info">
        <strong>次に期待されるアクション:</strong> ${e(detail.expected_next)}
        ${
          detail.action_needed_here
            ? `<div class="muted" style="margin-top:0.5rem;font-size:0.8125rem">⚙️ 自校で処理が必要です</div>`
            : `<div class="muted" style="margin-top:0.5rem;font-size:0.8125rem">📨 ${e(partner)} からの送信を待っています</div>`
        }
       </div>`
    : detail.stage === "completed"
      ? `<div class="alert alert-success"><strong>全完了</strong> grade_report の交換でワークフローが完結しました。</div>`
      : `<div class="alert" style="background:var(--gray-100);color:var(--gray-700)"><strong>終了</strong> このワークフローは ${e(STAGE_LABEL[detail.stage])} で終了しました。</div>`;

  const timeline = detail.entries
    .map((en, i) => {
      const isLast = i === detail.entries.length - 1;
      const dirIcon =
        en.direction === "outgoing"
          ? '<span style="color:var(--purple-700)">▶</span>'
          : '<span style="color:var(--blue-700)">◀</span>';
      let summary = "";
      switch (en.message.msg_type) {
        case "inquiry_request":
          summary = `${e(en.message.target_course_id)} / ${e(en.message.target_term)} / 修得済: ${
            en.message.prerequisites_completed.length > 0
              ? e(en.message.prerequisites_completed.join(", "))
              : "(なし)"
          }`;
          break;
        case "inquiry_response":
          summary = `ステータス: <strong>${e(en.message.status)}</strong>${en.message.reason ? ` — ${e(en.message.reason)}` : ""}`;
          break;
        case "enrollment_confirmation":
          summary = `${e(en.message.student_shared_id)} / ${e(en.message.target_course_id)} / ${e(en.message.target_term)}`;
          break;
        case "grade_report":
          summary = `素点: <strong>${e(en.message.score)}</strong>`;
          break;
        case "enrollment_cancellation":
          summary = `<strong>取消</strong> — ${e(en.message.reason)}`;
          break;
        default:
          summary = `<code>${e(en.msg_type)}</code>`;
      }

      const localCtx = en.local_context
        ? `<div class="muted" style="font-size:0.75rem;margin-top:0.25rem">local_context: ${e(JSON.stringify(en.local_context))}</div>`
        : "";

      return `<div style="display:grid;grid-template-columns:auto 1fr;gap:1rem;padding:0.75rem 0;${
        isLast ? "" : "border-bottom:1px solid var(--gray-200)"
      }">
        <div style="text-align:center;color:var(--gray-500);font-size:0.75rem">
          <div style="font-size:1.25rem;line-height:1">${dirIcon}</div>
          <div class="mono">${e(formatJst(en.ts))}</div>
        </div>
        <div>
          <div>
            <span class="badge badge-${en.direction}">${e(en.direction)}</span>
            <strong style="margin-left:0.25rem">${e(MSG_TYPE_LABEL[en.msg_type] ?? en.msg_type)}</strong>
            <code style="font-size:0.75rem;margin-left:0.5rem">${e(en.msg_type)}</code>
          </div>
          <div style="margin-top:0.25rem;font-size:0.875rem">${summary}</div>
          ${localCtx}
          <details style="margin-top:0.5rem">
            <summary style="font-size:0.75rem">JWS / payload を表示</summary>
            <pre style="margin-top:0.25rem"><code>${e(JSON.stringify(en.message, null, 2))}</code></pre>
            <pre style="word-break:break-all;white-space:pre-wrap"><code>${e(en.jws)}</code></pre>
          </details>
        </div>
      </div>`;
    })
    .join("");

  const content = `
    <p style="margin-top:0"><a href="/ui/workflows" class="muted" style="font-size:0.875rem">← ワークフロー一覧</a>${
      backTo
        ? `<a href="${e(backTo)}" class="muted" style="font-size:0.875rem;margin-left:1rem">← 送信結果に戻る</a>`
        : ""
    }</p>
    <h1>ワークフロー詳細</h1>

    <div class="card">
      <div class="muted" style="font-size:0.75rem">トランザクション番号</div>
      <div class="mono" style="font-size:1.25rem;font-weight:600" title="${e(request_id)}">${e(displayIdForWorkflow(request_id, deps.iss, detail.role === "unknown" ? undefined : detail.role, detail.entries, deps.institutionCodes))}</div>
      <div class="muted" style="font-size:0.6875rem;font-family:var(--mono,monospace);margin-top:0.25rem" title="${e(request_id)}">request_id (UUID): ${e(request_id)}</div>
      <div style="display:grid;grid-template-columns:repeat(auto-fit, minmax(180px, 1fr));gap:1rem;margin-top:0.75rem">
        <div>
          <div class="muted" style="font-size:0.75rem">役割</div>
          <div>${roleBadge(detail.role)}</div>
        </div>
        <div>
          <div class="muted" style="font-size:0.75rem">段階</div>
          <div>${stageBadge(detail.stage)}${detail.stuck ? ' <span title="停滞中">⚠️</span>' : ""}</div>
        </div>
        <div>
          <div class="muted" style="font-size:0.75rem">提携機関</div>
          <div class="mono" style="font-size:0.8125rem">${e(partner)}</div>
        </div>
        <div>
          <div class="muted" style="font-size:0.75rem">最終活動 (JST)</div>
          <div class="mono" style="font-size:0.8125rem">${e(formatJst(detail.last_activity_ts))}</div>
          <div class="muted" style="font-size:0.75rem">${e(elapsedLabel(detail.last_activity_ts, now))}</div>
        </div>
      </div>
    </div>

    ${stuckBlock}
    ${pendingDlBlock}
    ${expectedBlock}

    <h2>タイムライン (${e(detail.entries.length)} メッセージ)</h2>
    <div class="card">${timeline}</div>
  `;

  return layout(content, {
    title: "ワークフロー詳細",
    iss: deps.iss,
    displayName: findInstitutionName(deps.iss, deps.agreementList),
    active: "workflows",
  });
}

export function renderWorkflowNotFound(deps: WorkflowPageDeps, request_id: string): string {
  const content = `
    <h1>ワークフローが見つかりません</h1>
    <p class="muted">request_id <code>${e(request_id)}</code> に該当する監査ログエントリがありません。</p>
    <p><a href="/ui/workflows" class="button">ワークフロー一覧へ</a></p>
  `;
  return layout(content, {
    title: "ワークフロー not found",
    iss: deps.iss,
    displayName: findInstitutionName(deps.iss, deps.agreementList),
    active: "workflows",
  });
}
