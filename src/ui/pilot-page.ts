import { JsonlDownloadLog } from "../audit/downloads.js";
import type { AuditEntry, JsonlAuditTrail } from "../audit/jsonl.js";
import { type JsonlMetricsLog, logMetricSafe } from "../audit/metrics.js";
import {
  type CourseCandidate,
  type GradePlanItem,
  type GradeSendPlan,
  gradeMessageFor,
  inferCourseCandidates,
  parseMoodleGradeCsv,
  planGradeSend,
  rosterFor,
} from "../csv/adapters/moodle-grades.js";
import { buildMoodleUserRows, serializeMoodleUserCsv } from "../csv/adapters/moodle-user-upload.js";
import {
  type CancelPlanItem,
  cancellationMessageFor,
  parseSisWithdrawalCsv,
  planCancellations,
} from "../csv/adapters/sample-sis-cancellation.js";
import {
  buildEnrollmentsFromSisRows,
  parseSisEnrollmentCsv,
  planEnrollmentSend,
} from "../csv/adapters/sample-sis-enrollment.js";
import { buildSisGradeRows, serializeSisGradeCsv } from "../csv/adapters/sample-sis-grades-out.js";
import { type CsvOutputEncoding, encodeCsv } from "../csv/encoding.js";
import { type ClientTls, sendMessage } from "../gateway/client.js";
import { normalizeSharedId } from "../gateway/config.js";
import type { CourseMap, OfferedCourses } from "../gateway/config.js";
import type { AgreementList, Jwk } from "../keys/agreement-list.js";
import type { Message } from "../messages/index.js";
import { e } from "./escape.js";
import { findInstitutionName, layout } from "./layout.js";
import { displayIdForOutgoing } from "./transaction-id.js";

/**
 * 大学別アダプタの UI(pilot 構成のときだけ有効)。
 *
 * - home(course_map_path + shared_id_domain): サンプル教務システムの
 *   履修者一覧・履修取消一覧の取り込み/成績取り込み CSV のダウンロード
 * - host(offered_courses_path): Moodle 評定エクスポートの取り込み
 *   (**コース確認画面** — 名簿突合による自動推定+候補提示+ガード)
 *   /Moodle user upload CSV のダウンロード
 */
export interface PilotPageDeps {
  iss: string;
  privateJwk: Jwk;
  agreementList: AgreementList;
  audit: JsonlAuditTrail;
  downloadLog: JsonlDownloadLog;
  tls?: ClientTls;
  role?: "home" | "host";
  courseMap?: CourseMap;
  offeredCourses?: OfferedCourses;
  sharedIdDomain?: string;
  domainNormalization: Readonly<Record<string, string>>;
  csvOutputEncoding: CsvOutputEncoding;
  /** iss → short-code map for transaction display IDs (GatewayConfig.institution_codes). */
  institutionCodes?: Readonly<Record<string, string>>;
  /** 論文用メトリクスログ(個人情報なし)。 */
  metricsLog?: JsonlMetricsLog;
  /** GatewayConfig.send_student_name — 受講登録に氏名を含めて送信。 */
  sendStudentName?: boolean;
  /** GatewayConfig.grade_csv_reference_columns — 成績 CSV に参考列も転記。 */
  gradeCsvReferenceColumns?: boolean;
  /** GatewayConfig.shared_id_local_rule — 学籍番号→共通学生ID ローカル部の変換規則。 */
  sharedIdLocalRule?: import("../gateway/config.js").SharedIdLocalRule;
}

export function pilotHomeConfigured(deps: PilotPageDeps): boolean {
  return Boolean(deps.courseMap && deps.sharedIdDomain);
}
export function pilotHostConfigured(deps: PilotPageDeps): boolean {
  return Boolean(deps.offeredCourses);
}

// ---------------- CSV hub section ----------------

/** Section injected at the top of /ui/csv when the pilot config is present. */
export function renderPilotSection(deps: PilotPageDeps): string {
  const blocks: string[] = [];
  if (pilotHomeConfigured(deps)) {
    blocks.push(`
    <div class="card" style="border:1.5px solid var(--blue-300, #93b6e8)">
      <h3 style="margin-top:0">サンプル教務システム形式(実証実験用)</h3>
      <form method="post" action="/ui/pilot/enroll/preview" enctype="multipart/form-data" style="margin-bottom:0.75rem">
        <label style="font-weight:600">受講登録 CSV(サンプル教務システムの履修者一覧)</label><br>
        <input type="file" name="csv" accept=".csv" required>
        <button class="button" type="submit">プレビュー →</button>
        <span class="muted" style="font-size:0.8125rem">宛先・コース・年度はコース対応表から自動で決まります</span>
      </form>
      <form method="post" action="/ui/pilot/cancel/preview" enctype="multipart/form-data" style="margin-bottom:0.75rem;padding-top:0.75rem;border-top:1px solid var(--gray-100)">
        <label style="font-weight:600">受講取消 CSV(サンプル教務システムの履修取消一覧)</label><br>
        <input type="file" name="csv" accept=".csv" required>
        <button class="button button-secondary" type="submit">取消プレビュー →</button>
        <span class="muted" style="font-size:0.8125rem">列は student_no・course_key・reason。reason があれば取消理由になります</span>
      </form>
    </div>`);
  }
  if (pilotHostConfigured(deps)) {
    blocks.push(`
    <div class="card" style="border:1.5px solid var(--blue-300, #93b6e8)">
      <h3 style="margin-top:0">Moodle 形式(実証実験用)</h3>
      <form method="post" action="/ui/pilot/grades/preview" enctype="multipart/form-data" style="margin-bottom:0.75rem">
        <label style="font-weight:600">Moodle 評定エクスポート CSV</label><br>
        <input type="file" name="csv" accept=".csv" required>
        <button class="button" type="submit">コース確認へ →</button>
        <span class="muted" style="font-size:0.8125rem">コースは名簿(受信済み受講登録)との突合で自動推定します</span>
      </form>
    </div>`);
  }
  if (blocks.length === 0) return "";
  return `<div style="margin-bottom:1rem">${blocks.join("\n")}</div>`;
}

