#!/usr/bin/env tsx
/**
 * Read a CSV file, sign each row as a Layer 2 JWS message, and POST it to the
 * recipient Gateway. Each successful send is also appended to this Gateway's
 * own audit trail (direction = "outgoing") with the per-row local context
 * (e.g., the home institution's 学生ID) attached, so a later receive can
 * be reconciled by `request_id`.
 *
 * Usage:
 *   pnpm csv-import enrollment <csv-file> <gateway-config.json> [--to <iss>]
 *   pnpm csv-import grade       <csv-file> <gateway-config.json> [--to <iss>]
 *
 * In the 2-party PoC `--to` defaults to "the other member of the agreement
 * list" (i.e., the one whose iss is not ours).
 */
import { readFile } from "node:fs/promises";
import { JsonlAuditTrail } from "../audit/jsonl.js";
import {
  gradeMessageFor,
  inferCourseCandidates,
  parseMoodleGradeCsv,
  planGradeSend,
} from "../csv/adapters/moodle-grades.js";
import {
  type EnrollmentCancellationImportContext,
  parseEnrollmentCancellationCsv,
  rowToEnrollmentCancellation,
} from "../csv/enrollment-cancellation.js";
import {
  type EnrollmentImportContext,
  parseEnrollmentCsv,
  rowToEnrollmentConfirmation,
} from "../csv/enrollment.js";
import { type GradeImportContext, parseGradeCsv, rowToGradeReport } from "../csv/grade.js";
import {
  type InquiryRequestImportContext,
  parseInquiryRequestCsv,
  rowToInquiryRequest,
} from "../csv/inquiry-request.js";
import {
  type InquiryResponseImportContext,
  parseInquiryResponseCsv,
  rowToInquiryResponse,
} from "../csv/inquiry-response.js";
import { type ClientTls, sendMessage } from "../gateway/client.js";
import {
  loadAgreementList,
  loadGatewayConfig,
  loadOfferedCourses,
  loadPrivateKey,
  normalizeSharedId,
} from "../gateway/config.js";
import { setWireLogEnabled } from "../gateway/wire-log.js";
import { signMessage } from "../jws/sign.js";
import type { Message } from "../messages/index.js";
import {
  findActiveEnrollment,
  findPriorEnrollment,
  findPriorInquiry,
  findPriorOutgoingInquiry,
  hasPriorOutgoing,
} from "../workflow/category.js";
import { reportCliError } from "./cli-error.js";
import { type RecipientResolverContext, resolveRecipient } from "./routing.js";

type CsvKind =
  | "inquiry-request"
  | "inquiry-response"
  | "enrollment"
  | "enrollment-cancellation"
  | "grade";
const CSV_KINDS: ReadonlySet<CsvKind> = new Set([
  "inquiry-request",
  "inquiry-response",
  "enrollment",
  "enrollment-cancellation",
  "grade",
]);

interface ParsedArgs {
  kind: CsvKind;
  csvFile: string;
  configFile: string;
  toOverride: string | undefined;
  evaluationDate: string | undefined;
  /**
   * Moodle 評定エクスポートの取込先コース `"<コース名> <年度>"`(例:
   * `"地域連携演習 2026"`)。GUI のコース確認画面に相当する明示指定。
   * 省略時は名簿突合で一意に推定できた場合のみ続行する。
   */
  course: string | undefined;
}

