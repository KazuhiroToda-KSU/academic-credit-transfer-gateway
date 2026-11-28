/**
 * Strict CSV header validation. Throws if:
 *  - any expected column is missing
 *  - any unexpected column is present
 *
 * Catches the common mistake of uploading e.g. an `enrollment.csv` while
 * the UI dropdown still says "履修照会 (inquiry_request)" — without this
 * check, zod's default lax parsing would silently treat shared columns
 * (`学生ID`, `コースID`, `年度`) as if they belonged to the wrong kind
 * and produce nonsense rows.
 */
export function validateCsvHeaders(
  actual: readonly string[],
  expected: readonly string[],
  csvKindLabel: string,
): void {
  const actualSet = new Set(actual);
  const expectedSet = new Set(expected);
  const missing = expected.filter((c) => !actualSet.has(c));
  const extra = actual.filter((c) => !expectedSet.has(c));
  if (missing.length === 0 && extra.length === 0) return;
  const parts: string[] = [];
  if (missing.length > 0) parts.push(`不足列: ${missing.join(", ")}`);
  if (extra.length > 0) parts.push(`想定外の列: ${extra.join(", ")}`);
  throw new Error(
    `${csvKindLabel} の CSV ヘッダが不正です (${parts.join(
      "; ",
    )})。メッセージ種別の選択と CSV ファイルが一致しているか確認してください。期待される列: ${expected.join(
      ", ",
    )}`,
  );
}
