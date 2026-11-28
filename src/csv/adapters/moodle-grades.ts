import { parse } from "csv-parse/sync";
import type { AuditEntry } from "../../audit/jsonl.js";
import { normalizeSharedId } from "../../gateway/config.js";
import type { GradeReport } from "../../messages/index.js";
import { deriveWorkflowState } from "../../workflow/state.js";

/**
 * 入力アダプタ: Moodle 評定エクスポート(提供大学 (host) の LMS)。
 *
 * エクスポートの列は 名/姓/IDナンバ/所属組織/部署/メールアドレス/
 * コース合計/最新ダウンロード日時。コースを示す列は無いので、コースは
 * 取り込み画面で確認する(名簿との突合で自動推定)。
 *
 * - 読む列: メールアドレス(→ ドメイン正規化して student_shared_id)・
 *   コース合計(→ score)
 * - 読まない列: 名・姓・IDナンバ・所属組織・部署・最新ダウンロード日時
 * - 未採点(コース合計が空・"-")の行はスキップ(件数を報告)
 */
export interface MoodleGradeRow {
  /** 1-based line number below the header (for error reporting). */
  line: number;
  email: string;
  score: number;
}

export interface MoodleGradeParseResult {
  rows: MoodleGradeRow[];
  /** 未採点(空・"-")としてスキップした行数。 */
  skippedUngraded: number;
  /** 未採点でスキップした行のメールアドレス(名簿突合の区別表示用)。 */
  ungradedEmails: string[];
  errors: { line: number; message: string }[];
}

/** Find the コース合計 column tolerantly (Moodle 版によって表記が揺れる). */
function findScoreColumn(cols: readonly string[]): string | undefined {
  return cols.find((c) => c.startsWith("コース合計"));
}

export function parseMoodleGradeCsv(text: string): MoodleGradeParseResult {
  const raw = parse(text, {
    columns: true,
    skip_empty_lines: true,
    trim: true,
    bom: true,
    relax_column_count: true,
  }) as Record<string, string>[];
  const rows: MoodleGradeRow[] = [];
  const errors: { line: number; message: string }[] = [];
  let skippedUngraded = 0;
  const ungradedEmails: string[] = [];
  if (raw.length > 0) {
    const cols = Object.keys(raw[0] ?? {});
    if (!cols.includes("メールアドレス")) {
      throw new Error(
        `評定 CSV に必須列「メールアドレス」がありません(検出列: ${cols.join(", ")})`,
      );
    }
    if (!findScoreColumn(cols)) {
      throw new Error(`評定 CSV に「コース合計」列がありません(検出列: ${cols.join(", ")})`);
    }
  }
  raw.forEach((r, i) => {
    const line = i + 2;
    const email = r.メールアドレス ?? "";
    const scoreCol = findScoreColumn(Object.keys(r));
    const rawScore = (scoreCol ? (r[scoreCol] ?? "") : "").trim();
    if (!email) {
      errors.push({ line, message: "メールアドレスが空です" });
      return;
    }
    if (rawScore === "" || rawScore === "-") {
      skippedUngraded++;
      ungradedEmails.push(email);
      return;
    }
    const score = Number(rawScore);
    if (!Number.isFinite(score) || score < 0 || score > 100) {
      errors.push({ line, message: `コース合計は 0〜100 の数値である必要があります: ${rawScore}` });
      return;
    }
    rows.push({ line, email, score });
  });
  return { rows, skippedUngraded, ungradedEmails, errors };
}

// ---------------- コース推定・名簿突合・送信計画 ----------------

export interface RosterEntry {
  requestId: string;
  sharedId: string;
  homeIss: string;
}

/** 受信済み受講登録から、コース(course1×term)の名簿を引く。 */
export function rosterFor(
  entries: readonly AuditEntry[],
  course1: string,
  term: string,
): RosterEntry[] {
  const roster: RosterEntry[] = [];
  for (const en of entries) {
    if (en.direction !== "incoming" || en.msg_type !== "enrollment_confirmation") continue;
    const m = en.message;
    if (m.msg_type !== "enrollment_confirmation") continue;
    if (m.target_course_id !== course1 || m.target_term !== term) continue;
    roster.push({ requestId: en.request_id, sharedId: m.student_shared_id, homeIss: en.iss });
  }
  return roster;
}

export interface CourseCandidate {
  course1: string;
  term: string;
  /** ファイル内の学生のうち名簿と一致した人数。 */
  matched: number;
  rosterSize: number;
}

/**
 * コース自動推定: ファイル内の学生集合を各開講コースの名簿と突合し、
 * 一致数の多い順に候補を返す。受講者構成が同一のコースが複数ある場合は
 * 同率で並ぶ(呼び出し側で確認を要求)。
 */
export function inferCourseCandidates(
  sharedIds: readonly string[],
  entries: readonly AuditEntry[],
  offered: ReadonlyArray<{ course1: string; term: string }>,
): CourseCandidate[] {
  const fileSet = new Set(sharedIds);
  return offered
    .map((o) => {
      const roster = rosterFor(entries, o.course1, o.term);
      const matched = roster.filter((r) => fileSet.has(r.sharedId)).length;
      return { course1: o.course1, term: o.term, matched, rosterSize: roster.length };
    })
    .filter((c) => c.matched > 0)
    .sort((a, b) => b.matched - a.matched);
}