// ---------------- send helper ----------------

interface SendOutcome {
  ok: boolean;
  requestId: string;
  recipientIss: string;
  detail: string;
}

/**
 * 送信失敗のサーバ応答を、事務担当者が読める日本語に変換する。
 * サーバは error コード+日本語 hint を返すので、それを整形して使い、
 * 未知の応答だけ生のまま出す(生 JSON や [object Object] を画面に
 * 出さない)。
 */
export function describeSendFailure(status: number, body: unknown): string {
  let data: Record<string, unknown> | null = null;
  if (typeof body === "string") {
    try {
      data = JSON.parse(body) as Record<string, unknown>;
    } catch {
      return `送信できませんでした(HTTP ${status}): ${body}`;
    }
  } else if (body && typeof body === "object") {
    data = body as Record<string, unknown>;
  }
  if (!data) return `送信できませんでした(HTTP ${status})`;

  const LABELS: Record<string, string> = {
    course_not_offered: "相手大学が開講していないコース",
    aud_mismatch: "宛先(aud)の不一致",
    msg_type_disabled: "相手 Gateway で無効なメッセージ種別",
    duplicate_message: "同じメッセージを送信済み",
    duplicate_enrollment: "同一の学生・コース・年度の受講登録が送信済み",
    no_matching_outgoing: "相手に対応する受講登録がない",
    invalid_state_transition: "ワークフローの状態と矛盾する送信",
  };
  const code = typeof data.error === "string" ? data.error : "";
  const label = LABELS[code];
  const hint = typeof data.hint === "string" ? data.hint : "";
  const context = [
    typeof data.target_course_id === "string" ? `コース: ${data.target_course_id}` : "",
    typeof data.target_term === "string" ? `年度: ${data.target_term}` : "",
  ]
    .filter(Boolean)
    .join("・");
  if (label) {
    return `${label}${context ? `(${context})` : ""}${hint ? ` — ${hint}` : ""}`;
  }
  return `送信できませんでした(HTTP ${status}): ${hint || code || JSON.stringify(data)}`;
}

async function sendOne(
  deps: PilotPageDeps,
  message: Message,
  localContext: Record<string, string>,
  recipientIss: string,
): Promise<SendOutcome> {
  const courseInfo =
    "target_course_id" in message
      ? { course1: message.target_course_id, term: message.target_term }
      : {};
  try {
    const result = await sendMessage(message, recipientIss, {
      agreementList: deps.agreementList,
      privateJwk: deps.privateJwk,
      tls: deps.tls,
    });
    if (result.status >= 200 && result.status < 300) {
      await deps.audit.append({
        ts: Math.floor(Date.now() / 1000),
        direction: "outgoing",
        iss: message.iss,
        request_id: message.request_id,
        msg_type: message.msg_type,
        message,
        jws: result.jws,
        local_context: localContext,
        recipient_iss: recipientIss,
      });
      await logMetricSafe(deps.metricsLog, {
        gw: deps.iss,
        role: deps.role,
        event: "message_sent",
        msg_type: message.msg_type,
        request_id: message.request_id,
        peer: recipientIss,
        ...courseInfo,
      });
      return { ok: true, requestId: message.request_id, recipientIss, detail: "送信済み" };
    }
    await logMetricSafe(deps.metricsLog, {
      gw: deps.iss,
      role: deps.role,
      event: "send_failed",
      msg_type: message.msg_type,
      request_id: message.request_id,
      peer: recipientIss,
      status: result.status,
      error: extractErrorCode(result.body),
      ...courseInfo,
    });
    return {
      ok: false,
      requestId: message.request_id,
      recipientIss,
      detail: describeSendFailure(result.status, result.body),
    };
  } catch (err) {
    await logMetricSafe(deps.metricsLog, {
      gw: deps.iss,
      role: deps.role,
      event: "send_failed",
      msg_type: message.msg_type,
      request_id: message.request_id,
      peer: recipientIss,
      error: "network_error",
      ...courseInfo,
    });
    return {
      ok: false,
      requestId: message.request_id,
      recipientIss,
      detail: `送信できませんでした(通信エラー): ${(err as Error).message}`,
    };
  }
}

/** サーバ応答からエラーコードだけを取り出す(メトリクス用・個人情報なし)。 */
function extractErrorCode(body: unknown): string {
  let data: unknown = body;
  if (typeof body === "string") {
    try {
      data = JSON.parse(body);
    } catch {
      return "http_error";
    }
  }
  if (data && typeof data === "object" && typeof (data as { error?: unknown }).error === "string") {
    return (data as { error: string }).error;
  }
  return "http_error";
}

/**
 * トランザクション列: 送信できた行はワークフロー詳細へリンクする。
 * この結果画面は一度きりだが、ワークフロー側でいつでも追跡できる。
 */
