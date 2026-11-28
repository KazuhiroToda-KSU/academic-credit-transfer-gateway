import { stringify } from "csv-stringify/sync";
import type { AuditEntry } from "../../audit/jsonl.js";

/**
 * 出力アダプタ: Moodle user upload 形式(提供大学 (host) の LMS、7 列)。
 *
 * - メッセージから: username(= student_shared_id)・course1(=
 *   target_course_id そのまま)・group1(機関名+年度から生成)
 * - 固定値: email = dummy、auth = shibboleth(フェデレーションでの
 *   ログイン時に IdP の属性で更新される想定)
 * - 氏名: 送信側が氏名連携 (`send_student_name`) を有効にした受講登録は
 *   `student_display_name` を持つ。その場合のみ firstname / lastname を
 *   分割して埋める(先頭トークン=lastname(姓)、残り=firstname(名)。
 *   分割不能なら lastname に全部)。無ければ "dummy"。
 */
export const MOODLE_USER_COLUMNS = [
  "username",
  "firstname",
  "lastname",
  "email",
  "auth",
  "course1",
  "group1",
] as const;

export interface MoodleUserUploadOptions {
  /** Resolve an institution display name from its iss (trust list). */
  institutionNameOf: (iss: string) => string;
  /** email 列の固定値。 */
  emailPlaceholder?: string;
}

export function buildMoodleUserRows(
  entries: readonly AuditEntry[],
  opts: MoodleUserUploadOptions,
  /** 出力対象の request_id 集合(未指定なら全件)。未処理分のみ出力に使う。 */
  onlyRequestIds?: ReadonlySet<string>,
): Record<(typeof MOODLE_USER_COLUMNS)[number], string>[] {
  const rows: Record<(typeof MOODLE_USER_COLUMNS)[number], string>[] = [];
  for (const en of entries) {
    if (en.direction !== "incoming" || en.msg_type !== "enrollment_confirmation") continue;
    if (onlyRequestIds && !onlyRequestIds.has(en.request_id)) continue;
    const m = en.message;
    if (m.msg_type !== "enrollment_confirmation") continue;
    // Moodle は firstname/lastname が空だと登録できないため、氏名が無い
    // 場合は "dummy" を入れる(ログイン時に IdP の属性で更新される想定)。
    const [sei = "", ...rest] = (m.student_display_name ?? "").split(/[\s　]+/);
    rows.push({
      username: m.student_shared_id,
      firstname: rest.join(" ") || "dummy",
      lastname: sei || "dummy",
      email: opts.emailPlaceholder ?? "dummy@example.invalid",
      auth: "shibboleth",
      course1: m.target_course_id,
      group1: `${opts.institutionNameOf(en.iss)}（${m.target_term}）`,
    });
  }
  return rows;
}

export function serializeMoodleUserCsv(
  rows: readonly Record<(typeof MOODLE_USER_COLUMNS)[number], string>[],
): string {
  return stringify(rows as Record<string, string>[], {
    // CRLF で出力する。
    record_delimiter: "\r\n",
    header: true,
    columns: [...MOODLE_USER_COLUMNS],
    bom: false,
    // Values chosen by the partner must not be read as spreadsheet formulas.
    escape_formulas: true,
  });
}