function parseArgs(argv: string[]): ParsedArgs {
  const positional: string[] = [];
  let toOverride: string | undefined;
  let evaluationDate: string | undefined;
  let course: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--to") {
      toOverride = argv[++i];
    } else if (a === "--evaluation-date") {
      // v2: deprecated/ignored — 成績確定日は標準メッセージから削除された(素点主義)。
      evaluationDate = argv[++i];
    } else if (a === "--course") {
      course = argv[++i];
    } else if (a) {
      positional.push(a);
    }
  }
  const [kind, csvFile, configFile] = positional;
  if (!kind || !CSV_KINDS.has(kind as CsvKind) || !csvFile || !configFile) {
    console.error(
      "Usage:\n" +
        "  pnpm csv-import inquiry-request          <csv-file> <gateway-config.json> [--to <iss>]\n" +
        "  pnpm csv-import inquiry-response         <csv-file> <gateway-config.json> [--to <iss>]\n" +
        "  pnpm csv-import enrollment               <csv-file> <gateway-config.json> [--to <iss>]\n" +
        "  pnpm csv-import enrollment-cancellation  <csv-file> <gateway-config.json> [--to <iss>]\n" +
        "  pnpm csv-import grade                    <csv-file> <gateway-config.json> [--to <iss>]\n" +
        '  (grade は Moodle 評定エクスポート形式をヘッダで自動判別。[--course "<コース名> <年度>"] で対象コースを明示可)',
    );
    process.exit(1);
  }
  if (course && kind !== "grade") {
    console.error(`--course is only valid with kind=grade; got kind=${kind}`);
    process.exit(1);
  }
  return {
    kind: kind as CsvKind,
    csvFile,
    configFile,
    toOverride,
    evaluationDate,
    course,
  };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const config = await loadGatewayConfig(args.configFile);
  setWireLogEnabled(config.wire_log_stdout);
  const [privateJwk, agreementList, csv] = await Promise.all([
    loadPrivateKey(config.private_key_path),
    loadAgreementList(config.agreement_list_path),
    readFile(args.csvFile, "utf8"),
  ]);
  const tls = await loadClientTls(config.tls_key_path, config.tls_cert_path);

  // Default recipient (for branches not yet using per-row routing): the other
  // member if there is exactly one peer, else undefined.
  const others = agreementList.members.filter((m) => m.iss !== config.iss);
  const defaultRecipient: string | undefined = others.length === 1 ? others[0]?.iss : undefined;

  // Build the resolver context once; `resolveRecipient` is now an extracted
  // pure function (see `src/cli/routing.ts`) covered by unit tests.
  const recipientCtx: RecipientResolverContext = {
    selfIss: config.iss,
    agreementList,
    toOverride: args.toOverride,
    defaultRecipient,
  };
  const resolveFor = (rowRecipient: string | undefined): string =>
    resolveRecipient(recipientCtx, rowRecipient);

  const audit = new JsonlAuditTrail(config.audit_trail_path);
  const iat = Math.floor(Date.now() / 1000);

  let ok = 0;
  let failed = 0;

  if (args.kind === "inquiry-request") {
    const rows = parseInquiryRequestCsv(csv);
    // Per-row routing: print a summary grouped by recipient.
    const summary = new Map<string, number>();
    for (const r of rows) {
      const k = args.toOverride ?? r.相手機関;
      summary.set(k, (summary.get(k) ?? 0) + 1);
    }
    const summaryStr = Array.from(summary.entries())
      .map(([k, n]) => `${k}:${n}`)
      .join(", ");
    console.log(`Importing ${rows.length} inquiry-request rows (per-row routing) — ${summaryStr}`);
    const auditEntries = await audit.readAll();
    for (const row of rows) {
      let recipientIss: string;
      try {
        recipientIss = resolveFor(row.相手機関);
      } catch (err) {
        console.error(`  SKIP inquiry-request for 学生ID=${row.学生ID}: ${(err as Error).message}`);
        failed++;
        continue;
      }
      // Pre-check: skip if this row has already been sent to THIS recipient.
      // (Different recipients with the same 学生ID/コース/年度 are independent
      // workflows — multi-host case.)
      const existing = findPriorOutgoingInquiry(
        auditEntries,
        row.学生ID,
        row.コースID,
        row.年度,
        recipientIss,
      );
      if (existing) {
        console.error(
          `  SKIP inquiry-request for 学生ID=${row.学生ID} → ${recipientIss} (コースID=${row.コースID}, 年度=${row.年度}): ` +
            `既に送信済 (request_id=${existing.request_id})。重複送信は防止されました。`,
        );
        failed++;
        continue;
      }
      const ctx: InquiryRequestImportContext = { iss: config.iss, aud: recipientIss, iat };
      const built = rowToInquiryRequest(row, ctx);
      const result = await postOne(
        built.message,
        built.local_context,
        recipientIss,
        agreementList,
        privateJwk,
        audit,
        tls,
      );
      result ? ok++ : failed++;
    }
  } else if (args.kind === "inquiry-response") {
    const rows = parseInquiryResponseCsv(csv);
    console.log(`Importing ${rows.length} inquiry-response rows (per-row routing)`);
    const auditEntries = await audit.readAll();
    for (const row of rows) {
      let recipientIss: string;
      try {
        recipientIss = resolveFor(row.相手機関);
      } catch (err) {
        console.error(
          `  SKIP inquiry-response for 学生ID=${row.学生ID}: ${(err as Error).message}`,
        );
        failed++;
        continue;
      }
      // Host-side: look up the request_id from the incoming inquiry_request
      // audit by matching (sender = recipientIss, 学生ID). The temp 学生ID
      // (T-NNN) is host-local and may collide across different home schools.
      const matching = auditEntries.find(
        (e) =>
          e.direction === "incoming" &&
          e.msg_type === "inquiry_request" &&
          e.iss === recipientIss &&
          e.local_context?.学生ID === row.学生ID,
      );
      if (!matching) {
        console.error(
          `  SKIP inquiry-response for 学生ID=${row.学生ID} → ${recipientIss}: 対応する受信済み inquiry_request が audit にありません`,
        );
        failed++;
        continue;
      }
      if (hasPriorOutgoing(auditEntries, "inquiry_response", matching.request_id)) {
        console.error(
          `  SKIP inquiry-response for 学生ID=${row.学生ID} → ${recipientIss}: ` +
            `既に送信済 (request_id=${matching.request_id})。重複送信は防止されました。`,
        );
        failed++;
        continue;
      }
      const ctx: InquiryResponseImportContext = {
        iss: config.iss,
        aud: recipientIss,
        iat,
        request_id: matching.request_id,
      };
      const built = rowToInquiryResponse(row, ctx);
      const result = await postOne(
        built.message,
        {},
        recipientIss,
        agreementList,
        privateJwk,
        audit,
        tls,
      );
      result ? ok++ : failed++;
    }
  } else if (args.kind === "enrollment") {
    const rows = parseEnrollmentCsv(csv);
    console.log(`Importing ${rows.length} enrollment rows (per-row routing)`);
    const auditEntries = await audit.readAll();
    for (const row of rows) {
      let recipientIss: string;
      try {
        recipientIss = resolveFor(row.相手機関);
      } catch (err) {
        console.error(`  SKIP enrollment for 学生ID=${row.学生ID}: ${(err as Error).message}`);
        failed++;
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
          console.error(
            `  SKIP enrollment for 学生ID=${row.学生ID} → ${recipientIss} (コースID=${row.コースID}, 年度=${row.年度}): ` +
              `照会が拒否されています (request_id=${prior.request_id}, 理由=${prior.reason ?? "(理由なし)"}). 受講登録できません。`,
          );
          failed++;
          continue;
        }
        if (prior.inquiry_status === "no_response") {
          // Once an inquiry has been started, the protocol commits to the
          // inquiry → response → enrollment sequence. Sending enrollment
          // before the response arrives would force the receiver's state
          // machine into ENROLLED while the later (acceptable) response
          // would then be rejected as an invalid_state_transition. Skip
          // and wait for the response.
          console.error(
            `  SKIP enrollment for 学生ID=${row.学生ID} → ${recipientIss} (コースID=${row.コースID}, 年度=${row.年度}): ` +
              `照会応答 (request_id=${prior.request_id}) が未受信です。応答到着後に再送してください。`,
          );
          failed++;
          continue;
        }
        requestId = prior.request_id;
      }
      // Note: prior.kind === "not_found" falls through with requestId undefined,
      // which lets `rowToEnrollmentConfirmation` generate a fresh request_id.
      // That is the "直送 mode" — enrollment without any prior inquiry.
      if (requestId && hasPriorOutgoing(auditEntries, "enrollment_confirmation", requestId)) {
        console.error(
          `  SKIP enrollment for 学生ID=${row.学生ID} → ${recipientIss} (コースID=${row.コースID}, 年度=${row.年度}): ` +
            `既に送信済 (request_id=${requestId})。重複送信は防止されました。`,
        );
        failed++;
        continue;
      }
      // 直送モード(照会由来の request_id が無い場合)でも、相関キー
      // 3 つ組で送信済み(未取消)の重複を防ぐ。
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
          console.error(
            `  SKIP enrollment for 学生ID=${row.学生ID} → ${recipientIss} (コースID=${row.コースID}, 年度=${row.年度}): 既に送信済 (request_id=${active.request_id})。重複送信は防止されました。`,
          );
          failed++;
          continue;
        }
      }
      const ctx: EnrollmentImportContext = {
        iss: config.iss,
        aud: recipientIss,
        iat,
        sendStudentName: config.send_student_name,
        ...(requestId ? { request_id: requestId } : {}),
      };
      const built = rowToEnrollmentConfirmation(row, ctx);
      const result = await postOne(
        built.message,
        built.local_context,
        recipientIss,
        agreementList,
        privateJwk,
        audit,
        tls,
      );
      result ? ok++ : failed++;
    }
  } else if (args.kind === "enrollment-cancellation") {
    const rows = parseEnrollmentCancellationCsv(csv);
    console.log(`Importing ${rows.length} enrollment-cancellation rows (per-row routing)`);
    const auditEntries = await audit.readAll();
    for (const row of rows) {
      let recipientIss: string;
      try {
        recipientIss = resolveFor(row.相手機関);
      } catch (err) {
        console.error(`  SKIP cancellation for 学生ID=${row.学生ID}: ${(err as Error).message}`);
        failed++;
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
        console.error(
          `  SKIP cancellation for 学生ID=${row.学生ID} → ${recipientIss} (コースID=${row.コースID}, 年度=${row.年度}): 対応する受講登録が audit に見つかりません`,
        );
        failed++;
        continue;
      }
      if (prior.cancelled) {
        console.error(
          `  SKIP cancellation for 学生ID=${row.学生ID} → ${recipientIss} (コースID=${row.コースID}, 年度=${row.年度}): ` +
            `既に取消済 (request_id=${prior.request_id})`,
        );
        failed++;
        continue;
      }
      const ctx: EnrollmentCancellationImportContext = {
        iss: config.iss,
        aud: recipientIss,
        iat,
        request_id: prior.request_id,
      };
      const built = rowToEnrollmentCancellation(row, ctx);
      const result = await postOne(
        built.message,
        {},
        recipientIss,
        agreementList,
        privateJwk,
        audit,
        tls,
      );
      result ? ok++ : failed++;
    }
  } else if (isMoodleGradeCsv(csv)) {
    // Moodle 評定エクスポートはヘッダで自動判別し、GUI のコース確認
    // 画面と同じ名簿突合パイプライン(parseMoodleGradeCsv → planGradeSend)
    // を通す。汎用 13 列形式は従来どおり下の分岐で処理する。
    const r = await importMoodleGrades({
      csv,
      config,
      audit,
      agreementList,
      privateJwk,
      tls,
      iat,
      courseArg: args.course,
    });
    ok += r.ok;
    failed += r.failed;
  } else {
    const rows = parseGradeCsv(csv);
    console.log(`Importing ${rows.length} grade rows (per-row routing)`);
    const auditEntries = await audit.readAll();
    for (const row of rows) {
      let recipientIss: string;
      try {
        recipientIss = resolveFor(row.相手機関);
      } catch (err) {
        console.error(`  SKIP grade for 学生ID=${row.学生ID}: ${(err as Error).message}`);
        failed++;
        continue;
      }
      // Host-side grade: the matching enrollment_confirmation was an
      // INCOMING entry from the recipient (home). Scope lookup by peer.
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
          console.error(
            `  SKIP grade for 学生ID=${row.学生ID} → ${recipientIss} コースID=${row.コースID}: ` +
              `取消済 (request_id=${prior.request_id})。成績通知できません。`,
          );
          failed++;
          continue;
        }
        if (hasPriorOutgoing(auditEntries, "grade_report", prior.request_id)) {
          console.error(
            `  SKIP grade for 学生ID=${row.学生ID} → ${recipientIss} コースID=${row.コースID}: ` +
              `既に送信済 (request_id=${prior.request_id})。重複送信は防止されました。`,
          );
          failed++;
          continue;
        }
        requestId = prior.request_id;
      } else {
        console.error(
          `  SKIP grade for 学生ID=${row.学生ID} → ${recipientIss} コースID=${row.コースID}: 対応する受講登録が audit に見つかりません`,
        );
        failed++;
        continue;
      }
      const ctx: GradeImportContext = {
        iss: config.iss,
        aud: recipientIss,
        request_id: requestId,
        iat,
      };
      const built = rowToGradeReport(row, ctx);
      const result = await postOne(
        built.message,
        built.local_context,
        recipientIss,
        agreementList,
        privateJwk,
        audit,
        tls,
      );
      result ? ok++ : failed++;
    }
  }

  console.log(`Done. sent=${ok} failed=${failed}`);
  process.exitCode = failed > 0 ? 2 : 0;
}