function txCell(deps: PilotPageDeps, o: SendOutcome, resultUrl?: string): string {
  if (!o.ok) return `<td class="muted">—</td>`;
  const label = displayIdForOutgoing(
    o.requestId,
    deps.iss,
    o.recipientIss,
    deps.role,
    deps.institutionCodes,
  );
  // ?from= を付けると、ワークフロー詳細に「← 送信結果に戻る」が出る
  const href = `/ui/workflow/${o.requestId}${resultUrl ? `?from=${encodeURIComponent(resultUrl)}` : ""}`;
  return `<td class="mono"><a href="${e(href)}" title="${e(o.requestId)}">${e(label)}</a></td>`;
}

function workflowCta(
  deps: PilotPageDeps,
  sentCount: number,
  override?: { stage: string; label: string },
): string {
  if (sentCount === 0) return "";
  const stage = override?.stage ?? (deps.role === "host" ? "completed" : "grade_pending");
  const label = override?.label ?? (deps.role === "host" ? "全完了" : "成績通知待ち");
  return `<p style="margin-top:1rem"><a class="button" href="/ui/workflows?stage=${stage}">ワークフローで確認(${label})→</a>
  <span class="muted" style="font-size:0.8125rem">送信した各件はワークフロー一覧・監査ログからいつでも追跡できます</span></p>`;
}

function page(deps: PilotPageDeps, title: string, content: string): string {
  return layout(`<h1>${e(title)}</h1>${content}`, {
    title,
    iss: deps.iss,
    displayName: findInstitutionName(deps.iss, deps.agreementList),
    active: "csv",
  });
}

function backLink(): string {
  return `<p><a href="/ui/csv" class="muted">← CSV 入出力へ戻る</a></p>`;
}

// ---------------- home: enrollment ----------------

/** 受講登録プレビューの 1 ページあたりの行数(クライアント側ページング)。 */
const ENROLL_PREVIEW_PAGE_SIZE = 50;

export async function renderEnrollPreview(deps: PilotPageDeps, csvText: string): Promise<string> {
  if (!deps.courseMap || !deps.sharedIdDomain) {
    return page(
      deps,
      "受講登録の取り込み",
      `<div class="alert alert-error">コース対応表が未設定です</div>${backLink()}`,
    );
  }
  const { rows, errors: parseErrors } = parseSisEnrollmentCsv(csvText);
  const { built, errors: mapErrors } = buildEnrollmentsFromSisRows(rows, {
    iss: deps.iss,
    sharedIdDomain: deps.sharedIdDomain,
    courseMap: deps.courseMap,
    sendStudentName: deps.sendStudentName,
    sharedIdLocalRule: deps.sharedIdLocalRule,
  });
  // 送信済み(取消されていない同一 学生×コース×年度×宛先)は
  // スキップとして明示する — 同じ CSV の再アップロードが安全になる。
  const plan = planEnrollmentSend(built, await deps.audit.readAll());
  const sendCount = plan.filter((b) => b.kind === "send").length;
  const dupCount = plan.length - sendCount;
  const errors = [...parseErrors, ...mapErrors];
  const errorBlock =
    errors.length > 0
      ? `<div class="alert alert-error"><strong>スキップ ${errors.length} 件</strong><ul>${errors
          .map((er) => `<li>${er.line} 行目: ${e(er.message)}</li>`)
          .join("")}</ul></div>`
      : "";
  // 省略なしで全行を描画する(コース別の割当を画面で検証できるように)。
  // 50 件超は下のインライン script が 50 件ずつのページングに切り替える —
  // この画面は POST 描画で URL 遷移すると確認状態を失うため、ページ送りは
  // クライアント側で行う。JS 無効時は全件表示のまま(機能的に等価)。
  const withName = Boolean(deps.sendStudentName);
  const nameHead = withName ? "<th>氏名(送信されます)</th>" : "";
  const stateCell = (b: (typeof plan)[number]): string => {
    if (b.kind === "send") return `<td><span class="badge badge-success">送信</span></td>`;
    const label = b.priorRequestId
      ? displayIdForOutgoing(
          b.priorRequestId,
          deps.iss,
          b.message.aud,
          deps.role,
          deps.institutionCodes,
        )
      : "";
    return `<td><span class="badge">送信済みスキップ</span>${b.priorRequestId ? ` <a href="/ui/workflow/${e(b.priorRequestId)}" class="mono" title="${e(b.priorRequestId)}" target="_blank" rel="noopener">${e(label)} ↗</a>` : ""}</td>`;
  };
  const bodyRows = plan
    .map(
      (b) =>
        `<tr class="enroll-preview-row">${stateCell(b)}<td class="mono">${e(b.local_context.学生ID)}</td>${withName ? `<td>${e(b.message.student_display_name ?? "—")}</td>` : ""}<td class="mono">${e(b.message.student_shared_id)}</td><td>${e(b.message.target_course_id)}</td><td>${e(b.message.target_term)}</td><td class="mono truncate">${e(b.message.aud)}</td></tr>`,
    )
    .join("");
  const nameNote = withName
    ? "氏名連携が有効なため、学生氏名も相手大学へ送信されます (send_student_name)"
    : "氏名は送信されません(共通学生ID・コース・年度のみ)";
  const pager =
    built.length > ENROLL_PREVIEW_PAGE_SIZE
      ? `<div id="enroll-preview-pager" class="flex" style="gap:0.5rem;align-items:center;margin-top:0.5rem;display:none">
      <button type="button" class="button button-secondary" id="enroll-prev">← 前の${ENROLL_PREVIEW_PAGE_SIZE}件</button>
      <span class="muted" style="font-size:0.8125rem" id="enroll-page-label"></span>
      <button type="button" class="button button-secondary" id="enroll-next">次の${ENROLL_PREVIEW_PAGE_SIZE}件 →</button>
    </div>
    <script>
    (() => {
      const SIZE = ${ENROLL_PREVIEW_PAGE_SIZE};
      const rows = Array.from(document.querySelectorAll("tr.enroll-preview-row"));
      const pager = document.getElementById("enroll-preview-pager");
      const label = document.getElementById("enroll-page-label");
      const prev = document.getElementById("enroll-prev");
      const next = document.getElementById("enroll-next");
      if (!pager || rows.length <= SIZE) return;
      let page = 0;
      const pages = Math.ceil(rows.length / SIZE);
      const render = () => {
        const start = page * SIZE;
        rows.forEach((r, i) => { r.style.display = i >= start && i < start + SIZE ? "" : "none"; });
        label.textContent = (start + 1) + "〜" + Math.min(start + SIZE, rows.length) + " / " + rows.length + " 件";
        prev.disabled = page === 0;
        next.disabled = page >= pages - 1;
      };
      prev.addEventListener("click", () => { if (page > 0) { page--; render(); } });
      next.addEventListener("click", () => { if (page < pages - 1) { page++; render(); } });
      pager.style.display = "flex";
      render();
    })();
    </script>`
      : "";
  return page(
    deps,
    "受講登録の取り込み — プレビュー",
    `${errorBlock}
    <p>送信 <strong>${e(sendCount)}</strong> 件${dupCount > 0 ? ` / 送信済みスキップ <strong>${e(dupCount)}</strong> 件(既に登録済みのため再送されません)` : ""}(コース対応表から宛先・コース・年度を導出済み)。${nameNote}</p>
    <table><thead><tr><th></th><th>学籍番号</th>${nameHead}<th>共通学生ID(ePPN)</th><th>コース(course1)</th><th>年度</th><th>宛先</th></tr></thead>
    <tbody>${bodyRows}</tbody></table>
    ${pager}
    <form method="post" action="/ui/pilot/enroll/send" style="margin-top:1rem">
      <input type="hidden" name="csv" value="${e(csvText)}">
      <button class="button" type="submit" ${sendCount === 0 ? "disabled" : ""}>この内容で送信する</button>
    </form>
    ${backLink()}`,
  );
}

