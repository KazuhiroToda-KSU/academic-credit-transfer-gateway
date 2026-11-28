import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import formbody from "@fastify/formbody";
import multipart from "@fastify/multipart";
import staticPlugin from "@fastify/static";
import type { FastifyInstance } from "fastify";
import { JsonlDownloadLog } from "../audit/downloads.js";
import type { JsonlAuditTrail } from "../audit/jsonl.js";
import type { JsonlOperationsLog } from "../audit/operations.js";
import { logOperationSafe } from "../audit/operations.js";
import { csvContentType, decodeCsvBuffer } from "../csv/encoding.js";
import { runAuditReplay } from "../gateway/audit-replay-core.js";
import type { ClientTls } from "../gateway/client.js";
import type { AgreementList, Jwk } from "../keys/agreement-list.js";
import { type AuditFilters, renderAuditPage } from "./audit-page.js";
import {
  type CsvKind,
  buildSelectedExportCsv,
  executeCsvImport,
  filterSelectables,
  gatherSelectableEntries,
  parseCsvForPreview,
  parseCsvKind,
  recordDownloads,
  renderCsvPage,
  renderCsvPreview,
  renderCsvSelectionPage,
  renderImportResult,
} from "./csv-page.js";
import { renderDashboard } from "./dashboard.js";
import {
  type PilotPageDeps,
  executeCancelSend,
  executeEnrollSend,
  executeGradesSend,
  exportMoodleUsers,
  exportSisGrades,
  pilotHomeConfigured,
  pilotHostConfigured,
  renderCancelPreview,
  renderEnrollPreview,
  renderGradesPreview,
  renderPilotSection,
} from "./pilot-page.js";
import { renderTrustListPage } from "./trust-list-page.js";
import {
  type WorkflowListFilters,
  renderWorkflowDetail,
  renderWorkflowNotFound,
  renderWorkflowsList,
} from "./workflow-page.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

export interface UiDeps {
  iss: string;
  privateJwk: Jwk;
  agreementList: AgreementList;
  audit: JsonlAuditTrail;
  operationsLog?: JsonlOperationsLog;
  /**
   * Own TLS materials, used by the dashboard's audit-replay action when
   * the Gateway is running in mTLS mode. Without these, replay would
   * fail at the handshake to peers that require mTLS.
   */
  tls?: ClientTls;
  /**
   * When set, restricts CSV import/export selectors to message types in
   * this list. Mirrors the server-side `GatewayConfig.enabled_msg_types`.
   */
  enabledMsgTypes?: ReadonlyArray<
    | "inquiry_request"
    | "inquiry_response"
    | "enrollment_confirmation"
    | "grade_report"
    | "enrollment_cancellation"
  >;
  /**
   * Operational role for UI affordances. See `GatewayConfig.role`.
   * When set, the CSV-import form switches to role-driven CTAs.
   */
  role?: "home" | "host";
  /**
   * Deployment-specific iss → short-code map used for the dashboard's
   * transaction display IDs. See `GatewayConfig.institution_codes`.
   */
  institutionCodes?: Readonly<Record<string, string>>;
  /** Spec v2 pilot adapters (see PilotPageDeps). */
  courseMap?: import("../gateway/config.js").CourseMap;
  offeredCourses?: import("../gateway/config.js").OfferedCourses;
  sharedIdDomain?: string;
  domainNormalization?: Readonly<Record<string, string>>;
  csvOutputEncoding?: import("../csv/encoding.js").CsvOutputEncoding;
  /** 論文用メトリクスログ(個人情報なし)。 */
  metricsLog?: import("../audit/metrics.js").JsonlMetricsLog;
  /** GatewayConfig.send_student_name — 受講登録に氏名を含めて送信。 */
  sendStudentName?: boolean;
  /** GatewayConfig.grade_csv_reference_columns — 成績 CSV に参考列も転記。 */
  gradeCsvReferenceColumns?: boolean;
  /** GatewayConfig.shared_id_local_rule — 学籍番号→共通学生ID ローカル部の変換規則。 */
  sharedIdLocalRule?: import("../gateway/config.js").SharedIdLocalRule;
}

interface UiInternal extends UiDeps {
  downloadLog: JsonlDownloadLog;
  pilotSectionHtml?: string;
  metricsLog?: import("../audit/metrics.js").JsonlMetricsLog;
  pilotExports?: ReadonlyArray<{ kind: "grade" | "enrollment"; href: string; label: string }>;
}

