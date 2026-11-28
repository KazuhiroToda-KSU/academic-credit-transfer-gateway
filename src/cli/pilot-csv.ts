/**
 * 大学別 CSV アダプタの CLI(home = サンプル教務システム、host = Moodle)。
 *
 *   pnpm pilot-csv enroll <履修者一覧.csv> <gateway-config.json> [--dry-run]
 *   pnpm pilot-csv cancel <履修取消一覧.csv> <gateway-config.json> [--dry-run]
 *   pnpm pilot-csv grades <Moodle評定.csv> <gateway-config.json> [--course <course1>] [--term <term>] [--dry-run]
 *   pnpm pilot-csv export-moodle-users <出力.csv> <gateway-config.json>
 *   pnpm pilot-csv export-sis-grades <出力.csv> <gateway-config.json>
 *
 * 入力 CSV のエンコーディングは自動判別(UTF-8 / BOM / Shift_JIS)。
 * 出力 CSV は `csv_output_encoding` に従う。
 */
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { JsonlDownloadLog } from "../audit/downloads.js";
import { JsonlAuditTrail } from "../audit/jsonl.js";
import type { AuditEntry } from "../audit/jsonl.js";
import { JsonlMetricsLog, logMetricSafe } from "../audit/metrics.js";
import {
  gradeMessageFor,
  inferCourseCandidates,
  parseMoodleGradeCsv,
  planGradeSend,
} from "../csv/adapters/moodle-grades.js";
import { buildMoodleUserRows, serializeMoodleUserCsv } from "../csv/adapters/moodle-user-upload.js";
import {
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
import { decodeCsvBuffer, encodeCsv } from "../csv/encoding.js";
import { type ClientTls, sendMessage } from "../gateway/client.js";
import {
  loadAgreementList,
  loadCourseMap,
  loadGatewayConfig,
  loadOfferedCourses,
  loadPrivateKey,
  normalizeSharedId,
} from "../gateway/config.js";
import { setWireLogEnabled } from "../gateway/wire-log.js";
import type { Message } from "../messages/index.js";
import { describeSendFailure } from "../ui/pilot-page.js";
import { reportCliError } from "./cli-error.js";

function usage(): never {
  console.error(
    [
      "Usage:",
      "  pnpm pilot-csv enroll <csv> <config.json> [--dry-run]",
      "  pnpm pilot-csv cancel <csv> <config.json> [--dry-run]",
      "  pnpm pilot-csv grades <csv> <config.json> [--course <course1>] [--term <term>] [--dry-run]",
      "  pnpm pilot-csv export-moodle-users <out.csv> <config.json>",
      "  pnpm pilot-csv export-sis-grades <out.csv> <config.json>",
    ].join("\n"),
  );
  process.exit(1);
}

async function loadClientTls(
  keyPath: string | undefined,
  certPath: string | undefined,
): Promise<ClientTls | undefined> {
  if (!keyPath || !certPath) return undefined;
  const [key, cert] = await Promise.all([readFile(keyPath), readFile(certPath)]);
  return { key, cert };
}

interface SendContext {
  agreementList: Awaited<ReturnType<typeof loadAgreementList>>;
  privateJwk: Awaited<ReturnType<typeof loadPrivateKey>>;
  audit: JsonlAuditTrail;
  tls?: ClientTls;
  metricsLog?: JsonlMetricsLog;
  iss: string;
  role?: "home" | "host";
}

async function postOne(
  message: Message,
  localContext: Record<string, string>,
  recipientIss: string,
  ctx: SendContext,
): Promise<boolean> {
  try {
    const result = await sendMessage(message, recipientIss, {
      agreementList: ctx.agreementList,
      privateJwk: ctx.privateJwk,
      tls: ctx.tls,
    });
    if (result.status >= 200 && result.status < 300) {
      await ctx.audit.append({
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
      console.log(`  ok request_id=${message.request_id} msg_type=${message.msg_type}`);
      await logMetricSafe(ctx.metricsLog, {
        gw: ctx.iss,
        role: ctx.role,
        event: "message_sent",
        msg_type: message.msg_type,
        request_id: message.request_id,
        peer: recipientIss,
        ...("target_course_id" in message
          ? { course1: message.target_course_id, term: message.target_term }
          : {}),
      });
      return true;
    }
    console.error(
      `  FAIL request_id=${message.request_id}: ${describeSendFailure(result.status, result.body)}`,
    );
    await logMetricSafe(ctx.metricsLog, {
      gw: ctx.iss,
      role: ctx.role,
      event: "send_failed",
      msg_type: message.msg_type,
      request_id: message.request_id,
      peer: recipientIss,
      status: result.status,
    });
    return false;
  } catch (e) {
    console.error(`  FAIL request_id=${message.request_id}: ${(e as Error).message}`);
    return false;
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const [command, fileArg, configArg] = argv;
  if (!command || !fileArg || !configArg) usage();
  const dryRun = argv.includes("--dry-run");
  const flag = (name: string): string | undefined => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };

  const config = await loadGatewayConfig(configArg);
  setWireLogEnabled(config.wire_log_stdout);
  const [privateJwk, agreementList] = await Promise.all([
    loadPrivateKey(config.private_key_path),
    loadAgreementList(config.agreement_list_path),
  ]);
  const audit = new JsonlAuditTrail(config.audit_trail_path);
  const tls = await loadClientTls(config.tls_key_path, config.tls_cert_path);
  const { dirname: pdirname, join: pjoin } = await import("node:path");
  const metricsLog = new JsonlMetricsLog(
    config.metrics_log_path ?? pjoin(pdirname(config.audit_trail_path), "metrics.jsonl"),
  );
  const ctx: SendContext = {
    agreementList,
    privateJwk,
    audit,
    tls,
    metricsLog,
    iss: config.iss,
    role: config.role,
  };
  const nameOf = (iss: string): string =>
    agreementList.members.find((m) => m.iss === iss)?.name ?? iss;

  switch (command) {
    case "enroll": {
      if (!config.course_map_path || !config.shared_id_domain) {
        console.error("ERROR: course_map_path と shared_id_domain の設定が必要です(home 側)");
        process.exit(1);
      }
      const courseMap = await loadCourseMap(config.course_map_path);
      const text = decodeCsvBuffer(await readFile(fileArg));
      const { rows, errors: parseErrors } = parseSisEnrollmentCsv(text);
      const { built, errors: mapErrors } = buildEnrollmentsFromSisRows(rows, {
        sendStudentName: config.send_student_name,
        sharedIdLocalRule: config.shared_id_local_rule,
        iss: config.iss,
        sharedIdDomain: config.shared_id_domain,
        courseMap,
      });
      for (const err of [...parseErrors, ...mapErrors]) {
        console.error(`  SKIP ${err.line} 行目: ${err.message}`);
      }
      console.log(
        `受講登録 ${built.length} 件を送信します(スキップ ${parseErrors.length + mapErrors.length} 件)`,
      );
      if (dryRun) {
        for (const b of built) {
          console.log(
            `  [dry-run] ${b.message.student_shared_id} → ${b.message.aud} ${b.message.target_course_id} (${b.message.target_term})`,
          );
        }
        return;
      }
      // 送信済み(未取消)の重複はスキップ — 同じ CSV の再実行が安全。
      const plan = planEnrollmentSend(built, await audit.readAll());
      let ok = 0;
      let failed = 0;
      let dup = 0;
      for (const b of plan) {
        if (b.kind === "duplicate") {
          dup++;
          console.log(
            `  SKIP enrollment for 学籍番号=${b.local_context.学生ID} → ${b.message.aud} ${b.message.target_course_id} (${b.message.target_term}): 既に送信済 (request_id=${b.priorRequestId})。重複送信は防止されました。`,
          );
          continue;
        }
        (await postOne(b.message, b.local_context, b.message.aud, ctx)) ? ok++ : failed++;
      }
      console.log(`Done. sent=${ok} failed=${failed} 送信済みスキップ=${dup}`);
      if (failed > 0) process.exit(2);
      return;
    }

    case "cancel": {
      if (!config.course_map_path || !config.shared_id_domain) {
        console.error("ERROR: course_map_path と shared_id_domain の設定が必要です(home 側)");
        process.exit(1);
      }
      const courseMap = await loadCourseMap(config.course_map_path);
      const text = decodeCsvBuffer(await readFile(fileArg));
      const { rows, errors: parseErrors } = parseSisWithdrawalCsv(text);
      for (const err of parseErrors) {
        console.error(`  SKIP ${err.line} 行目: ${err.message}`);
      }
      const entries = await audit.readAll();
      const plan = planCancellations(rows, entries, {
        iss: config.iss,
        sharedIdDomain: config.shared_id_domain,
        courseMap,
        sharedIdLocalRule: config.shared_id_local_rule,
      });
      const count = (k: string): number => plan.filter((i) => i.kind === k).length;
      console.log(
        `取消計画: 送信 ${count("cancel")} 件 / 取消済み ${count("already_cancelled")} 件 / ` +
          `成績確定済み(不可) ${count("completed")} 件 / 受講登録なし ${count("no_enrollment")} 件 / ` +
          `対応表なし ${count("unmapped")} 件`,
      );
      for (const item of plan) {
        if (item.kind === "completed") {
          console.error(`  ⚠ ${item.studentNo}: 成績確定済みのため取消できません`);
        } else if (item.kind === "no_enrollment") {
          console.error(`  ⚠ ${item.studentNo}: 対応する送信済み受講登録がありません`);
        } else if (item.kind === "unmapped") {
          console.error(`  ⚠ ${item.studentNo}: course_key がコース対応表にありません`);
        }
      }
      if (dryRun) {
        for (const item of plan) {
          if (item.kind !== "cancel") continue;
          console.log(
            `  [dry-run] ${item.sharedId} ${item.course1} (${item.term}) 理由=${item.reason}`,
          );
        }
        return;
      }
      let ok = 0;
      let failed = 0;
      for (const item of plan) {
        if (item.kind !== "cancel") continue;
        const message = cancellationMessageFor(item, config.iss);
        (await postOne(message, { 学生ID: item.studentNo }, message.aud, ctx)) ? ok++ : failed++;
      }
      console.log(`Done. sent=${ok} failed=${failed}`);
      if (failed > 0) process.exit(2);
      return;
    }

    case "grades": {
      if (!config.offered_courses_path) {
        console.error("ERROR: offered_courses_path の設定が必要です(host 側)");
        process.exit(1);
      }
      const offered = await loadOfferedCourses(config.offered_courses_path);
      const text = decodeCsvBuffer(await readFile(fileArg));
      const parsed = parseMoodleGradeCsv(text);
      for (const err of parsed.errors) {
        console.error(`  SKIP ${err.line} 行目: ${err.message}`);
      }
      const entries = await audit.readAll();
      const normalizedIds = parsed.rows.map((r) =>
        normalizeSharedId(r.email, config.domain_normalization, config.shared_id_local_rule),
      );

      // コース確認: --course 指定が無ければ名簿突合で自動推定。
      let course1 = flag("--course");
      let term = flag("--term");
      if (!course1) {
        const candidates = inferCourseCandidates(normalizedIds, entries, offered);
        if (
          candidates.length === 1 ||
          (candidates[0] && candidates[1] && candidates[0].matched > candidates[1].matched)
        ) {
          course1 = candidates[0]?.course1;
          term = term ?? candidates[0]?.term;
          console.log(
            `コース自動推定: ${course1} (${term}) — 名簿一致 ${candidates[0]?.matched}/${candidates[0]?.rosterSize}`,
          );
        } else if (candidates.length > 1) {
          console.error("コースを一意に推定できません。--course で指定してください:");
          for (const c of candidates) {
            console.error(
              `  --course "${c.course1}" (${c.term}) 名簿一致 ${c.matched}/${c.rosterSize}`,
            );
          }
          process.exit(1);
        } else {
          console.error(
            "名簿(受信済み受講登録)と一致する開講コースがありません。--course と --term で指定できます:",
          );
          for (const o of offered) console.error(`  --course "${o.course1}" --term "${o.term}"`);
          process.exit(1);
        }
      }
      if (!course1) usage();
      if (!term) {
        term = offered.find((o) => o.course1 === course1)?.term;
      }
      if (!term) {
        console.error(`ERROR: コース「${course1}」が開講コース一覧にありません`);
        process.exit(1);
      }
      if (!offered.some((o) => o.course1 === course1 && o.term === term)) {
        console.error(`ERROR: ${course1} (${term}) は開講コース一覧にありません`);
        process.exit(1);
      }

      const plan = planGradeSend(parsed, course1, term, entries, {
        domainNormalization: config.domain_normalization,
        sharedIdLocalRule: config.shared_id_local_rule,
      });

      const counts = new Map<string, number>();
      for (const item of plan.items) counts.set(item.kind, (counts.get(item.kind) ?? 0) + 1);
      console.log(
        `送信計画: 送信 ${counts.get("send") ?? 0} 件 / ` +
          `名簿外スキップ ${counts.get("out_of_roster") ?? 0} 件 / 送信済み ${counts.get("duplicate") ?? 0} 件 / ` +
          `取消済 ${counts.get("cancelled") ?? 0} 件 / 未採点スキップ ${plan.skippedUngraded} 件`,
      );
      for (const r of plan.rosterMissing) {
        console.log(
          r.ungradedInCsv
            ? `  ⚠ 未採点のため今回送信されない: ${r.sharedId}(採点後に再取り込みで送信)`
            : `  ⚠ 名簿にいるが成績が CSV に無い: ${r.sharedId}(採点後に再取り込みで送信)`,
        );
      }
      if (dryRun) return;

      let ok = 0;
      let failed = 0;
      for (const item of plan.items) {
        if (item.kind !== "send") continue;
        const message = gradeMessageFor(item, course1, term, config.iss);
        (await postOne(message, { 学生ID: item.sharedId.split("@")[0] ?? "" }, message.aud, ctx))
          ? ok++
          : failed++;
      }
      console.log(`Done. sent=${ok} failed=${failed}`);
      if (failed > 0) process.exit(2);
      return;
    }

    case "export-moodle-users": {
      const entries = await audit.readAll();
      const rows = buildMoodleUserRows(entries, { institutionNameOf: nameOf });
      const csv = serializeMoodleUserCsv(rows);
      await writeFile(fileArg, encodeCsv(csv, config.csv_output_encoding));
      // UI と同様にダウンロード済みを記録し、ダッシュボードの
      // 「要CSVダウンロード」を解消する(CLI は常に全件出力のまま)。
      await markDownloaded(config, entries, "enrollment_confirmation", "moodle-users");
      console.log(`wrote ${fileArg} (${rows.length} 行, ${config.csv_output_encoding})`);
      return;
    }

    case "export-sis-grades": {
      if (!config.course_map_path) {
        console.error("ERROR: course_map_path の設定が必要です(home 側)");
        process.exit(1);
      }
      const courseMap = await loadCourseMap(config.course_map_path);
      const entries = await audit.readAll();
      const { rows, unmappedCourses } = buildSisGradeRows(entries, courseMap, undefined, {
        referenceColumns: config.grade_csv_reference_columns,
      });
      for (const c of unmappedCourses) {
        console.error(`  ⚠ コース対応表に無いコース: ${c}(course_key・term_code が空欄になります)`);
      }
      const csv = serializeSisGradeCsv(rows);
      await writeFile(fileArg, encodeCsv(csv, config.csv_output_encoding));
      // ダウンロード済みを記録(ダッシュボードの表示解消)。
      await markDownloaded(config, entries, "grade_report", "sis-grades");
      console.log(`wrote ${fileArg} (${rows.length} 行, ${config.csv_output_encoding})`);
      return;
    }

    default:
      usage();
  }
}

/**
 * CLI エクスポートでもダッシュボードの「要CSVダウンロード」を解消する
 * ため、UI と同じダウンロードログに記録する。
 */
export async function markDownloaded(
  config: { audit_trail_path: string },
  entries: readonly AuditEntry[],
  msgType: "enrollment_confirmation" | "grade_report" | "enrollment_cancellation",
  kind: string,
): Promise<void> {
  const log = new JsonlDownloadLog(join(dirname(config.audit_trail_path), "downloads.jsonl"));
  const ts = Math.floor(Date.now() / 1000);
  for (const en of entries) {
    if (en.direction !== "incoming" || en.msg_type !== msgType) continue;
    await log.append({ ts, request_id: en.request_id, msg_type: en.msg_type, kind });
  }
}

// スクリプトとして直接実行されたときだけ main を起動する
// (テスト等からの import では走らせない)。
const isDirectRun =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) {
  main().catch((e: unknown) => {
    reportCliError(e);
    process.exit(1);
  });
}