/** 取消計画の行バッジ。 */
function cancelKindBadge(kind: CancelPlanItem["kind"]): string {
  switch (kind) {
    case "cancel":
      return `<span class="badge badge-success">取消送信</span>`;
    case "already_cancelled":
      return `<span class="badge">取消済みスキップ</span>`;
    case "completed":
      return `<span class="badge badge-error">成績確定済み(取消不可)</span>`;
    case "no_enrollment":
      return `<span class="badge badge-error">受講登録なし</span>`;
    default:
      return `<span class="badge badge-error">対応表なし</span>`;
  }
}

function cancelPlanTable(plan: CancelPlanItem[]): string {
  const rows = plan
    .map(
      (item) =>
        `<tr><td>${cancelKindBadge(item.kind)}</td><td class="mono">${e(item.studentNo)}</td><td>${e(item.course1 ?? "—")}(${e(item.term ?? "—")})</td><td>${e(item.reason)}</td></tr>`,
    )
    .join("");
  return `<table><thead><tr><th></th><th>学籍番号</th><th>コース(年度)</th><th>理由</th></tr></thead><tbody>${rows}</tbody></table>`;
}

export async function renderCancelPreview(deps: PilotPageDeps, csvText: string): Promise<string> {
  if (!deps.courseMap || !deps.sharedIdDomain) {
    return page(
      deps,
      "受講取消の取り込み",
      `<div class="alert alert-error">コース対応表が未設定です</div>${backLink()}`,
    );
  }
  const { rows, errors } = parseSisWithdrawalCsv(csvText);
  const entries = await deps.audit.readAll();
  const plan = planCancellations(rows, entries, {
    iss: deps.iss,
    sharedIdDomain: deps.sharedIdDomain,
    courseMap: deps.courseMap,
    sharedIdLocalRule: deps.sharedIdLocalRule,
  });
  const sendable = plan.filter((i) => i.kind === "cancel").length;
  const errBlock =
    errors.length > 0
      ? `<div class="alert alert-error"><strong>読み取れない行 ${errors.length} 件</strong><ul>${errors
          .map((er) => `<li>${er.line} 行目: ${e(er.message)}</li>`)
          .join("")}</ul></div>`
      : "";
  return page(
    deps,
    "受講取消の取り込み — プレビュー",
    `${errBlock}
    <p>取消送信 <strong>${e(sendable)}</strong> 件 / 読み取り ${e(plan.length)} 件。
    取消できるのは受講登録済みで成績が未確定のものだけです(成績確定済み・
    受講登録なしの行は送信されません)。</p>
    ${cancelPlanTable(plan)}
    <form method="post" action="/ui/pilot/cancel/send" style="margin-top:1rem">
      <input type="hidden" name="csv" value="${e(csvText)}">
      <button class="button" type="submit" ${sendable === 0 ? "disabled" : ""}>この内容で取消を送信する</button>
    </form>
    ${backLink()}`,
  );
}