/** Moodle 評定エクスポートかをヘッダ行で判別 (GUI 側 routes.ts と同じ規準)。 */
function isMoodleGradeCsv(csv: string): boolean {
  const firstLine = csv.split(/\r?\n/, 1)[0] ?? "";
  return firstLine.includes("メールアドレス") && firstLine.includes("コース合計");
}

interface MoodleGradeImportDeps {
  csv: string;
  config: Awaited<ReturnType<typeof loadGatewayConfig>>;
  audit: JsonlAuditTrail;
  agreementList: Awaited<ReturnType<typeof loadAgreementList>>;
  privateJwk: Awaited<ReturnType<typeof loadPrivateKey>>;
  tls: ClientTls | undefined;
  iat: number;
  courseArg: string | undefined;
}

/**
 * Moodle 評定エクスポートの取込 — GUI のコース確認画面と同じ純関数
 * (inferCourseCandidates / planGradeSend) を使い、スキップの語彙も
 * GUI と揃える(名簿外・送信済み・取消済み・未採点)。名簿外/送信済み/
 * 取消済みは運用上の正常スキップなので failed には数えない(再取込で
 * 残りだけ送る運用のため)。読み取れない行(素点範囲外等)のみ failed。
 */
async function importMoodleGrades(
  deps: MoodleGradeImportDeps,
): Promise<{ ok: number; failed: number }> {
  const { config } = deps;
  if (!config.offered_courses_path) {
    throw new Error("Moodle 評定の取込には開講コース一覧 (offered_courses_path) の設定が必要です");
  }
  const offered = await loadOfferedCourses(config.offered_courses_path);
  const parsed = parseMoodleGradeCsv(deps.csv);

  let ok = 0;
  let failed = 0;
  for (const er of parsed.errors) {
    console.error(`  SKIP ${er.line} 行目: ${er.message}`);
    failed++;
  }
  if (parsed.rows.length === 0) {
    console.log(
      `送信対象の行がありません (読み取れない行=${parsed.errors.length} 未採点スキップ=${parsed.skippedUngraded})`,
    );
    return { ok, failed };
  }

  const entries = await deps.audit.readAll();
  const sharedIds = parsed.rows.map((r) =>
    normalizeSharedId(r.email, config.domain_normalization, config.shared_id_local_rule),
  );

  // コース決定: --course 明示 > 名簿突合の一意な推定 (GUI のコース確認画面に相当)。
  let chosen: { course1: string; term: string };
  if (deps.courseArg) {
    const at = deps.courseArg.lastIndexOf(" ");
    if (at <= 0) {
      throw new Error(
        '--course は "<コース名> <年度>" の形式で指定してください (例: --course "地域連携演習 2026")',
      );
    }
    chosen = { course1: deps.courseArg.slice(0, at), term: deps.courseArg.slice(at + 1) };
  } else {
    const candidates = inferCourseCandidates(sharedIds, entries, offered);
    const top = candidates[0];
    const second = candidates[1];
    if (top && (!second || top.matched > second.matched)) {
      chosen = { course1: top.course1, term: top.term };
      console.log(
        `コース自動推定: ${top.course1} (${top.term}) — 名簿一致 ${top.matched}/${top.rosterSize}`,
      );
    } else if (!top) {
      throw new Error(
        `名簿と一致する開講コースがありません。--course "<コース名> <年度>" で対象コースを指定してください`,
      );
    } else {
      const list = candidates
        .slice(0, 5)
        .map((c) => `  ${c.course1} (${c.term}) — 名簿一致 ${c.matched}/${c.rosterSize}`)
        .join("\n");
      throw new Error(
        `コースを一意に推定できません。--course "<コース名> <年度>" で指定してください。候補:\n${list}`,
      );
    }
  }
  if (!offered.some((o) => o.course1 === chosen.course1 && o.term === chosen.term)) {
    throw new Error(`${chosen.course1}(${chosen.term})は開講コース一覧にありません`);
  }

  const plan = planGradeSend(parsed, chosen.course1, chosen.term, entries, {
    domainNormalization: config.domain_normalization,
    sharedIdLocalRule: config.shared_id_local_rule,
  });
  console.log(
    `Importing ${plan.items.length} Moodle grade rows → コース ${chosen.course1} (${chosen.term})`,
  );
  for (const item of plan.items) {
    if (item.kind === "out_of_roster") {
      console.log(
        `  SKIP grade for 共通学生ID=${item.sharedId}: 名簿外(このコースの受講登録にありません)`,
      );
      continue;
    }
    if (item.kind === "cancelled") {
      console.log(
        `  SKIP grade for 共通学生ID=${item.sharedId}: 取消済 (request_id=${item.requestId})。成績通知できません。`,
      );
      continue;
    }
    if (item.kind === "duplicate") {
      console.log(
        `  SKIP grade for 共通学生ID=${item.sharedId}: 既に送信済 (request_id=${item.requestId})。重複送信は防止されました。`,
      );
      continue;
    }
    const message = gradeMessageFor(item, chosen.course1, chosen.term, config.iss, deps.iat);
    const result = await postOne(
      message,
      { 学生ID: item.sharedId.split("@")[0] ?? "" },
      message.aud,
      deps.agreementList,
      deps.privateJwk,
      deps.audit,
      deps.tls,
    );
    result ? ok++ : failed++;
  }
  const count = (k: string): number => plan.items.filter((i) => i.kind === k).length;
  console.log(
    `名簿外スキップ=${count("out_of_roster")} 送信済みスキップ=${count("duplicate")} 取消済みスキップ=${count("cancelled")} 未採点スキップ=${plan.skippedUngraded}`,
  );
  if (plan.rosterMissing.length > 0) {
    const names = plan.rosterMissing
      .map((r) => `${r.sharedId}${r.ungradedInCsv ? "(未採点)" : "(CSV に行なし)"}`)
      .join(", ");
    console.warn(
      `⚠ 名簿にいるのに成績が送られない学生 ${plan.rosterMissing.length} 名: ${names}\n  採点完了後に評定を再エクスポートして取り込めば、送信済みはスキップされ残りだけ送信されます。`,
    );
  }
  return { ok, failed };
}

