#!/usr/bin/env tsx
/**
 * Generate a grade CSV that is GUARANTEED to correlate with the host
 * Gateway's current audit: reads the incoming enrollment_confirmation
 * entries for a term and emits one grade row per enrollment, using the
 * exact temp 学生ID / コースID / 年度 the Gateway assigned.
 *
 * Fixes the recurring demo/test failure where pre-generated grade CSVs
 * (fixed T-NNN ranges) stop correlating the moment the phases are run in
 * a different order — the temp-ID counter is global, so any deviation
 * shifts every subsequent ID. Generating FROM the audit removes the
 * order dependency entirely.
 *
 * Cancelled enrollments are included on purpose: sending their rows
 * demonstrates the 取消済 rejection (they fail with "成績通知できません"
 * while the rest send) — which is exactly the cancellation use case.
 *
 * Scores are deterministic per 学生ID (test data; real operation uses the
 * Moodle grade export instead).
 *
 * Usage:
 *   pnpm generate-grades-from-audit <gateway-config.json> <年度> [--out <file>]
 * Example:
 *   pnpm generate-grades-from-audit examples/configs/univ-b.example.json 2026
 */
import { readFile, writeFile } from "node:fs/promises";
import { JsonlAuditTrail } from "../audit/jsonl.js";
import { GatewayConfig } from "../gateway/config.js";
import { reportCliError } from "./cli-error.js";

function parseArgs(argv: string[]): { configFile: string; term: string; out?: string } {
  const positional: string[] = [];
  let out: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--out") {
      out = argv[++i];
    } else if (a) {
      positional.push(a);
    }
  }
  const [configFile, term] = positional;
  if (!configFile || !term) {
    console.error(
      "Usage: pnpm generate-grades-from-audit <gateway-config.json> <年度> [--out <file>]",
    );
    process.exit(1);
  }
  return { configFile, term, out };
}

/** Deterministic 60–95 score from the 学生ID string (stable across runs). */
function scoreFor(studentId: string): number {
  let h = 0;
  for (const ch of studentId) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return 60 + (h % 36);
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const config = GatewayConfig.parse(JSON.parse(await readFile(args.configFile, "utf8")));
  const audit = new JsonlAuditTrail(config.audit_trail_path);
  const entries = await audit.readAll();

  const rows: string[] = [];
  for (const e of entries) {
    if (e.direction !== "incoming" || e.msg_type !== "enrollment_confirmation") continue;
    if (e.message.msg_type !== "enrollment_confirmation") continue;
    if (e.message.target_term !== args.term) continue;
    const sid = e.local_context?.学生ID ?? "";
    if (!sid) continue;
    // v2: 氏名は wire に乗らないため列は blank。
    const sei = "";
    const mei = "";
    const course = e.message.target_course_id;
    const score = scoreFor(sid);
    rows.push(
      `${e.iss},${sid},${sei},${mei},${course} Completion,${course},${course},${args.term},${score},自動生成テストデータ,sha256:auto-${sid},2,${score >= 60}`,
    );
  }

  if (rows.length === 0) {
    console.error(
      `年度=${args.term} の受信済み受講登録が audit にありません (${config.audit_trail_path})`,
    );
    process.exit(1);
  }

  const csv = `相手機関,学生ID,姓,名,バッジ名,コースID,コース名,年度,素点,フィードバック,ハッシュ,単位数,合否\n${rows.join("\n")}\n`;
  const outPath = args.out ?? `data/grades-${args.term}-from-audit.csv`;
  await writeFile(outPath, csv, "utf8");
  console.log(`Wrote ${outPath} (${rows.length} rows, term=${args.term})`);
  console.log("この CSV は audit の temp 学生ID をそのまま使うため、必ず相関します。");
  console.log(
    "取消済みの受講も含まれます — 送信すると該当行だけ「取消済」で弾かれます (想定どおり)。",
  );
}

main().catch((e: unknown) => {
  reportCliError(e);
  process.exit(1);
});