export async function executeCancelSend(
  deps: PilotPageDeps,
  csvText: string,
  resultUrl?: string,
): Promise<string> {
  if (!deps.courseMap || !deps.sharedIdDomain) {
    return page(
      deps,
      "受講取消の送信",
      `<div class="alert alert-error">コース対応表が未設定です</div>${backLink()}`,
    );
  }
  const { rows } = parseSisWithdrawalCsv(csvText);
  const entries = await deps.audit.readAll();
  const plan = planCancellations(rows, entries, {
    iss: deps.iss,
    sharedIdDomain: deps.sharedIdDomain,
    courseMap: deps.courseMap,
    sharedIdLocalRule: deps.sharedIdLocalRule,
  });
  const outcomes: (SendOutcome & { who: string })[] = [];
  for (const item of plan) {
    if (item.kind !== "cancel") continue;
    const message = cancellationMessageFor(item, deps.iss);
    outcomes.push({
      who: item.studentNo,
      ...(await sendOne(deps, message, { 学生ID: item.studentNo }, message.aud)),
    });
  }
  const ok = outcomes.filter((o) => o.ok).length;
  const failed = outcomes.length - ok;
  const kindOf = (k: string): number => plan.filter((i) => i.kind === k).length;
  await logMetricSafe(deps.metricsLog, {
    gw: deps.iss,
    role: deps.role,
    event: "csv_plan",
    plan_kind: "cancel",
    counts: {
      cancel: kindOf("cancel"),
      already_cancelled: kindOf("already_cancelled"),
      completed_blocked: kindOf("completed"),
      no_enrollment: kindOf("no_enrollment"),
      unmapped: kindOf("unmapped"),
      sent: ok,
      failed,
    },
  });
  const rowsHtml = outcomes
    .map(
      (o) =>
        `<tr><td><span class="badge badge-${o.ok ? "success" : "error"}">${o.ok ? "ok" : "fail"}</span></td><td class="mono">${e(o.who)}</td>${txCell(deps, o, resultUrl)}<td class="mono">${e(o.detail)}</td></tr>`,
    )
    .join("");
  return page(
    deps,
    "受講取消の送信結果",
    `<div class="alert alert-${failed > 0 ? "error" : "success"}">取消送信 ${e(ok)} 件 / 失敗 ${e(failed)} 件</div>
    <table><thead><tr><th></th><th>学籍番号</th><th>トランザクション</th><th>詳細</th></tr></thead><tbody>${rowsHtml}</tbody></table>
    ${workflowCta(deps, ok, { stage: "cancelled", label: "取消済" })}
    ${backLink()}`,
  );
}

export async function executeEnrollSend(
  deps: PilotPageDeps,
  csvText: string,
  resultUrl?: string,
): Promise<string> {
  if (!deps.courseMap || !deps.sharedIdDomain) {
    return page(
      deps,
      "受講登録の送信",
      `<div class="alert alert-error">コース対応表が未設定です</div>${backLink()}`,
    );
  }
  const { rows } = parseSisEnrollmentCsv(csvText);
  const { built } = buildEnrollmentsFromSisRows(rows, {
    iss: deps.iss,
    sharedIdDomain: deps.sharedIdDomain,
    courseMap: deps.courseMap,
    sendStudentName: deps.sendStudentName,
    sharedIdLocalRule: deps.sharedIdLocalRule,
  });
  // 送信済み重複はスキップ(取消済みは再登録として送信される)。
  const plan = planEnrollmentSend(built, await deps.audit.readAll());
  const duplicates = plan.filter((b) => b.kind === "duplicate");
  const outcomes: (SendOutcome & { who: string })[] = [];
  for (const b of plan) {
    if (b.kind !== "send") continue;
    outcomes.push({
      who: b.message.student_shared_id,
      ...(await sendOne(deps, b.message, b.local_context, b.message.aud)),
    });
  }
  const ok = outcomes.filter((o) => o.ok).length;
  const failed = outcomes.length - ok;
  await logMetricSafe(deps.metricsLog, {
    gw: deps.iss,
    role: deps.role,
    event: "csv_plan",
    plan_kind: "enroll",
    counts: {
      rows: rows.length,
      unmapped: rows.length - built.length,
      duplicate: duplicates.length,
      sent: ok,
      failed,
    },
  });
  const rowsHtml = outcomes
    .map(
      (o) =>
        `<tr><td><span class="badge badge-${o.ok ? "success" : "error"}">${o.ok ? "ok" : "fail"}</span></td><td class="mono">${e(o.who)}</td>${txCell(deps, o, resultUrl)}<td class="mono">${e(o.detail)}</td></tr>`,
    )
    .join("");
  return page(
    deps,
    "受講登録の送信結果",
    `<div class="alert alert-${failed > 0 ? "error" : "success"}">送信 ${e(ok)} 件 / 失敗 ${e(failed)} 件${duplicates.length > 0 ? ` / 送信済みスキップ ${e(duplicates.length)} 件` : ""}</div>
    <table><thead><tr><th></th><th>共通学生ID</th><th>トランザクション</th><th>詳細</th></tr></thead><tbody>${rowsHtml}</tbody></table>
    ${workflowCta(deps, ok)}
    ${backLink()}`,
  );
}

// ---------------- host: grades (コース確認画面) ----------------

function planSummaryHtml(plan: GradeSendPlan): string {
  const count = (k: string): number => plan.items.filter((i) => i.kind === k).length;
  const sendCount = count("send");
  const ungraded = plan.rosterMissing.filter((r) => r.ungradedInCsv);
  const absent = plan.rosterMissing.filter((r) => !r.ungradedInCsv);
  const missingLines = [
    ungraded.length > 0
      ? `⚠ 未採点のため今回送信されない学生 ${ungraded.length} 名: ${ungraded
          .map((r) => e(r.sharedId))
          .join("、")}`
      : "",
    absent.length > 0
      ? `⚠ 名簿にいるが成績が CSV に無い学生 ${absent.length} 名: ${absent
          .map((r) => e(r.sharedId))
          .join("、")}`
      : "",
  ].filter(Boolean);
  const warnMissing =
    missingLines.length > 0
      ? `<div class="alert" style="background:var(--amber-50);color:var(--amber-700)">${missingLines.join("<br>")}
        <br><span style="font-size:0.8125rem">対応: 採点完了後に Moodle から評定を再エクスポートし、同じ手順で取り込めば、送信済みの学生は自動でスキップされ残りだけ送信されます。該当学生は <a href="/ui/workflows?stage=grade_to_send">ワークフロー一覧(成績通知準備)</a> に残ります。</span></div>`
      : "";
  return `
    <ul>
      <li>送信: <strong>${e(sendCount)}</strong> 件</li>
      <li>名簿外スキップ(本学の学生等): ${e(count("out_of_roster"))} 件</li>
      <li>送信済みスキップ: ${e(count("duplicate"))} 件</li>
      <li>取消済みスキップ: ${e(count("cancelled"))} 件</li>
      <li>未採点スキップ: ${e(plan.skippedUngraded)} 件</li>
    </ul>${warnMissing}`;
}

