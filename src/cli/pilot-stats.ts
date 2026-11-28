#!/usr/bin/env tsx
/**
 * 論文用メトリクスの集計 — metrics.jsonl(個人情報なし)から匿名の
 * 集計値だけを出力する。各大学(または運用を支援する組織)が手元で実行し、
 * 出力(Markdown / JSON)だけを共有すればよい。
 *
 *   pnpm pilot-stats <metrics.jsonl> [<metrics.jsonl> ...] [--json]
 *
 * 複数ファイル(home / host)を渡せば結合して集計する(各イベントに
 * gw が刻印されているため出所は失われない)。
 */
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import type { MetricRecord } from "../audit/metrics.js";

function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)] ?? null;
}

function fmtDur(sec: number | null): string {
  if (sec === null) return "—";
  if (sec < 3600) return `${(sec / 60).toFixed(1)} 分`;
  if (sec < 86400) return `${(sec / 3600).toFixed(1)} 時間`;
  return `${(sec / 86400).toFixed(1)} 日`;
}

export interface PilotStats {
  period: { from: string; to: string } | null;
  gateways: string[];
  messages: {
    sent: Record<string, number>;
    accepted: Record<string, number>;
    send_failed: Record<string, number>;
    rejected: Record<string, number>;
  };
  workflows: {
    enrollments_sent: number;
    grades_completed: number;
    completion_rate: string;
    lead_time_sec: { p50: number | null; p90: number | null; max: number | null };
    by_course: Record<string, { enrollments: number; grades: number }>;
  };
  course_confirm: { total: number; auto: number; manual: number; auto_rate: string };
  csv_plans: Record<string, Record<string, number>>;
  exports: Record<string, { count: number; rows: number }>;
}

export function aggregate(records: MetricRecord[]): PilotStats {
  const inc = (obj: Record<string, number>, key: string, n = 1) => {
    obj[key] = (obj[key] ?? 0) + n;
  };
  const messages: PilotStats["messages"] = {
    sent: {},
    accepted: {},
    send_failed: {},
    rejected: {},
  };
  const byCourse: Record<string, { enrollments: number; grades: number }> = {};
  const enrollSentAt = new Map<string, number>(); // request_id → home 送信 ts
  const gradeDoneAt = new Map<string, number>(); // request_id → home 受理 ts
  let confirmTotal = 0;
  let confirmAuto = 0;
  const csvPlans: Record<string, Record<string, number>> = {};
  const exportsAgg: Record<string, { count: number; rows: number }> = {};
  const gws = new Set<string>();
  let tsMin = Number.POSITIVE_INFINITY;
  let tsMax = 0;

  for (const r of records) {
    gws.add(r.gw);
    if (r.ts < tsMin) tsMin = r.ts;
    if (r.ts > tsMax) tsMax = r.ts;
    const mt = r.msg_type ?? "unknown";
    switch (r.event) {
      case "message_sent":
        inc(messages.sent, mt);
        if (mt === "enrollment_confirmation" && r.request_id) {
          enrollSentAt.set(r.request_id, r.ts);
          if (r.course1) {
            byCourse[r.course1] ??= { enrollments: 0, grades: 0 };
            const c = byCourse[r.course1];
            if (c) c.enrollments += 1;
          }
        }
        break;
      case "message_accepted":
        inc(messages.accepted, mt);
        if (mt === "grade_report" && r.request_id) {
          gradeDoneAt.set(r.request_id, r.ts);
          if (r.course1) {
            byCourse[r.course1] ??= { enrollments: 0, grades: 0 };
            const c = byCourse[r.course1];
            if (c) c.grades += 1;
          }
        }
        break;
      case "send_failed":
        inc(messages.send_failed, r.error ?? `http_${r.status ?? "?"}`);
        break;
      case "message_rejected":
        inc(messages.rejected, r.error ?? "unknown");
        break;
      case "course_confirm":
        confirmTotal += 1;
        if (r.auto) confirmAuto += 1;
        break;
      case "csv_plan": {
        const key = r.plan_kind ?? "unknown";
        csvPlans[key] ??= {};
        const bucket = csvPlans[key];
        if (bucket) {
          for (const [k, v] of Object.entries(r.counts ?? {})) inc(bucket, k, v);
        }
        break;
      }
      case "university_export": {
        const key = r.plan_kind ?? "unknown";
        exportsAgg[key] ??= { count: 0, rows: 0 };
        const ex = exportsAgg[key];
        if (ex) {
          ex.count += 1;
          ex.rows += r.rows ?? 0;
        }
        break;
      }
    }
  }

  const leads: number[] = [];
  for (const [rid, sentTs] of enrollSentAt) {
    const doneTs = gradeDoneAt.get(rid);
    if (doneTs !== undefined && doneTs >= sentTs) leads.push(doneTs - sentTs);
  }
  leads.sort((a, b) => a - b);
  const enrollments = enrollSentAt.size;
  const completed = leads.length;

  return {
    period:
      tsMax > 0
        ? {
            from: new Date(tsMin * 1000).toISOString(),
            to: new Date(tsMax * 1000).toISOString(),
          }
        : null,
    gateways: [...gws].sort(),
    messages,
    workflows: {
      enrollments_sent: enrollments,
      grades_completed: completed,
      completion_rate: enrollments > 0 ? `${((completed / enrollments) * 100).toFixed(1)}%` : "—",
      lead_time_sec: {
        p50: percentile(leads, 50),
        p90: percentile(leads, 90),
        max: leads.length > 0 ? (leads[leads.length - 1] ?? null) : null,
      },
      by_course: byCourse,
    },
    course_confirm: {
      total: confirmTotal,
      auto: confirmAuto,
      manual: confirmTotal - confirmAuto,
      auto_rate: confirmTotal > 0 ? `${((confirmAuto / confirmTotal) * 100).toFixed(1)}%` : "—",
    },
    csv_plans: csvPlans,
    exports: exportsAgg,
  };
}

