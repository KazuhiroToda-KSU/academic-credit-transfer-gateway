import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";

/**
 * 論文用メトリクスログ (`metrics.jsonl`) — **個人情報を含まない**ことを
 * 設計上の不変条件とする、プロトコル/運用イベントの追記専用 JSONL。
 *
 * 目的: 実証実験の結果を定量的に評価する際、各大学(または運用を支援する組織)
 * から**このファイルだけを回収すれば**定量評価ができる状態にする。
 * audit.jsonl(ワイヤ上のメッセージ = 共通学生ID・素点を含む)や
 * ダウンロード CSV は回収対象にしない。
 *
 * 記録してよいもの: タイムスタンプ / イベント種別 / メッセージ種別 /
 * エラーコード / コース名・年度(公開情報) / 件数 / request_id
 * (乱数 UUID — このファイル単体では個人と結びつかない) / 相手機関 iss。
 *
 * 記録してはならないもの: 学籍番号・ePPN・メールアドレス・氏名・素点。
 * フィールドを追加するときはこの不変条件を守ること。
 *
 * 全イベントに自機関 `gw` と `role` を刻印するため、複数 Gateway の
 * ファイルを単純結合(cat)しても出所を失わない。
 */
export interface MetricRecord {
  /** Unix epoch seconds. */
  ts: number;
  /** 自機関の iss(結合後の出所識別)。 */
  gw: string;
  /** 自機関の運用ロール。 */
  role?: "home" | "host";
  /**
   * イベント種別:
   * - `message_sent`      送信成功(相手 GW が検証・受理)
   * - `send_failed`       送信失敗(相手 GW の拒否 or 通信エラー)
   * - `message_accepted`  受信・検証・受理
   * - `message_rejected`  受信したが検証で拒否(error にコード)
   * - `course_confirm`    成績取り込みのコース確認(自動推定 vs 選択)
   * - `csv_plan`          取り込み CSV の計画内訳(送信/スキップ件数)
   * - `university_export` 大学様式 CSV の出力(行数のみ)
   */
  event:
    | "message_sent"
    | "send_failed"
    | "message_accepted"
    | "message_rejected"
    | "course_confirm"
    | "csv_plan"
    | "university_export";
  /** プロトコルメッセージ種別(該当時)。 */
  msg_type?: string;
  /** ワークフロー相関 ID(乱数 UUID)。リードタイム集計用。 */
  request_id?: string;
  /** 相手機関の iss(送信先/検証済み送信元)。 */
  peer?: string;
  /** 拒否・失敗時のエラーコード(course_not_offered 等)/ HTTP status。 */
  error?: string;
  status?: number;
  /** コース(course1)・年度 — 公開情報のみ。 */
  course1?: string;
  term?: string;
  /** course_confirm: 自動推定されたコースと、実際に選ばれたコース。 */
  inferred_course1?: string;
  chosen_course1?: string;
  /** course_confirm: 自動推定がそのまま採用されたか。 */
  auto?: boolean;
  /** course_confirm: 名簿一致数 / 名簿サイズ。 */
  matched?: number;
  roster_size?: number;
  /** csv_plan: 取り込み種別 (enroll / cancel / grades)。 */
  plan_kind?: string;
  /** csv_plan / university_export: 件数内訳。 */
  counts?: Record<string, number>;
  rows?: number;
}

/** 追記専用の論文用メトリクスログ。 */
export class JsonlMetricsLog {
  constructor(public readonly path: string) {}

  async append(record: MetricRecord): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    await appendFile(this.path, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
  }
}

/**
 * メトリクス記録の失敗で業務操作を落とさないためのラッパ。
 * (記録はベストエフォート — 失敗は握りつぶし、標準エラーにだけ出す)
 */
export async function logMetricSafe(
  log: JsonlMetricsLog | undefined,
  record: Omit<MetricRecord, "ts">,
): Promise<void> {
  if (!log) return;
  try {
    await log.append({ ts: Math.floor(Date.now() / 1000), ...record });
  } catch (err) {
    console.error(`[metrics] append failed: ${(err as Error).message}`);
  }
}