export async function renderGradesPreview(
  deps: PilotPageDeps,
  csvText: string,
  selected?: { course1: string; term: string },
): Promise<string> {
  const offered = deps.offeredCourses ?? [];
  const parsed = parseMoodleGradeCsv(csvText);
  const parseErrBlock =
    parsed.errors.length > 0
      ? `<div class="alert alert-error"><strong>読み取れない行 ${parsed.errors.length} 件</strong><ul>${parsed.errors
          .map((er) => `<li>${er.line} 行目: ${e(er.message)}</li>`)
          .join("")}</ul></div>`
      : "";
  const entries = await deps.audit.readAll();
  const sharedIds = parsed.rows.map((r) =>
    normalizeSharedId(r.email, deps.domainNormalization, deps.sharedIdLocalRule),
  );
  const candidates: CourseCandidate[] = inferCourseCandidates(sharedIds, entries, offered);

  // 選択の決定: 明示指定 > 一意な推定。同率トップや候補なしは選択を要求。
  let chosen = selected;
  let inferredNote = "";
  if (!chosen && candidates.length > 0) {
    const top = candidates[0];
    const second = candidates[1];
    if (top && (!second || top.matched > second.matched)) {
      chosen = { course1: top.course1, term: top.term };
      inferredNote = `<div class="alert alert-info">コース自動推定: <strong>${e(top.course1)}</strong> (${e(top.term)}) — 名簿一致 ${e(top.matched)}/${e(top.rosterSize)}</div>`;
    }
  }

  // 全開講コースの名簿突合をドロップダウンに出す — 「他のコースを選ぶと
  // どうなるか」(一致 0 か、名簿自体が無いか)が選ぶ前に見えるように。
  // 並びは 名簿一致の多い順 → 名簿の大きい順 → コース名。
  const fileSet = new Set(sharedIds);
  // 名簿の内訳表示用: 成績送信済み・取消済みの request_id 集合。
  // 母数(名簿)は全受講登録 — 推定の安定性のため完了者も含める —
  // が、内訳を添えて「母数に完了者が入っている」ことを見せる。
  const gradeSentIds = new Set(
    entries
      .filter((en) => en.direction === "outgoing" && en.msg_type === "grade_report")
      .map((en) => en.request_id),
  );
  const cancelledIds = new Set(
    entries.filter((en) => en.msg_type === "enrollment_cancellation").map((en) => en.request_id),
  );
  const enriched = (offered as { course1: string; term: string }[]).map((o) => {
    const roster = rosterFor(entries, o.course1, o.term);
    const matched = roster.filter((r) => fileSet.has(r.sharedId)).length;
    const done = roster.filter((r) => gradeSentIds.has(r.requestId)).length;
    const cancelled = roster.filter((r) => cancelledIds.has(r.requestId)).length;
    return { ...o, matched, rosterSize: roster.length, done, cancelled };
  });
  enriched.sort(
    (a, b) =>
      b.matched - a.matched ||
      b.rosterSize - a.rosterSize ||
      a.course1.localeCompare(b.course1, "ja"),
  );
  const optionsHtml = enriched
    .map((o) => {
      const parts = [
        o.done > 0 ? `成績送信済み ${o.done}` : "",
        o.cancelled > 0 ? `取消済み ${o.cancelled}` : "",
      ].filter(Boolean);
      const breakdown = parts.length > 0 ? `(うち${parts.join("・")})` : "";
      const info =
        o.rosterSize > 0 ? ` — 名簿一致 ${o.matched}/${o.rosterSize}${breakdown}` : "(名簿なし)";
      const sel =
        chosen && chosen.course1 === o.course1 && chosen.term === o.term ? "selected" : "";
      return `<option value="${e(`${o.course1} ${o.term}`)}" ${sel}>${e(`${o.course1}(${o.term})${info}`)}</option>`;
    })
    .join("");
  const placeholder = chosen
    ? ""
    : `<option value="" selected disabled>コースを選択してください…</option>`;

  let planBlock = "";
  if (chosen) {
    const plan = planGradeSend(parsed, chosen.course1, chosen.term, entries, {
      domainNormalization: deps.domainNormalization,
      sharedIdLocalRule: deps.sharedIdLocalRule,
    });
    const sendable = plan.items.some((i) => i.kind === "send");
    planBlock = `
      <h2>送信計画 — ${e(chosen.course1)}(${e(chosen.term)})</h2>
      ${planSummaryHtml(plan)}
      ${planItemsTable(deps, plan, chosen)}
      <form method="post" action="/ui/pilot/grades/send">
        <input type="hidden" name="csv" value="${e(csvText)}">
        <input type="hidden" name="course1" value="${e(chosen.course1)}">
        <input type="hidden" name="term" value="${e(chosen.term)}">
        <input type="hidden" name="inferred_course1" value="${e(inferredNote ? chosen.course1 : (candidates[0]?.course1 ?? ""))}">
        <input type="hidden" name="matched" value="${e(String(candidates.find((c) => c.course1 === chosen.course1 && c.term === chosen.term)?.matched ?? 0))}">
        <input type="hidden" name="roster_size" value="${e(String(candidates.find((c) => c.course1 === chosen.course1 && c.term === chosen.term)?.rosterSize ?? 0))}">
        <button class="button" type="submit" ${sendable ? "" : "disabled"}>この内容で送信する</button>
      </form>`;
  } else if (candidates.length > 1) {
    planBlock = `<div class="alert" style="background:var(--amber-50);color:var(--amber-700)">受講者構成が同一のため、コースを一意に推定できません。上のプルダウンから選択してください。</div>`;
  } else {
    planBlock = `<div class="alert" style="background:var(--amber-50);color:var(--amber-700)">名簿と一致する開講コースがありません。上のプルダウンからコースを選択してください。</div>`;
  }

  return page(
    deps,
    "成績の取り込み — コース確認",
    `${parseErrBlock}
    <p>読み取り ${e(parsed.rows.length)} 件(未採点スキップ ${e(parsed.skippedUngraded)} 件)</p>
    <h2>対象コース(開講コース一覧より)</h2>
    <form method="post" action="/ui/pilot/grades/preview">
      <input type="hidden" name="csv" value="${e(csvText)}">
      ${
        optionsHtml
          ? `<select name="course" onchange="this.form.submit()" style="max-width:100%">${placeholder}${optionsHtml}</select>
      <p class="muted" style="font-size:0.8125rem;margin-top:0.375rem">名簿一致 = 成績ファイル内の学生と、受信済み受講登録(名簿)との一致人数。母数はそのコースの全受講登録で、成績送信済み・取消済みの学生も含みます(内訳はカッコ内)。通常は一致が最も多いコースが対象です。別のコースを選ぶと下の送信計画を再計算します。</p>`
          : '<p class="muted">開講コース一覧が空です</p>'
      }
    </form>
    ${inferredNote}
    ${planBlock}
    ${backLink()}`,
  );
}