export type GradePlanKind =
  | "send" // 名簿と相関 → 受講登録の request_id を引き継いで送信
  | "out_of_roster" // 名簿外(提供大学自身の学生等) → スキップ
  | "duplicate" // 同一相関キーへ送信済み → スキップ
  | "cancelled"; // 取消済みワークフロー → スキップ

export interface GradePlanItem {
  line: number;
  sharedId: string;
  score: number;
  kind: GradePlanKind;
  requestId?: string;
  homeIss?: string;
}

export interface GradeSendPlan {
  items: GradePlanItem[];
  /**
   * 名簿にいるのに成績が CSV に無い学生(警告表示用)。
   * `ungradedInCsv` = CSV に行はあるが未採点(空・"-")だった。
   * false なら CSV に行自体が無い。
   */
  rosterMissing: (RosterEntry & { ungradedInCsv: boolean })[];
  skippedUngraded: number;
}

export interface GradePlanOptions {
  domainNormalization: Readonly<Record<string, string>>;
  /** メールのローカル部にも学籍番号変換規則を適用 (冪等)。 */
  sharedIdLocalRule?: import("../../gateway/config.js").SharedIdLocalRule;
}

/**
 * 送信計画を立てる(純粋関数 — 送信はしない)。
 *
 * 名簿突合ガードの意味論:
 * - 名簿にいる学生 → 相関して送信(既送信・取消済みは弾く)
 * - 名簿にいない学生 → スキップ(提供大学自身の受講者等。エラーではない)
 * - 名簿にいるのに成績が CSV に無い学生 → rosterMissing として警告
 *   (CSV に行はあるが未採点か、行自体が無いかを区別)
 */
export function planGradeSend(
  parsed: MoodleGradeParseResult,
  course1: string,
  term: string,
  entries: readonly AuditEntry[],
  opts: GradePlanOptions,
): GradeSendPlan {
  const roster = rosterFor(entries, course1, term);
  const bySharedId = new Map(roster.map((r) => [r.sharedId, r]));
  const items: GradePlanItem[] = [];
  const seenSharedIds = new Set<string>();

  for (const row of parsed.rows) {
    const sharedId = normalizeSharedId(row.email, opts.domainNormalization, opts.sharedIdLocalRule);
    seenSharedIds.add(sharedId);
    const base = { line: row.line, sharedId, score: row.score };

    const match = bySharedId.get(sharedId);
    if (!match) {
      items.push({ ...base, kind: "out_of_roster" });
      continue;
    }
    if (deriveWorkflowState(entries, match.requestId) === "CANCELLED") {
      items.push({
        ...base,
        kind: "cancelled",
        requestId: match.requestId,
        homeIss: match.homeIss,
      });
      continue;
    }
    const alreadySent = entries.some(
      (en) =>
        en.direction === "outgoing" &&
        en.msg_type === "grade_report" &&
        en.request_id === match.requestId,
    );
    if (alreadySent) {
      items.push({
        ...base,
        kind: "duplicate",
        requestId: match.requestId,
        homeIss: match.homeIss,
      });
      continue;
    }
    items.push({ ...base, kind: "send", requestId: match.requestId, homeIss: match.homeIss });
  }

  const ungradedSet = new Set(
    parsed.ungradedEmails.map((em) =>
      normalizeSharedId(em, opts.domainNormalization, opts.sharedIdLocalRule),
    ),
  );
  // 警告対象は「本当に成績を待っている学生」だけ — 既に成績送信済みの
  // 名簿メンバーは欠けていても正常(部分的な評定 CSV の再取込で毎回
  // 警告されないように)。
  const gradeSent = new Set(
    entries
      .filter((en) => en.direction === "outgoing" && en.msg_type === "grade_report")
      .map((en) => en.request_id),
  );
  const rosterMissing = roster
    .filter((r) => !seenSharedIds.has(r.sharedId))
    .filter((r) => !gradeSent.has(r.requestId))
    .map((r) => ({ ...r, ungradedInCsv: ungradedSet.has(r.sharedId) }));
  return { items, rosterMissing, skippedUngraded: parsed.skippedUngraded };
}

/** Build the signed-ready grade_report for a plan item (kind=send). */
export function gradeMessageFor(
  item: GradePlanItem,
  course1: string,
  term: string,
  selfIss: string,
  iat?: number,
): GradeReport {
  if (item.kind !== "send" || !item.requestId || !item.homeIss) {
    throw new Error(`gradeMessageFor: kind=send の項目のみ (got ${item.kind})`);
  }
  return {
    iss: selfIss,
    aud: item.homeIss,
    iat: iat ?? Math.floor(Date.now() / 1000),
    request_id: item.requestId,
    msg_type: "grade_report",
    score: item.score,
    student_shared_id: item.sharedId,
    target_course_id: course1,
    target_term: term,
  };
}