function renderMarkdown(s: PilotStats): string {
  const kv = (obj: Record<string, number>): string =>
    Object.entries(obj)
      .map(([k, v]) => `${k}: ${v}`)
      .join("、") || "(なし)";
  const lines = [
    "# Pilot メトリクス集計(個人情報なし)",
    "",
    `- 期間: ${s.period ? `${s.period.from} 〜 ${s.period.to}` : "—"}`,
    `- Gateway: ${s.gateways.join("、")}`,
    "",
    "## メッセージ",
    `- 送信成功: ${kv(s.messages.sent)}`,
    `- 受理: ${kv(s.messages.accepted)}`,
    `- 送信失敗(コード別): ${kv(s.messages.send_failed)}`,
    `- 受信拒否(ガード発動・コード別): ${kv(s.messages.rejected)}`,
    "",
    "## ワークフロー",
    `- 受講登録: ${s.workflows.enrollments_sent} 件 / 成績返却完了: ${s.workflows.grades_completed} 件(完了率 ${s.workflows.completion_rate})`,
    `- 受講登録→成績のリードタイム: 中央値 ${fmtDur(s.workflows.lead_time_sec.p50)} / p90 ${fmtDur(s.workflows.lead_time_sec.p90)} / 最大 ${fmtDur(s.workflows.lead_time_sec.max)}`,
    ...Object.entries(s.workflows.by_course).map(
      ([c, v]) => `  - ${c}: 受講登録 ${v.enrollments} / 成績 ${v.grades}`,
    ),
    "",
    "## コース確認(B 操作)",
    `- 実行 ${s.course_confirm.total} 回 / 自動推定どおり ${s.course_confirm.auto} 回(自動化率 ${s.course_confirm.auto_rate})/ 手動変更 ${s.course_confirm.manual} 回`,
    "",
    "## CSV 取り込みの内訳",
    ...Object.entries(s.csv_plans).map(([k, v]) => `- ${k}: ${kv(v)}`),
    "",
    "## 大学様式エクスポート",
    ...Object.entries(s.exports).map(([k, v]) => `- ${k}: ${v.count} 回・計 ${v.rows} 行`),
    "",
  ];
  return lines.join("\n");
}

async function main(): Promise<void> {
  const args = process.argv.slice(2).filter((a) => a !== "--json");
  const asJson = process.argv.includes("--json");
  if (args.length === 0) {
    console.error("Usage: pnpm pilot-stats <metrics.jsonl> [<metrics.jsonl> ...] [--json]");
    process.exit(1);
  }
  const records: MetricRecord[] = [];
  for (const f of args) {
    const text = await readFile(f, "utf8");
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      records.push(JSON.parse(line) as MetricRecord);
    }
  }
  const stats = aggregate(records);
  console.log(asJson ? JSON.stringify(stats, null, 2) : renderMarkdown(stats));
}

// スクリプトとして直接実行されたときだけ main を起動する
// (テスト等からの import では走らせない)。
const isDirectRun =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) {
  main().catch((e: unknown) => {
    console.error(e);
    process.exit(1);
  });
}
