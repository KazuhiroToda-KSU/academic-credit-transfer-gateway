import { stringify } from "csv-stringify/sync";
import type { AuditEntry } from "../../audit/jsonl.js";
import type { CourseMap } from "../../gateway/config.js";

/**
 * 出力アダプタ: サンプル教務システム (Sample SIS) の成績取り込み。
 *
 * Sample SIS は架空の教務システムである(`spec/sample-sis-format.md`)。
 * 受信した `grade_report` を、在籍大学 (home) の教務システムが取り込める
 * CSV に書き出す層の例として置いている。
 *
 * 列 (ヘッダ行あり、RFC 4180 に従い CRLF 区切り):
 *
 *   student_no, course_key, academic_year, term_code, score,
 *   course_code, course_title, student_name
 *
 * - 取り込みキー: `student_no`(送信時に控えた元の学籍番号)、`course_key`・
 *   `term_code`(コース対応表から逆引き)、`academic_year`(target_term)
 * - 値: `score`(素点。評語への換算は教務システム側の責務で、Gateway は
 *   決めない)
 * - 参考列: `course_code`・`course_title`・`student_name` —
 *   `grade_csv_reference_columns` が有効なときだけ埋める。既定は空欄
 * - 氏名の出所: grade_report は氏名を運ばないため、home 自身が送信した
 *   `enrollment_confirmation` の `student_display_name` を、同じ
 *   ワークフロー (request_id) から転記する
 *
 * 出力の文字コードは呼び出し側で `encodeCsv` が決める
 * (`GatewayConfig.csv_output_encoding`)。
 */
export const SIS_GRADE_COLUMNS = [
  "student_no",
  "course_key",
  "academic_year",
  "term_code",
  "score",
  "course_code",
  "course_title",
  "student_name",
] as const;

type SisGradeRow = Record<(typeof SIS_GRADE_COLUMNS)[number], string>;

export interface SisGradeBuildOptions {
  /**
   * 取り込みキー以外の参考列(course_code・course_title・student_name)も
   * 転記する (GatewayConfig.grade_csv_reference_columns)。既定 false —
   * 取り込みはキー 4 列+素点で特定できるため、最小の構成で出力する。
   */
  referenceColumns?: boolean;
}

export function buildSisGradeRows(
  entries: readonly AuditEntry[],
  courseMap: CourseMap,
  /** 出力対象の request_id 集合(未指定なら全件)。未処理分のみ出力に使う。 */
  onlyRequestIds?: ReadonlySet<string>,
  opts?: SisGradeBuildOptions,
): { rows: SisGradeRow[]; unmappedCourses: string[] } {
  const ref = opts?.referenceColumns === true;
  const byCourse1 = new Map(courseMap.map((c) => [c.course1, c]));
  // 氏名・学籍番号(元の表記)の出所は home 自身が送った
  // enrollment_confirmation。共通学生ID は変換後の表記(例 u24k0001)だが、
  // 教務システムへ返す学籍番号は元の表記(例 24K0001)でなければならない
  // ため、送信時に local_context へ控えた値を転記する。
  const nameByReq = new Map<string, string>();
  const originalIdByReq = new Map<string, string>();
  for (const en of entries) {
    if (en.direction !== "outgoing" || en.msg_type !== "enrollment_confirmation") continue;
    const m = en.message;
    if (m.msg_type === "enrollment_confirmation" && m.student_display_name) {
      nameByReq.set(en.request_id, m.student_display_name);
    }
    if (en.local_context?.学生ID) {
      originalIdByReq.set(en.request_id, en.local_context.学生ID);
    }
  }
  const rows: SisGradeRow[] = [];
  const unmapped = new Set<string>();
  for (const en of entries) {
    if (en.direction !== "incoming" || en.msg_type !== "grade_report") continue;
    if (onlyRequestIds && !onlyRequestIds.has(en.request_id)) continue;
    const m = en.message;
    if (m.msg_type !== "grade_report") continue;
    const map = byCourse1.get(m.target_course_id);
    if (!map) unmapped.add(m.target_course_id);
    const sharedId = m.student_shared_id ?? "";
    const blank = "";
    rows.push({
      student_no:
        originalIdByReq.get(en.request_id) ??
        en.local_context?.学生ID ??
        (sharedId.split("@")[0] || ""),
      course_key: map?.course_key ?? "",
      academic_year: m.target_term,
      term_code: map?.term_code ?? "",
      score: String(m.score),
      course_code: ref ? (map?.course_code ?? "") : blank,
      course_title: ref ? (map?.course_title ?? m.target_course_id) : blank,
      student_name: ref ? (nameByReq.get(en.request_id) ?? blank) : blank,
    });
  }
  return { rows, unmappedCourses: [...unmapped] };
}

export function serializeSisGradeCsv(rows: readonly SisGradeRow[]): string {
  return stringify(rows as unknown as Record<string, string>[], {
    record_delimiter: "\r\n",
    header: true,
    columns: [...SIS_GRADE_COLUMNS],
    bom: false,
    // Values chosen by the partner must not be read as spreadsheet formulas.
    escape_formulas: true,
  });
}