/**
 * 送信計画の明細 — CSV の行順のまま、行ごとに「何がどう送られるか /
 * なぜスキップか」を出す。GW 間に流れるのは 共通学生ID と素点
 * (+コース・年度)のみで、氏名は流れないことをここで見せる。
 */
function planItemsTable(
  deps: PilotPageDeps,
  plan: GradeSendPlan,
  chosen: { course1: string; term: string },
): string {
  if (plan.items.length === 0) return "";
  const badge = (kind: string): string => {
    switch (kind) {
      case "send":
        return `<span class="badge badge-success">送信</span>`;
      case "duplicate":
        return `<span class="badge">送信済みスキップ</span>`;
      case "cancelled":
        return `<span class="badge badge-error">取消済スキップ</span>`;
      default:
        return `<span class="badge">名簿外スキップ</span>`;
    }
  };
  const tx = (item: GradePlanItem): string => {
    if (!item.requestId) return `<td class="muted">—</td>`;
    const label = item.homeIss
      ? displayIdForOutgoing(
          item.requestId,
          deps.iss,
          item.homeIss,
          deps.role,
          deps.institutionCodes,
        )
      : item.requestId.replace(/-/g, "").slice(0, 8);
    // このコース確認画面は POST 描画で遷移すると戻れないため、
    // ワークフロー詳細は新しいタブで開く(確認状態を失わない)。
    return `<td class="mono"><a href="/ui/workflow/${e(item.requestId)}" title="${e(item.requestId)}" target="_blank" rel="noopener">${e(label)} ↗</a></td>`;
  };
  const rows = plan.items
    .map(
      (item) =>
        `<tr><td>${badge(item.kind)}</td><td class="mono">${e(item.sharedId)}</td><td class="mono">${e(item.score)}</td>${tx(item)}</tr>`,
    )
    .join("");
  return `
    <table><thead><tr><th></th><th>共通学生ID</th><th>素点</th><th>トランザクション</th></tr></thead>
    <tbody>${rows}</tbody></table>
    <p class="muted" style="font-size:0.8125rem">Gateway 間で送信されるのは 共通学生ID・素点(+コース「${e(chosen.course1)}」・年度「${e(chosen.term)}」)のみ。氏名は送信されません。</p>`;
}

