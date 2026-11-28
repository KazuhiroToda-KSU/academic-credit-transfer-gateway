import type { ServerOptions as HttpsServerOptions } from "node:https";
import Fastify, { type FastifyInstance } from "fastify";
import type { JsonlAuditTrail } from "../audit/jsonl.js";
import { type JsonlMetricsLog, logMetricSafe } from "../audit/metrics.js";
import type { JsonlOperationsLog } from "../audit/operations.js";
import { VerificationError, verifyMessage } from "../jws/verify.js";
import type { AgreementList, Jwk } from "../keys/agreement-list.js";
import { registerUiRoutes } from "../ui/routes.js";
import { findActiveEnrollment } from "../workflow/category.js";
import {
  deriveWorkflowState,
  hasMatchingOutgoing,
  isDuplicateMessage,
  isValidTransition,
  resolveLocalContextForIncoming,
} from "../workflow/state.js";
import type { ClientTls } from "./client.js";
import { isWireLogEnabled, wireLog } from "./wire-log.js";

/**
 * Which subset of the Gateway's endpoints to register on a Fastify instance.
 * - `"all"`: legacy single-listener mode (`/health` + UI + `/messages`).
 * - `"ui"`: dashboard listener (`/health` + UI); excludes `/messages`.
 *           Used when mTLS is enabled and `/messages` lives on a separate
 *           HTTPS listener.
 * - `"messages"`: mTLS listener (`/health` + `/messages`); excludes UI.
 *           `/health` is included so health probes don't need a client cert
 *           on the dashboard port.
 */
export type GatewayRouteSet = "all" | "ui" | "messages";

export interface GatewayDeps {
  /** This institution's `iss`. */
  iss: string;
  /** This institution's private JWK (used for outbound signing — see {@link sendMessage}). */
  privateJwk: Jwk;
  /** Trust list used to verify incoming messages. */
  agreementList: AgreementList;
  /** Append-only audit trail. */
  audit: JsonlAuditTrail;
  /**
   * Optional operation timing log (PoC instrumentation). When provided,
   * UI-driven operations append timing rows. See `src/audit/operations.ts`.
   */
  operationsLog?: JsonlOperationsLog;
  /** Whether to mount the browser UI (`/`, `/ui/*`). Default true. */
  uiEnabled?: boolean;
  /**
   * Spec v2 — host side: 開講コース一覧. When set, incoming
   * enrollment_confirmation messages whose (target_course_id, target_term)
   * is not in the list are rejected with 400 `course_not_offered` —
   * catching home-side course-map mistakes at receive time.
   */
  offeredCourses?: ReadonlyArray<{ course1: string; term: string }>;
  /** Spec v2 pilot adapter config pass-through (UI). */
  courseMap?: import("./config.js").CourseMap;
  sharedIdDomain?: string;
  domainNormalization?: Readonly<Record<string, string>>;
  csvOutputEncoding?: import("../csv/encoding.js").CsvOutputEncoding;
  /** 論文用メトリクスログ(個人情報なし)。未設定なら記録しない。 */
  metricsLog?: JsonlMetricsLog;
  /**
   * Prefix used when this Gateway needs to assign a temporary student ID for
   * a freshly received message that has no prior local_context (e.g., host
   * receiving its first inquiry_request). Default `"T-"`.
   */
  tempStudentIdPrefix?: string;
  /** Optional: override Fastify logger config for tests. */
  loggerLevel?: "info" | "warn" | "error" | "fatal" | "debug" | "trace" | false;
  /**
   * Which endpoints to register. Default `"all"` (legacy single-listener).
   * Use `"ui"` / `"messages"` to split into two Fastify instances when
   * running the `/messages` endpoint under mTLS.
   */
  routes?: GatewayRouteSet;
  /**
   * Optional Fastify HTTPS server options (TLS key/cert, mTLS settings).
   * Passed straight to Node's `https.createServer`. When omitted, the
   * instance listens over plain HTTP.
   */
  https?: HttpsServerOptions;
  /**
   * Own TLS materials threaded into the UI so the dashboard's
   * audit-replay action can talk mTLS to peers. Independent from `https`
   * (which configures *this* listener's TLS); `tls` configures outbound
   * mTLS for replay.
   */
  tls?: ClientTls;
  /**
   * Whitelist of inbound message types accepted on `/messages`. When set,
   * any incoming message whose `msg_type` is not in this list is rejected
   * with 400 `msg_type_disabled` before workflow / signature checks. When
   * undefined, every protocol message type is accepted (legacy default).
   * Also propagated into the UI so the CSV-send selector shows only the
   * enabled subset.
   */
  enabledMsgTypes?: ReadonlyArray<
    | "inquiry_request"
    | "inquiry_response"
    | "enrollment_confirmation"
    | "grade_report"
    | "enrollment_cancellation"
  >;
  /** GatewayConfig.send_student_name — 受講登録に氏名を含めて送信。 */
  sendStudentName?: boolean;
  /** GatewayConfig.grade_csv_reference_columns — 成績 CSV に参考列も転記。 */
  gradeCsvReferenceColumns?: boolean;
  /** GatewayConfig.shared_id_local_rule — 学籍番号→ePPN ローカル部の変換規則。 */
  sharedIdLocalRule?: import("./config.js").SharedIdLocalRule;
  /**
   * Operational role for UI affordances. When set, the dashboard's
   * CSV-import form replaces the generic kind dropdown with role-driven
   * primary / secondary upload CTAs. Server-side message handling is
   * NOT influenced by this field. See `GatewayConfig.role`.
   */
  role?: "home" | "host";
  /**
   * Deployment-specific iss → short-code map used for the dashboard's
   * transaction display IDs. Pure presentation; server message handling
   * is unaffected. See `GatewayConfig.institution_codes`.
   */
  institutionCodes?: Readonly<Record<string, string>>;
}

