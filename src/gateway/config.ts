import { readFile } from "node:fs/promises";
import { z } from "zod";
import { AgreementList, Jwk } from "../keys/agreement-list.js";

/**
 * On-disk configuration for a Gateway instance.
 *
 * One config file per institution. Paths are resolved relative to the
 * working directory at startup.
 */
export const GatewayConfig = z.object({
  /** This institution's `iss`; must match an entry in the agreement list. */
  iss: z.string().min(1),
  /** Path to the institution's private JWK (NEVER commit). */
  private_key_path: z.string(),
  /** Path to the agreement list JSON. */
  agreement_list_path: z.string(),
  /** Where to append-only-write the audit trail. */
  audit_trail_path: z.string(),
  /** TCP port for the HTTP server. */
  port: z.number().int().positive().default(8080),
  /** Bind address. Default 127.0.0.1 keeps PoC local; bind to 0.0.0.0 for cross-host. */
  host: z.string().default("127.0.0.1"),
  /**
   * Bind address for the UI listener when TLS is configured (two
   * listeners). Defaults to `host`. Set it to `127.0.0.1` to keep the
   * operator UI on the loopback interface while `/messages` listens on
   * `host` for the partner Gateway. Ignored in the single-listener mode.
   */
  ui_host: z.string().optional(),
  /**
   * Whether to expose the browser UI under `/` and `/ui/*`. Default true for
   * the PoC; set to false in production where the Gateway is reachable from
   * the public internet and the UI would otherwise leak PII.
   */
  ui_enabled: z.boolean().default(true),
  /**
   * Prefix for the host-side temporary student ID assigned by this Gateway
   * to each newly received `inquiry_request` (and any
   * `enrollment_confirmation` that arrives without a prior inquiry). Numeric suffix is
   * `001` / `002` / ... assigned in order of arrival, derived from the
   * audit trail. Home-side incoming messages reuse the home Gateway's own
   * outgoing `local_context.学生ID` (the registrar-supplied value) and do
   * not consume the prefix.
   */
  temp_student_id_prefix: z.string().default("T-"),
  /**
   * Optional operation timing log (pilot instrumentation). When set, UI-driven
   * operations (preview, send, export, reset) write a row capturing the
   * operator-side event with elapsed time. Defaults to
   * `<audit_trail_dir>/operations.jsonl` if not specified.
   */
  operations_log_path: z.string().optional(),
  /**
   * 論文用メトリクスログ(個人情報なし)の出力先。省略時は
   * audit_trail_path と同じディレクトリの metrics.jsonl。
   */
  metrics_log_path: z.string().optional(),
  /**
   * 受講登録 (enrollment_confirmation) に学生氏名
   * (`student_display_name`) を含めて送信するか。既定 false = 氏名は
   * wire を渡らない (spec v2 の既定)。協定で氏名連携を合意した場合のみ
   * true にする。受信側は設定に関係なく受け取った氏名を表示に使う。
   */
  send_student_name: z.boolean().default(false),
  /**
   * 成績返却 CSV(教務システム向け)に、取り込みキー以外の参考列(氏名・
   * 科目コード・科目名称)も転記するか。既定 false = 取り込みキー 4 列
   * (学籍番号・科目キー・年度・学期コード)+素点のみの最小構成。
   * 取り込む側で問題ないと確認できたら true で転記できる。
   */
  grade_csv_reference_columns: z.boolean().default(false),
  /**
   * Gateway 間の全やり取り(送信・受信・応答の payload 込み)を標準出力へ
   * 出力する実証実験用スイッチ。payload には共通学生ID等の個人情報が
   * 含まれ得るため既定は false。metrics_log_path(個人情報なし)とは別物。
   */
  wire_log_stdout: z.boolean().default(false),
  /**
   * mTLS for the `/messages` endpoint (Gateway ↔ Gateway). When set together
   * with `tls_cert_path`, the Gateway opens a second HTTPS listener on
   * `messages_port` that requires a client certificate signed by (or matching)
   * a peer's `tls_cert_pem` from the agreement list. The UI/dashboard server
   * stays on `port` and is NOT mTLS — operators access it with their browser
   * over plain TLS or behind a VPN.
   *
   * Leave both unset to run the legacy single-listener HTTP mode (PoC default
   * before mTLS was introduced).
   */
  tls_key_path: z.string().optional(),
  tls_cert_path: z.string().optional(),
  /** Port for the mTLS `/messages` listener. Default 8443. Ignored when TLS paths are unset. */
  messages_port: z.number().int().positive().default(8443),
  /**
   * Whitelist of message types this Gateway will accept on inbound
   * `/messages` AND show in the UI's CSV-send selector. Optional — when
   * unset (default), every message type defined by the protocol is
   * accepted (legacy / generic behavior).
   *
   * Used by deployments that intentionally run a subset (e.g. a pilot
   * that runs without `inquiry_request` / `inquiry_response`). Incoming
   * messages whose type is not in this
   * list are rejected with HTTP 400 `msg_type_disabled` before any
   * workflow / state checks run.
   */
  enabled_msg_types: z
    .array(
      z.enum([
        "inquiry_request",
        "inquiry_response",
        "enrollment_confirmation",
        "grade_report",
        "enrollment_cancellation",
      ]),
    )
    .optional(),
  /**
   * Operational role of this Gateway in the protocol:
   * - `"home"`: the student's home institution. Sends
   *   `inquiry_request` / `enrollment_confirmation` /
   *   `enrollment_cancellation`; receives `inquiry_response` /
   *   `grade_report` / `enrollment_cancellation`.
   * - `"host"`: the credit-recognition partner. Sends
   *   `inquiry_response` / `grade_report` / `enrollment_cancellation`;
   *   receives `inquiry_request` / `enrollment_confirmation` /
   *   `enrollment_cancellation`.
   *
   * When set, the UI's CSV-import form switches from a generic kind
   * dropdown to role-driven primary/secondary upload CTAs (e.g.
   * "home" → "受講登録 CSV をアップロード" as primary,
   * "受講登録取消" as secondary). When unset, the UI shows the legacy
   * dropdown over all enabled kinds. The server's `/messages` handler
   * does NOT use this field — it is a UI affordance only.
   */
  role: z.enum(["home", "host"]).optional(),
  /**
   * Optional map from peer institution `iss` URLs to short
   * deployment-specific codes used in the dashboard's transaction
   * display IDs (`<HOME>-<HOST>-12345678`). Each deployment supplies
   * its own institution codes, keeping institution names out of the
   * source tree.
   *
   * Example (kept out of the public repo via overlay configs):
   *   "institution_codes": {
   *     "https://institution-a.example": "INA",
   *     "https://institution-b.example": "INB"
   *   }
   *
   * Default (`{}`) lets the UI use a hostname-derived fallback like
   * `A` / `B` from `univ-a.example` / `univ-b.example`. Production
   * deployments should supply real codes for human-friendly display.
   */
  institution_codes: z.record(z.string()).default({}),
  /**
   * Spec v2 — home side: path to the course map JSON (協定別紙の射影).
   * Maps the home institution's own course key (`course_key`) to the host
   * LMS course identifier (course1), the offering institution (→ `aud`),
   * the term (→ `target_term`) and the home-side course code/name used
   * when writing received grades back into the home records CSV.
   */
  course_map_path: z.string().optional(),
  /**
   * Spec v2 — host side: path to the offered-courses JSON (開講コース一覧).
   * Used to (1) validate incoming enrollments — a course/term not in the
   * list is rejected with 400 `course_not_offered` (catches home-side
   * course-map mistakes at receive time), and (2) present the course
   * candidates for the grade-import confirmation screen.
   */
  offered_courses_path: z.string().optional(),
  /**
   * Spec v2 — home side: scope appended to the local student number to form
   * the agreement's shared student identifier (ePPN). E.g.
   * `"univ-a.example"` turns `u24k0001` into `u24k0001@univ-a.example`.
   */
  shared_id_domain: z.string().optional(),
  /**
   * 学籍番号 → 共通学生ID ローカル部の変換規則。
   * 例: 学籍番号 "24K0001" は prefix "u" + lowercase で共通学生ID の
   * ローカル部 "u24k0001" になる。変換は**冪等** — 既に変換済みの値には
   * 何もしないため、LMS 側メールアドレスの @ 前がどちらの表記でも
   * 同じ共通IDに正規化される。
   */
  shared_id_local_rule: z
    .object({
      prefix: z.string().default(""),
      lowercase: z.boolean().default(false),
    })
    .optional(),
  /**
   * Spec v2 — identifier normalization map (識別子規約の射影). Keys are
   * domains as they appear in source data, values are the canonical
   * agreement domain. E.g. `{"mail.univ-a.example": "univ-a.example"}`
   * normalizes the LMS grade export's mail domain to the ePPN scope.
   */
  domain_normalization: z.record(z.string()).default({}),
  /**
   * Encoding for university-facing CSV *output* (成績取り込み等の書き出し)。
   * Default Shift_JIS. Inputs are auto-detected (UTF-8 / UTF-8 BOM /
   * Shift_JIS) regardless of this setting.
   */
  csv_output_encoding: z.enum(["shift_jis", "utf8", "utf8_bom"]).default("shift_jis"),
});
export type GatewayConfig = z.infer<typeof GatewayConfig>;