async function loadClientTls(
  keyPath: string | undefined,
  certPath: string | undefined,
): Promise<ClientTls | undefined> {
  if (!keyPath || !certPath) return undefined;
  const [key, cert] = await Promise.all([readFile(keyPath), readFile(certPath)]);
  return { key, cert };
}

async function postOne(
  message: Message,
  localContext: Record<string, string>,
  recipientIss: string,
  agreementList: Awaited<ReturnType<typeof loadAgreementList>>,
  privateJwk: Awaited<ReturnType<typeof loadPrivateKey>>,
  audit: JsonlAuditTrail,
  tls?: ClientTls,
): Promise<boolean> {
  try {
    const result = await sendMessage(message, recipientIss, {
      agreementList,
      privateJwk,
      tls,
    });
    const jws = result.jws;
    if (result.status >= 200 && result.status < 300) {
      await audit.append({
        ts: Math.floor(Date.now() / 1000),
        direction: "outgoing",
        iss: message.iss,
        request_id: message.request_id,
        msg_type: message.msg_type,
        message,
        jws,
        local_context: localContext,
        recipient_iss: recipientIss,
      });
      console.log(`  ok request_id=${message.request_id} msg_type=${message.msg_type}`);
      return true;
    }
    console.error(
      `  fail status=${result.status} request_id=${message.request_id}: ${JSON.stringify(result.body)}`,
    );
    // We still record the attempted JWS for debugging.
    await audit.append({
      ts: Math.floor(Date.now() / 1000),
      direction: "outgoing",
      iss: message.iss,
      request_id: message.request_id,
      msg_type: message.msg_type,
      message,
      jws,
      local_context: { ...localContext, _failed: String(result.status) },
      recipient_iss: recipientIss,
    });
    return false;
  } catch (e) {
    console.error(
      `  exception request_id=${message.request_id}: ${e instanceof Error ? e.message : String(e)}`,
    );
    // Sign anyway so we have a forensic record.
    const jws = await signMessage(message, privateJwk).catch(() => "");
    if (jws) {
      await audit.append({
        ts: Math.floor(Date.now() / 1000),
        direction: "outgoing",
        iss: message.iss,
        request_id: message.request_id,
        msg_type: message.msg_type,
        message,
        jws,
        local_context: { ...localContext, _exception: String(e) },
        recipient_iss: recipientIss,
      });
    }
    return false;
  }
}

main().catch((e: unknown) => {
  reportCliError(e);
  process.exit(1);
});