function html(reply: import("fastify").FastifyReply, body: string) {
  reply.header("content-type", "text/html; charset=utf-8");
  return body;
}

/**
 * GET routes that change state: they record the exported rows as
 * downloaded. The cross-site guard applies to them as well.
 */
const STATE_CHANGING_GET_ROUTES: ReadonlySet<string> = new Set([
  "/ui/pilot/export/moodle-users",
  "/ui/pilot/export/sis-grades",
]);

/**
 * Decide whether a request was issued by the UI's own pages. Browsers send
 * `Sec-Fetch-Site` to secure origins and `Origin` on cross-origin and form
 * POST requests; a request carrying neither (curl, tests) is not a browser
 * cross-site request and is let through.
 */
export function isSameOriginRequest(
  headers: Readonly<Record<string, string | string[] | undefined>>,
): boolean {
  const one = (v: string | string[] | undefined): string | undefined =>
    Array.isArray(v) ? v[0] : v;
  const site = one(headers["sec-fetch-site"]);
  if (site !== undefined) return site === "same-origin" || site === "none";
  const origin = one(headers.origin);
  if (origin === undefined) return true;
  let originHost: string;
  try {
    originHost = new URL(origin).host;
  } catch {
    return false;
  }
  return originHost === one(headers.host) || originHost === one(headers["x-forwarded-host"]);
}

