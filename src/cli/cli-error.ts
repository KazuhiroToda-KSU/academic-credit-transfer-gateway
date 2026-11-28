/**
 * CLI エントリポイント共通のエラー表示。
 *
 * 業務エラー(CSV バリデーション・ファイル不在等)は担当者向けの
 * メッセージだけを表示し、スタックトレースは出さない。
 * 調査用の従来表示は環境変数 DEBUG=1 で有効化。
 */
export function reportCliError(e: unknown): void {
  if (process.env.DEBUG) {
    console.error(e);
    return;
  }
  const err = e as NodeJS.ErrnoException;
  if (err && err.code === "ENOENT" && typeof err.path === "string") {
    console.error(`Error: ファイルが見つかりません: ${err.path}`);
    console.error("  Docker で実行している場合、パスはコンテナ内のものです。手元で作成した CSV は");
    console.error(
      "  `docker compose cp <ファイル> univ-a:/tmp/` 等でコンテナへコピーし、そのパスを指定してください。",
    );
    return;
  }
  if (e instanceof Error) {
    console.error(`Error: ${e.message}`);
    return;
  }
  console.error(e);
}
