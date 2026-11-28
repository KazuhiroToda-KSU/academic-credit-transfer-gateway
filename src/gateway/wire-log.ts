/**
 * Gateway 間の全やり取り(送信・受信・応答)を標準出力へ整形出力する
 * 実証実験用ログ。`GatewayConfig.wire_log_stdout: true` で有効化し、
 * プロセス起動時(start-gateway / CLI main)に一度だけ設定する。
 *
 * 注意: payload には共通学生ID(および氏名送信を有効化した協定では
 * 氏名)が含まれる。個人情報を含まない `metrics_log_path` とは別物で、
 * docker compose logs 等での動作確認・突合を目的とする。既定は無効。
 */

let enabled = false;

export function setWireLogEnabled(value: boolean): void {
  enabled = value;
}

export function isWireLogEnabled(): boolean {
  return enabled;
}

/** 1 イベントを `[wire]` プレフィックス付きで出力する(無効時は no-op)。 */
export function wireLog(...lines: string[]): void {
  if (!enabled) return;
  for (const line of lines) {
    console.log(`[wire] ${line}`);
  }
}