export async function registerUiRoutes(app: FastifyInstance, deps: UiDeps): Promise<void> {
  // Download log lives next to the audit trail (same data dir).
  const downloadLogPath = join(dirname(deps.audit.path), "downloads.jsonl");
  const internal: UiInternal = {
    ...deps,
    downloadLog: new JsonlDownloadLog(downloadLogPath),
  };

  // Cross-site request guard. A state-changing request must originate from
  // the UI itself: a page on another site must not be able to submit these
  // forms through the operator's browser. This is not authentication; the
  // UI still has no login. The decision uses the request method and the
  // matched route, never the raw URL, which the router decodes before
  // matching. Requests between Gateways (`POST /messages`) carry neither
  // `Origin` nor `Sec-Fetch-Site` and therefore pass.
  app.addHook("onRequest", async (req, reply) => {
    const safeMethod = req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS";
    if (safeMethod && !STATE_CHANGING_GET_ROUTES.has(req.routeOptions.url ?? "")) return;
    if (!isSameOriginRequest(req.headers)) {
      reply.code(403);
      return reply.send({ error: "cross_site_request" });
    }
  });

  await app.register(formbody, {
    bodyLimit: 10 * 1024 * 1024,
  });

  await app.register(multipart, {
    limits: {
      fileSize: 5 * 1024 * 1024,
    },
  });

  await app.register(staticPlugin, {
    root: join(__dirname, "static"),
    prefix: "/ui/static/",
    decorateReply: false,
  });

  const pilotDeps: PilotPageDeps = {
    iss: internal.iss,
    privateJwk: internal.privateJwk,
    agreementList: internal.agreementList,
    audit: internal.audit,
    downloadLog: internal.downloadLog,
    tls: internal.tls,
    role: internal.role,
    courseMap: internal.courseMap,
    offeredCourses: internal.offeredCourses,
    sharedIdDomain: internal.sharedIdDomain,
    domainNormalization: internal.domainNormalization ?? {},
    csvOutputEncoding: internal.csvOutputEncoding ?? "shift_jis",
    institutionCodes: internal.institutionCodes,
    metricsLog: internal.metricsLog,
    sendStudentName: internal.sendStudentName,
    sharedIdLocalRule: internal.sharedIdLocalRule,
    gradeCsvReferenceColumns: internal.gradeCsvReferenceColumns,
  };
  /**
   * Post/Redirect/Get for send results: the POST stores its rendered
   * result page and 303-redirects to a GET URL, so the browser back
   * button never re-submits the send (受講登録 has no sender-side
   * duplicate check — a re-POST would double-send). In-memory and
   * bounded: the durable record is the workflow list / audit trail,
   * which the result page links to.
   */
  const sendResults = new Map<string, string>();
  const newSendResultUrl = (): string => `/ui/send-result/${randomUUID()}`;
  const storeSendResult = (resultUrl: string, pageHtml: string): string => {
    const id = resultUrl.slice("/ui/send-result/".length);
    sendResults.set(id, pageHtml);
    while (sendResults.size > 20) {
      const oldest = sendResults.keys().next().value;
      if (oldest === undefined) break;
      sendResults.delete(oldest);
    }
    return resultUrl;
  };

  app.get("/ui/send-result/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    const stored = sendResults.get(id);
    if (stored) return html(reply, stored);
    return html(
      reply,
      await renderCsvPage(internal, {
        kind: "info",
        html: "この送信結果画面は期限切れです(Gateway 再起動などで揮発します)。送信内容は「ワークフロー」一覧と監査ログからいつでも確認できます。",
      }),
    );
  });

  const pilotEnabled = pilotHomeConfigured(pilotDeps) || pilotHostConfigured(pilotDeps);
  // Render once and attach to the page deps so error re-renders keep the card.
  internal.pilotSectionHtml = pilotEnabled ? renderPilotSection(pilotDeps) : undefined;
  // 大学様式のエクスポートは「エクスポート (受信 → CSV)」欄の該当カードに
  // 出す(カード=アップロード専用、受信の取り出しは下段、という動線)。
  if (pilotEnabled) {
    const pilotExports: { kind: "grade" | "enrollment"; href: string; label: string }[] = [];
    if (pilotHomeConfigured(pilotDeps)) {
      pilotExports.push({
        kind: "grade",
        href: "/ui/pilot/export/sis-grades",
        label: "サンプル教務システム形式でダウンロード",
      });
    }
    if (pilotHostConfigured(pilotDeps)) {
      pilotExports.push({
        kind: "enrollment",
        href: "/ui/pilot/export/moodle-users",
        label: "Moodle user upload 形式でダウンロード",
      });
    }
    internal.pilotExports = pilotExports;
  }

  /**
   * A records-system / Moodle format CSV uploaded through the generic import
   * form fails header validation — point the operator at the pilot card
   * instead of leaving them with a column-mismatch error.
   */
  const pilotFormHint = (csvText: string): string => {
    if (!pilotEnabled) return "";
    const header = csvText.slice(0, 2000);
    const sis = header.includes("student_no") && header.includes("course_key");
    const moodle = header.includes("メールアドレス") && header.includes("コース合計");
    if (!sis && !moodle) return "";
    const label = sis ? "サンプル教務システム形式" : "Moodle 形式(評定エクスポート)";
    return `<br><strong>この CSV は ${label} のようです。</strong>ページ上部の「実証実験用」カードからアップロードしてください。`;
  };

  if (pilotEnabled) {
    const readMultipartCsv = async (
      req: import("fastify").FastifyRequest,
    ): Promise<string | null> => {
      let csvBuf: Buffer | null = null;
      for await (const part of req.parts()) {
        if (part.type === "file" && part.fieldname === "csv") {
          csvBuf = await part.toBuffer();
        }
      }
      return csvBuf && csvBuf.length > 0 ? decodeCsvBuffer(csvBuf) : null;
    };

    /** アップロードされた CSV の見た目の様式を推定(誤投入時の誘導用)。 */
    const csvFamilyHint = (csvText: string | null, expected: "sis" | "moodle"): string => {
      if (!csvText) return "";
      const head = csvText.slice(0, 2000);
      const sis = head.includes("student_no") && head.includes("course_key");
      const moodle = head.includes("メールアドレス") && head.includes("コース合計");
      if (expected === "moodle" && sis) {
        return "<br><strong>この CSV はサンプル教務システム形式(受講登録/取消)のようです。</strong>受講登録・受講取消は在籍大学 (home) 側 Gateway の「サンプル教務システム形式」カードから取り込みます。";
      }
      if (expected === "sis" && moodle) {
        return "<br><strong>この CSV は Moodle 評定エクスポートのようです。</strong>成績の取り込みは提供大学 (host) 側 Gateway の「Moodle 形式」カードから行います。";
      }
      return "";
    };

    app.post("/ui/pilot/enroll/preview", async (req, reply) => {
      const csvText = await readMultipartCsv(req);
      if (!csvText) {
        reply.code(400);
        return html(
          reply,
          await renderCsvPage(internal, {
            kind: "error",
            html: "CSV ファイルをアップロードしてください。",
          }),
        );
      }
      try {
        return html(reply, await renderEnrollPreview(pilotDeps, csvText));
      } catch (err) {
        reply.code(400);
        return html(
          reply,
          await renderCsvPage(internal, {
            kind: "error",
            html: `CSV の解析に失敗しました: <code>${escapeFor((err as Error).message)}</code>${csvFamilyHint(csvText, "sis")}`,
          }),
        );
      }
    });

    app.post("/ui/pilot/enroll/send", async (req, reply) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const csvText = typeof body.csv === "string" ? body.csv : "";
      const resultUrl = newSendResultUrl();
      storeSendResult(resultUrl, await executeEnrollSend(pilotDeps, csvText, resultUrl));
      return reply.redirect(resultUrl, 303);
    });

    app.post("/ui/pilot/cancel/preview", async (req, reply) => {
      const csvText = await readMultipartCsv(req);
      if (!csvText) {
        reply.code(400);
        return html(
          reply,
          await renderCsvPage(internal, {
            kind: "error",
            html: "CSV ファイルをアップロードしてください。",
          }),
        );
      }
      try {
        return html(reply, await renderCancelPreview(pilotDeps, csvText));
      } catch (err) {
        reply.code(400);
        return html(
          reply,
          await renderCsvPage(internal, {
            kind: "error",
            html: `CSV の解析に失敗しました: <code>${escapeFor((err as Error).message)}</code>${csvFamilyHint(csvText, "sis")}`,
          }),
        );
      }
    });

    app.post("/ui/pilot/cancel/send", async (req, reply) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const csvText = typeof body.csv === "string" ? body.csv : "";
      const resultUrl = newSendResultUrl();
      storeSendResult(resultUrl, await executeCancelSend(pilotDeps, csvText, resultUrl));
      return reply.redirect(resultUrl, 303);
    });

    app.post("/ui/pilot/grades/preview", async (req, reply) => {
      // 初回は multipart(ファイル)、コース選択の再送信は formbody(hidden csv)。
      const contentType = req.headers["content-type"] ?? "";
      let csvText: string | null = null;
      let selected: { course1: string; term: string } | undefined;
      if (contentType.includes("multipart/form-data")) {
        csvText = await readMultipartCsv(req);
      } else {
        const body = (req.body ?? {}) as Record<string, unknown>;
        csvText = typeof body.csv === "string" ? body.csv : null;
        if (typeof body.course === "string") {
          const at = body.course.lastIndexOf(" ");
          if (at > 0)
            selected = { course1: body.course.slice(0, at), term: body.course.slice(at + 1) };
        }
      }
      if (!csvText) {
        reply.code(400);
        return html(
          reply,
          await renderCsvPage(internal, {
            kind: "error",
            html: "CSV ファイルをアップロードしてください。",
          }),
        );
      }
      try {
        return html(reply, await renderGradesPreview(pilotDeps, csvText, selected));
      } catch (err) {
        reply.code(400);
        return html(
          reply,
          await renderCsvPage(internal, {
            kind: "error",
            html: `CSV の解析に失敗しました: <code>${escapeFor((err as Error).message)}</code>${csvFamilyHint(csvText, "moodle")}`,
          }),
        );
      }
    });

    app.post("/ui/pilot/grades/send", async (req, reply) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const csvText = typeof body.csv === "string" ? body.csv : "";
      const course1 = typeof body.course1 === "string" ? body.course1 : "";
      const term = typeof body.term === "string" ? body.term : "";
      const confirmMeta = {
        inferredCourse1:
          typeof body.inferred_course1 === "string" && body.inferred_course1
            ? body.inferred_course1
            : undefined,
        matched: Number.parseInt(String(body.matched ?? ""), 10) || undefined,
        rosterSize: Number.parseInt(String(body.roster_size ?? ""), 10) || undefined,
      };
      const resultUrl = newSendResultUrl();
      storeSendResult(
        resultUrl,
        await executeGradesSend(pilotDeps, csvText, course1, term, resultUrl, confirmMeta),
      );
      return reply.redirect(resultUrl, 303);
    });

    app.get("/ui/pilot/export/moodle-users", async (_req, reply) => {
      const { body, filename } = await exportMoodleUsers(pilotDeps);
      reply.header("content-type", csvContentType(pilotDeps.csvOutputEncoding));
      reply.header("content-disposition", `attachment; filename="${filename}"`);
      return reply.send(body);
    });

    app.get("/ui/pilot/export/sis-grades", async (_req, reply) => {
      const { body, filename } = await exportSisGrades(pilotDeps);
      reply.header("content-type", csvContentType(pilotDeps.csvOutputEncoding));
      reply.header("content-disposition", `attachment; filename="${filename}"`);
      return reply.send(body);
    });
  }

  app.get("/", async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    const alert =
      q.reset === "ok"
        ? {
            kind: "success" as const,
            text: "送受信ステータスをリセットしました（audit.jsonl と downloads.jsonl を空にしました）。",
          }
        : undefined;
    return html(reply, await renderDashboard(internal, { alert }));
  });

  app.post("/ui/admin/reset", async (_req, reply) => {
    const start = Date.now();
    await internal.audit.truncate();
    await internal.downloadLog.truncate();
    if (internal.operationsLog) {
      await internal.operationsLog.truncate();
    }
    await logOperationSafe(internal.operationsLog, {
      ts: Math.floor(Date.now() / 1000),
      event: "reset",
      duration_ms: Date.now() - start,
    });
    reply.redirect("/?reset=ok", 303);
  });

  app.post("/ui/admin/audit-replay", async (req, reply) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const peer = typeof body.peer === "string" && body.peer ? body.peer : undefined;
    const sinceRaw = typeof body.since === "string" ? body.since : "";
    let since: number | undefined;
    if (sinceRaw) {
      const n = Number(sinceRaw);
      if (!Number.isFinite(n)) {
        const alert = {
          kind: "error" as const,
          text: "since は Unix epoch 秒の数値で指定してください。",
        };
        return html(reply, await renderDashboard(internal, { alert }));
      }
      since = n;
    }
    const entries = await internal.audit.readAll();
    const result = await runAuditReplay(entries, internal.agreementList, internal.iss, {
      peer,
      since,
      tls: internal.tls,
    });
    const alert = {
      kind: result.failed > 0 ? ("error" as const) : ("success" as const),
      text: `audit-replay 完了: 選択 ${result.selected} 件、再送 ${result.replayed} / 重複(既知) ${result.duplicates} / 失敗 ${result.failed}${
        result.skipped_failed > 0
          ? ` — 失敗 send 履歴 ${result.skipped_failed} 件は peer 上で phantom workflow を作るリスクがあるため skip`
          : ""
      }${peer ? `（peer=${peer}）` : ""}${since ? `（since=${since}）` : ""}`,
    };
    return html(reply, await renderDashboard(internal, { alert }));
  });

  app.get("/ui/audit", async (req, reply) => {
    await logOperationSafe(internal.operationsLog, {
      ts: Math.floor(Date.now() / 1000),
      event: "audit_view",
    });
    const q = req.query as Record<string, string | undefined>;
    const filters: AuditFilters = {};
    if (q.msg_type) filters.msg_type = q.msg_type;
    if (q.direction) filters.direction = q.direction;
    if (q.request_id) filters.request_id = q.request_id;
    if (q.page) {
      const n = Number.parseInt(q.page, 10);
      if (Number.isInteger(n) && n > 0) filters.page = n;
    }
    return html(
      reply,
      await renderAuditPage(
        {
          iss: internal.iss,
          audit: internal.audit,
          agreementList: internal.agreementList,
          institutionCodes: internal.institutionCodes,
        },
        filters,
      ),
    );
  });

  app.get("/ui/csv", async (_req, reply) => {
    return html(reply, await renderCsvPage(internal));
  });

  app.post("/ui/csv/preview", async (req, reply) => {
    let kind: CsvKind | null = null;
    let csvBuf: Buffer | null = null;
    for await (const part of req.parts()) {
      if (part.type === "file" && part.fieldname === "csv") {
        csvBuf = await part.toBuffer();
      } else if (part.type === "field" && part.fieldname === "kind") {
        kind = parseCsvKind(part.value);
      }
    }
    if (!kind) {
      reply.code(400);
      return html(
        reply,
        await renderCsvPage(internal, {
          kind: "error",
          html: "メッセージ種別を選択してください。",
        }),
      );
    }
    if (!csvBuf || csvBuf.length === 0) {
      reply.code(400);
      return html(
        reply,
        await renderCsvPage(internal, {
          kind: "error",
          html: "CSV ファイルをアップロードしてください。",
        }),
      );
    }
    const csvText = decodeCsvBuffer(csvBuf);
    try {
      const previewStart = Date.now();
      const preview = parseCsvForPreview(kind, csvText);
      await logOperationSafe(internal.operationsLog, {
        ts: Math.floor(Date.now() / 1000),
        event: "csv_preview",
        kind,
        rows: preview.rowCount,
        duration_ms: Date.now() - previewStart,
      });
      return html(reply, renderCsvPreview(internal, { kind, csvText }, preview));
    } catch (err) {
      reply.code(400);
      return html(
        reply,
        await renderCsvPage(internal, {
          kind: "error",
          html: `CSV の解析に失敗しました: <code>${escapeFor(
            err instanceof Error ? err.message : String(err),
          )}</code>${pilotFormHint(csvText)}`,
        }),
      );
    }
  });

  app.post("/ui/csv/import", async (req, reply) => {
    const body = req.body as Record<string, unknown>;
    const kind = parseCsvKind(body.kind);
    const csvText = typeof body.csv === "string" ? body.csv : "";
    if (!kind || !csvText) {
      reply.code(400);
      return html(
        reply,
        await renderCsvPage(internal, {
          kind: "error",
          html: "送信に必要な情報が不足しています。",
        }),
      );
    }
    try {
      const sendStart = Date.now();
      const result = await executeCsvImport(internal, {
        kind,
        csvText,
      });
      const ok = result.rows.filter((r) => r.ok).length;
      const failed = result.rows.length - ok;
      await logOperationSafe(internal.operationsLog, {
        ts: Math.floor(Date.now() / 1000),
        event: "csv_send_completed",
        kind,
        rows: result.rows.length,
        ok,
        failed,
        duration_ms: Date.now() - sendStart,
      });
      const resultUrl = newSendResultUrl();
      storeSendResult(resultUrl, renderImportResult(internal, result));
      return reply.redirect(resultUrl, 303);
    } catch (err) {
      reply.code(500);
      return html(
        reply,
        await renderCsvPage(internal, {
          kind: "error",
          html: `送信中にエラーが発生しました: <code>${escapeFor(
            err instanceof Error ? err.message : String(err),
          )}</code>`,
        }),
      );
    }
  });

  app.get("/ui/csv/select", async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    const kind = parseCsvKind(q.kind);
    if (!kind) {
      reply.code(400);
      return html(
        reply,
        await renderCsvPage(internal, {
          kind: "error",
          html: "メッセージ種別が不正です。",
        }),
      );
    }
    const selectables = await gatherSelectableEntries(internal, kind);
    const filters = {
      course: q.course || undefined,
      term: q.term || undefined,
      from: q.from || undefined,
      to: q.to || undefined,
    };
    const filtered = filterSelectables(selectables, filters);
    const page = Number.parseInt(q.page ?? "1", 10) || 1;
    return html(
      reply,
      renderCsvSelectionPage(internal, kind, filtered, page, filters, selectables),
    );
  });

  app.post("/ui/csv/download", async (req, reply) => {
    const body = req.body as Record<string, unknown>;
    const kind = parseCsvKind(body.kind);
    if (!kind) {
      reply.code(400);
      return html(
        reply,
        await renderCsvPage(internal, {
          kind: "error",
          html: "メッセージ種別が不正です。",
        }),
      );
    }
    let selected: string[] = [];
    if (body.select_mode === "unexported") {
      // Bulk mode: the server resolves the target set (every received
      // message of this kind not yet in the download log), so the operator
      // never has to tick checkboxes across pages. 選択画面の絞り込み
      // (コース・年度・受信期間)が hidden で渡ってくるので尊重する。
      const selectables = filterSelectables(await gatherSelectableEntries(internal, kind), {
        course: typeof body.course === "string" && body.course ? body.course : undefined,
        term: typeof body.term === "string" && body.term ? body.term : undefined,
        from: typeof body.from === "string" && body.from ? body.from : undefined,
        to: typeof body.to === "string" && body.to ? body.to : undefined,
      });
      selected = selectables
        .filter((s) => s.lastDownloadedAt === null)
        .map((s) => s.entry.request_id);
    } else {
      const raw = body.request_ids;
      if (typeof raw === "string") {
        selected = [raw];
      } else if (Array.isArray(raw)) {
        selected = raw.filter((v): v is string => typeof v === "string");
      }
    }
    if (selected.length === 0) {
      reply.code(400);
      return html(
        reply,
        await renderCsvPage(internal, {
          kind: "error",
          html:
            body.select_mode === "unexported"
              ? "未ダウンロードの受信メッセージがありません。"
              : "1 行以上選択してください。",
        }),
      );
    }
    // 大学様式(?format=university): pilot アダプタで出力。
    // exportMoodleUsers / exportSisGrades がダウンロードログも記録する。
    const fmt = (req.query as Record<string, string | undefined>).format;
    if (fmt === "university") {
      const uni = (internal.pilotExports ?? []).find((p) => p.kind === kind);
      if (!uni) {
        reply.code(400);
        return html(
          reply,
          await renderCsvPage(internal, {
            kind: "error",
            html: "この種別には大学様式のエクスポートがありません。",
          }),
        );
      }
      const ids = new Set(selected);
      const out =
        kind === "enrollment"
          ? await exportMoodleUsers(pilotDeps, ids)
          : await exportSisGrades(pilotDeps, ids);
      await logOperationSafe(internal.operationsLog, {
        ts: Math.floor(Date.now() / 1000),
        event: "csv_export",
        kind,
        rows: selected.length,
      });
      reply.header("content-type", csvContentType(pilotDeps.csvOutputEncoding));
      reply.header("content-disposition", `attachment; filename="${out.filename}"`);
      return reply.send(out.body);
    }
    const result = await buildSelectedExportCsv(internal, {
      kind,
      selectedRequestIds: new Set(selected),
    });
    if (result.rowCount === 0) {
      reply.code(400);
      return html(
        reply,
        await renderCsvPage(internal, {
          kind: "error",
          html: "選択した行に対応する受信メッセージが見つかりませんでした。",
        }),
      );
    }
    await recordDownloads(internal, kind, selected);
    await logOperationSafe(internal.operationsLog, {
      ts: Math.floor(Date.now() / 1000),
      event: "csv_export",
      kind,
      rows: result.rowCount,
    });
    reply.header("content-type", "text/csv; charset=utf-8");
    reply.header("content-disposition", `attachment; filename="${result.filename}"`);
    return result.body;
  });

  app.get("/ui/trust-list", async (_req, reply) => {
    return html(
      reply,
      await renderTrustListPage({
        iss: internal.iss,
        agreementList: internal.agreementList,
      }),
    );
  });

  app.get("/ui/workflows", async (req, reply) => {
    await logOperationSafe(internal.operationsLog, {
      ts: Math.floor(Date.now() / 1000),
      event: "workflow_view",
    });
    const q = req.query as Record<string, string | undefined>;
    const filters: WorkflowListFilters = {};
    if (q.stage) filters.stage = q.stage;
    if (q.stuck_only === "1") filters.stuck_only = true;
    if (q.peer) filters.peer = q.peer;
    if (q.msg_type) filters.msg_type = q.msg_type;
    if (q.direction === "incoming" || q.direction === "outgoing") {
      filters.direction = q.direction;
    }
    if (q.awaiting_upload === "1") filters.awaiting_upload = true;
    if (q.fully_done === "1") filters.fully_done = true;
    if (q.q) filters.q = q.q;
    if (q.page) {
      const n = Number.parseInt(q.page, 10);
      if (Number.isInteger(n) && n > 0) filters.page = n;
    }
    return html(
      reply,
      await renderWorkflowsList(
        {
          iss: internal.iss,
          audit: internal.audit,
          agreementList: internal.agreementList,
          institutionCodes: internal.institutionCodes,
          role: internal.role,
          downloadLog: internal.downloadLog,
          enabledMsgTypes: internal.enabledMsgTypes,
        },
        filters,
      ),
    );
  });

  app.get("/ui/workflow/:request_id", async (req, reply) => {
    const params = req.params as { request_id: string };
    const q = req.query as Record<string, string | undefined>;
    // Only ever link back to our own ephemeral send-result pages —
    // reject anything else to keep this from becoming an open redirect.
    const backTo =
      typeof q.from === "string" && /^\/ui\/send-result\/[0-9a-f-]+$/.test(q.from)
        ? q.from
        : undefined;
    const wfDeps = {
      iss: internal.iss,
      audit: internal.audit,
      agreementList: internal.agreementList,
      institutionCodes: internal.institutionCodes,
      role: internal.role,
      downloadLog: internal.downloadLog,
    };
    const detail = await renderWorkflowDetail(wfDeps, params.request_id, backTo);
    if (detail === null) {
      reply.code(404);
      return html(reply, renderWorkflowNotFound(wfDeps, params.request_id));
    }
    return html(reply, detail);
  });
}

function escapeFor(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