/** One row of the home-side course map (spec v2 協定別紙: コース対応表). */
export const CourseMapEntry = z.object({
  /** Home-side course key as it appears in the records-system CSV. */
  course_key: z.string().min(1),
  /** Host LMS course identifier (Moodle course short name) — sent verbatim. */
  course1: z.string().min(1),
  /** Offering institution `iss` → becomes the message `aud`. */
  provider_iss: z.string().min(1),
  /** Term for this course instance → becomes `target_term`. */
  term: z.string().min(1),
  /** Home-side course code, written into the grade-import CSV (reference column). */
  course_code: z.string().default(""),
  /** Home-side course title, written into the grade-import CSV (reference column). */
  course_title: z.string().default(""),
  /**
   * home の教務システムの学期コード(成績取り込み CSV に転記する)。
   * 未設定なら空欄のまま。
   */
  term_code: z.string().default(""),
});
export type CourseMapEntry = z.infer<typeof CourseMapEntry>;
export const CourseMap = z.array(CourseMapEntry);
export type CourseMap = z.infer<typeof CourseMap>;

/** One row of the host-side offered-courses list (spec v2: 開講コース一覧). */
export const OfferedCourse = z.object({
  /** Host LMS course identifier (course1 value). */
  course1: z.string().min(1),
  /** Term this course instance runs in. */
  term: z.string().min(1),
});
export type OfferedCourse = z.infer<typeof OfferedCourse>;
export const OfferedCourses = z.array(OfferedCourse);
export type OfferedCourses = z.infer<typeof OfferedCourses>;