/**
 * Build (but do not yet start) a Gateway HTTP server.
 *
 * Endpoints:
 *  - `GET  /health`      → simple liveness probe; returns the `iss` we serve as.
 *  - `POST /messages`    → receive a JWS-compact Layer 2 message; verify against
 *                          the agreement list; append to audit trail; ack 200.
 */
export async function buildGateway(deps: GatewayDeps): Promise<FastifyInstance> {
  const routes: GatewayRouteSet = deps.routes ?? "all";
  const app = Fastify({
    logger: deps.loggerLevel === false ? false : { level: deps.loggerLevel ?? "info" },
    ...(deps.https ? { https: deps.https } : {}),
  });

  // The wire format is the JWS compact serialization (a single string),
  // carried as `application/jose`. Register a passthrough body parser.
  app.addContentTypeParser("application/jose", { parseAs: "string" }, (_req, body, done) => {
    done(null, body);
  });

  // 実証実験用 wire ログ (`wire_log_stdout`): /messages の応答を標準出力へ。
  // 受信 payload 側は下の /messages ハンドラ内(検証成功後)で出力する。
  app.addHook("onSend", async (req, reply, payload) => {
    if (isWireLogEnabled() && req.method === "POST" && req.url === "/messages") {
      wireLog(
        `RECV reply status=${reply.statusCode} body=${typeof payload === "string" ? payload : JSON.stringify(payload)}`,
      );
    }
    return payload;
  });

  app.get("/health", async () => ({ ok: true, iss: deps.iss }));

  if (routes !== "messages" && deps.uiEnabled !== false) {
    await registerUiRoutes(app, {
      iss: deps.iss,
      privateJwk: deps.privateJwk,
      agreementList: deps.agreementList,
      audit: deps.audit,
      operationsLog: deps.operationsLog,
      tls: deps.tls,
      enabledMsgTypes: deps.enabledMsgTypes,
      role: deps.role,
      sendStudentName: deps.sendStudentName,
      sharedIdLocalRule: deps.sharedIdLocalRule,
      gradeCsvReferenceColumns: deps.gradeCsvReferenceColumns,
      institutionCodes: deps.institutionCodes,
      courseMap: deps.courseMap,
      offeredCourses: deps.offeredCourses as import("./config.js").OfferedCourses | undefined,
      sharedIdDomain: deps.sharedIdDomain,
      domainNormalization: deps.domainNormalization,
      csvOutputEncoding: deps.csvOutputEncoding,
      metricsLog: deps.metricsLog,
    });
  }

  if (routes === "ui") {
    return app;
  }

  app.post("/messages", async (req, reply) => {
    const jws = typeof req.body === "string" ? req.body.trim() : "";
    if (!jws) {
      reply.code(400);
      return { error: "missing JWS body" };
    }

    wireLog(`RECV POST /messages jws=${jws.slice(0, 40)}… (${jws.length} chars)`);
    try {
      const result = await verifyMessage(jws, deps.agreementList);
      const { request_id, msg_type } = result.message;
      wireLog(
        `RECV ← ${result.iss} msg_type=${msg_type} request_id=${request_id}`,
        `  payload=${JSON.stringify(result.message)}`,
      );
      // 論文用メトリクス(個人情報なし): コースは公開情報のみ抜き出す
      const courseInfo =
        "target_course_id" in result.message
          ? { course1: result.message.target_course_id, term: result.message.target_term }
          : {};
      const rejected = (error: string) =>
        logMetricSafe(deps.metricsLog, {
          gw: deps.iss,
          role: deps.role,
          event: "message_rejected",
          msg_type,
          request_id,
          peer: result.iss,
          error,
          ...courseInfo,
        });

      // Spec v2: recipient binding. The signed `aud` must name THIS
      // institution — a message signed for another recipient is rejected
      // even though its signature verifies (anti-forwarding).
      if (result.message.aud !== deps.iss) {
        reply.code(400);
        await rejected("aud_mismatch");
        return {
          error: "aud_mismatch",
          aud: result.message.aud,
          self: deps.iss,
          hint: "宛先(aud)が自機関と一致しません。転送・宛先誤りの可能性があります",
        };
      }

      // Spec v2: host-side offered-courses validation (開講検証). An
      // enrollment for a course/term the host is not offering is refused —
      // "開講していれば受け入れる、していなければ受け入れない".
      if (
        deps.offeredCourses &&
        result.message.msg_type === "enrollment_confirmation" &&
        !deps.offeredCourses.some(
          (c) =>
            result.message.msg_type === "enrollment_confirmation" &&
            c.course1 === result.message.target_course_id &&
            c.term === result.message.target_term,
        )
      ) {
        reply.code(400);
        await rejected("course_not_offered");
        return {
          error: "course_not_offered",
          target_course_id: result.message.target_course_id,
          target_term: result.message.target_term,
          hint: "開講コース一覧に無いコース・年度です。コース対応表(送信側)の設定を確認してください",
        };
      }

      if (deps.enabledMsgTypes && !(deps.enabledMsgTypes as readonly string[]).includes(msg_type)) {
        reply.code(400);
        await rejected("msg_type_disabled");
        return {
          error: "msg_type_disabled",
          msg_type,
          enabled: deps.enabledMsgTypes,
          hint: `この Gateway は ${msg_type} を受け付けない設定 (enabled_msg_types)`,
        };
      }

      const entries = await deps.audit.readAll();

      if (isDuplicateMessage(entries, request_id, msg_type, "incoming")) {
        reply.code(409);
        await rejected("duplicate_message");
        return {
          error: "duplicate_message",
          request_id,
          msg_type,
        };
      }

      // 受講登録の重複受入検査 — 同一 (学生×コース×年度×送信元) の
      // **取り消されていない**受講登録を既に受信していれば拒否する。
      // request_id が違っても弾く(送信側実装に依らない本丸のガード)。
      // 取消済みなら通す = 取消→再登録は正当。
      if (result.message.msg_type === "enrollment_confirmation") {
        const active = findActiveEnrollment(
          entries,
          "incoming",
          result.message.student_shared_id,
          result.message.target_course_id,
          result.message.target_term,
          result.iss,
        );
        if (active) {
          reply.code(409);
          await rejected("duplicate_enrollment");
          return {
            error: "duplicate_enrollment",
            request_id,
            prior_request_id: active.request_id,
            target_course_id: result.message.target_course_id,
            target_term: result.message.target_term,
            hint: "同一の学生・コース・年度の受講登録を受信済みです。重複送信の可能性があります(取消済みの場合は再登録できます)",
          };
        }
      }

      if (!hasMatchingOutgoing(entries, request_id, msg_type, result.iss)) {
        reply.code(400);
        const hints: Partial<Record<typeof msg_type, string>> = {
          inquiry_response:
            "送信元の機関に送った inquiry_request が audit に存在しません（こちらがその機関に照会していない request_id への応答は受け取れません）",
          grade_report:
            "送信元の機関に送った enrollment_confirmation が audit に存在しません（こちらがその機関に受講登録していない request_id への成績は受け取れません）",
          enrollment_cancellation:
            "送信元の機関とやり取りしていない request_id に対する取消です（この機関との workflow の audit エントリが存在しません）",
        };
        await rejected("no_matching_outgoing");
        return {
          error: "no_matching_outgoing",
          request_id,
          msg_type,
          hint: hints[msg_type] ?? "対応する audit エントリが存在しません",
        };
      }

      const state = deriveWorkflowState(entries, request_id);
      if (!isValidTransition(state, msg_type)) {
        reply.code(400);
        await rejected("invalid_state_transition");
        return {
          error: "invalid_state_transition",
          request_id,
          msg_type,
          current_state: state,
        };
      }

      const local_context = resolveLocalContextForIncoming(
        entries,
        request_id,
        deps.tempStudentIdPrefix ?? "T-",
        "student_shared_id" in result.message ? result.message.student_shared_id : undefined,
      );

      await deps.audit.append({
        ts: Math.floor(Date.now() / 1000),
        direction: "incoming",
        iss: result.iss,
        request_id,
        msg_type,
        message: result.message,
        jws,
        local_context,
      });
      await logMetricSafe(deps.metricsLog, {
        gw: deps.iss,
        role: deps.role,
        event: "message_accepted",
        msg_type,
        request_id,
        peer: result.iss,
        ...courseInfo,
      });
      // The response carries no student data. `local_context` is
      // institution-local (on the home side it holds the home's own student
      // number) and stays in this institution's audit trail.
      return { ok: true, request_id, msg_type };
    } catch (e) {
      const isVerification = e instanceof VerificationError;
      reply.code(isVerification ? 400 : 500);
      await logMetricSafe(deps.metricsLog, {
        gw: deps.iss,
        role: deps.role,
        event: "message_rejected",
        error: isVerification ? "verification_failed" : "internal_error",
      });
      return { error: e instanceof Error ? e.message : String(e) };
    }
  });

  return app;
}