export async function executeGradesSend(
  deps: PilotPageDeps,
  csvText: string,
  course1: string,
  term: string,
  resultUrl?: string,
  /** コース確認画面から引き継いだ自動推定の情報(メトリクス用)。 */
  confirmMeta?: { inferredCourse1?: string; matched?: number; rosterSize?: number },
): Promise<string> {
  const offered = deps.offeredCourses ?? [];
  if (!offered.some((o) => o.course1 === course1 && o.term === term)) {
    return page(
      deps,
      "成績の送信",
      `<div class="alert alert-error">${e(course1)}(${e(term)})は開講コース一覧にありません</div>${backLink()}`,
    );
  }
  const parsed = parseMoodleGradeCsv(csvText);
  const entries = await deps.audit.readAll();
  const plan = planGradeSend(parsed, course1, term, entries, {
    domainNormalization: deps.domainNormalization,
    sharedIdLocalRule: deps.sharedIdLocalRule,
  });
  const outcomes: (SendOutcome & { who: string })[] = [];
  for (const item of plan.items) {
    if (item.kind !== "send") continue;
    const message = gradeMessageFor(item, course1, term, deps.iss);
    outcomes.push({
      who: item.sharedId,
      ...(await sendOne(deps, message, { 学生ID: item.sharedId.split("@")[0] ?? "" }, message.aud)),
    });
  }
  const ok = outcomes.filter((o) => o.ok).length;
  const failed = outcomes.length - ok;
  const countOf = (k: string): number => plan.items.filter((i) => i.kind === k).length;
  await logMetricSafe(deps.metricsLog, {
    gw: deps.iss,
    role: deps.role,
    event: "course_confirm",
    chosen_course1: course1,
    inferred_course1: confirmMeta?.inferredCourse1 || undefined,
    auto: confirmMeta?.inferredCourse1 ? confirmMeta.inferredCourse1 === course1 : undefined,
    matched: confirmMeta?.matched,
    roster_size: confirmMeta?.rosterSize,
    term,
  });
  await logMetricSafe(deps.metricsLog, {
    gw: deps.iss,
    role: deps.role,
    event: "csv_plan",
    plan_kind: "grades",
    course1,
    term,
    counts: {
      send: countOf("send"),
      duplicate: countOf("duplicate"),
      cancelled: countOf("cancelled"),
      out_of_roster: countOf("out_of_roster"),
      ungraded: plan.skippedUngraded,
      roster_missing: plan.rosterMissing.length,
      sent: ok,
      failed,
    },
  });
  const rowsHtml = outcomes
    .map(
      (o) =>
        `<tr><td><span class="badge badge-${o.ok ? "success" : "error"}">${o.ok ? "ok" : "fail"}</span></td><td class="mono">${e(o.who)}</td>${txCell(deps, o, resultUrl)}<td class="mono">${e(o.detail)}</td></tr>`,
    )
    .join("");
  return page(
    deps,
    "成績の送信結果",
    `<div class="alert alert-${failed > 0 ? "error" : "success"}">送信 ${e(ok)} 件 / 失敗 ${e(failed)} 件 — ${e(course1)}(${e(term)})</div>
    ${planSummaryHtml(plan)}
    <table><thead><tr><th></th><th>共通学生ID</th><th>トランザクション</th><th>詳細</th></tr></thead><tbody>${rowsHtml}</tbody></table>
    ${workflowCta(deps, ok)}
    ${backLink()}`,
  );
}

// ---------------- exports (with download-log recording) ----------------

export async function exportMoodleUsers(
  deps: PilotPageDeps,
  /**
   * 既定(未指定)= 未ダウンロード分のみ。集合を渡すと、その request_id
   * だけを出力する(選択画面からの選択/絞り込みダウンロード用)。
   */
  selection?: ReadonlySet<string>,
): Promise<{ body: Buffer; filename: string }> {
  const entries = await deps.audit.readAll();
  const downloaded = await JsonlDownloadLog.downloadedKeys(deps.downloadLog);
  let targets = entries.filter(
    (en: AuditEntry) => en.direction === "incoming" && en.msg_type === "enrollment_confirmation",
  );
  targets = selection
    ? targets.filter((en) => selection.has(en.request_id))
    : targets.filter((en) => !downloaded.has(JsonlDownloadLog.keyOf(en.request_id, en.msg_type)));
  const only = new Set(targets.map((en) => en.request_id));
  const rows = buildMoodleUserRows(
    entries,
    {
      institutionNameOf: (iss) =>
        deps.agreementList.members.find((m) => m.iss === iss)?.name ?? iss,
    },
    only,
  );
  const csv = serializeMoodleUserCsv(rows);
  const now = Math.floor(Date.now() / 1000);
  for (const en of targets) {
    await deps.downloadLog.append({
      ts: now,
      request_id: en.request_id,
      msg_type: en.msg_type,
      kind: "moodle-users",
    });
  }
  await logMetricSafe(deps.metricsLog, {
    gw: deps.iss,
    role: deps.role,
    event: "university_export",
    plan_kind: "moodle-users",
    rows: rows.length,
  });
  return { body: encodeCsv(csv, deps.csvOutputEncoding), filename: "moodle-user-upload.csv" };
}

export async function exportSisGrades(
  deps: PilotPageDeps,
  /**
   * 既定(未指定)= 未ダウンロード分のみ。集合を渡すと、その request_id
   * だけを出力する(選択画面からの選択/絞り込みダウンロード用)。
   */
  selection?: ReadonlySet<string>,
): Promise<{ body: Buffer; filename: string; unmappedCourses: string[] }> {
  const entries = await deps.audit.readAll();
  const downloaded = await JsonlDownloadLog.downloadedKeys(deps.downloadLog);
  let targets = entries.filter(
    (en: AuditEntry) => en.direction === "incoming" && en.msg_type === "grade_report",
  );
  targets = selection
    ? targets.filter((en) => selection.has(en.request_id))
    : targets.filter((en) => !downloaded.has(JsonlDownloadLog.keyOf(en.request_id, en.msg_type)));
  const only = new Set(targets.map((en) => en.request_id));
  const { rows, unmappedCourses } = buildSisGradeRows(entries, deps.courseMap ?? [], only, {
    referenceColumns: deps.gradeCsvReferenceColumns,
  });
  const csv = serializeSisGradeCsv(rows);
  const now = Math.floor(Date.now() / 1000);
  for (const en of targets) {
    await deps.downloadLog.append({
      ts: now,
      request_id: en.request_id,
      msg_type: en.msg_type,
      kind: "sis-grades",
    });
  }
  return {
    body: encodeCsv(csv, deps.csvOutputEncoding),
    filename: "sis-grade-import.csv",
    unmappedCourses,
  };
}