async function readJson(path: string): Promise<unknown> {
  const raw = await readFile(path, "utf8");
  return JSON.parse(raw);
}

export const loadGatewayConfig = async (path: string): Promise<GatewayConfig> =>
  GatewayConfig.parse(await readJson(path));
export const loadPrivateKey = async (path: string): Promise<Jwk> => Jwk.parse(await readJson(path));
export const loadAgreementList = async (path: string): Promise<AgreementList> =>
  AgreementList.parse(await readJson(path));
export const loadCourseMap = async (path: string): Promise<CourseMap> =>
  CourseMap.parse(await readJson(path));
export const loadOfferedCourses = async (path: string): Promise<OfferedCourses> =>
  OfferedCourses.parse(await readJson(path));

export type SharedIdLocalRule = { prefix?: string; lowercase?: boolean };

/**
 * 学籍番号(または既に変換済みのローカル部)へ変換規則を適用する。
 * **冪等**: lowercase 済み・prefix 付与済みの入力には何もしない。
 */
export function applySharedIdLocalRule(local: string, rule?: SharedIdLocalRule): string {
  if (!rule) return local;
  let v = rule.lowercase ? local.toLowerCase() : local;
  if (rule.prefix && !v.startsWith(rule.prefix)) v = rule.prefix + v;
  return v;
}

/**
 * Normalize a shared-identifier domain per the agreement's identifier
 * rules: `u24k0001@mail.univ-a.example` → `u24k0001@univ-a.example` when
 * the map contains `{"mail.univ-a.example": "univ-a.example"}`. Unmapped
 * domains pass through unchanged.
 */
export function normalizeSharedId(
  raw: string,
  domainNormalization: Readonly<Record<string, string>>,
  localRule?: SharedIdLocalRule,
): string {
  const at = raw.indexOf("@");
  if (at < 0) return applySharedIdLocalRule(raw, localRule);
  const local = raw.slice(0, at);
  const domain = raw.slice(at + 1);
  const canonical = domainNormalization[domain] ?? domain;
  return `${applySharedIdLocalRule(local, localRule)}@${canonical}`;
}
