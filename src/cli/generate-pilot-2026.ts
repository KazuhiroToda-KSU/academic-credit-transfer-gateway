#!/usr/bin/env tsx
/**
 * Generate the sample scenario CSV set, entirely in the two
 * institution-side formats used by the adapters:
 *
 *   - サンプル教務システム (Sample SIS) の履修者一覧・履修取消一覧 — home input
 *     (架空の様式。定義は spec/sample-sis-format.md)
 *   - Moodle 評定エクスポート — host input
 *
 * Scenarios (each on its own course so correlation never collides):
 *   A  backfill/    期途中導入: 受講登録 60 名 (3 コース × 20) → 成績
 *   B  batches/     分割履修 + 成績遅延: 10+5 名、未採点 3 → 再取込
 *   C  cancel/      履修取消: 10 名 → 2 名取消 → 成績 (取消済 2 名拒否)
 *   D  errors/      異常系・境界値: 対応表なし / 開講なし / 範囲外素点 /
 *                    素点境界 (0・100・小数 87.5)
 *
 * Correlation is (student_shared_id × course1 × term) — order-independent.
 * All students, names and scores are generated dummies.
 *
 * Usage: pnpm generate-pilot-2026 [--out-base examples/csv/scenarios]
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const HOME_DOMAIN = "mail.univ-a.example"; // LMS 上のメールのドメイン(正規化前)
const HOST_LOCAL = "univ-b.example"; // 提供大学 (host) 自身の学生のメールドメイン
const YEAR = "2026";

// ---------------------------------------------------------------- students

interface Student {
  /**
   * 学籍番号 (Sample SIS) — "24K0001" の形(入学年度 2 桁+英字+連番 4 桁)。
   * 共通学生ID のローカル部は config の shared_id_local_rule(u 付与+
   * 小文字化)で "u24k0001" になる。
   */
  id: string;
  surname: string;
  given: string;
  /** 科目キー (Sample SIS の course_key)。 */
  courseKey: string;
}

const SURNAMES = ["佐藤", "鈴木", "高橋", "田中", "伊藤", "渡辺", "山本", "中村", "小林", "加藤"];
const GIVEN = ["太郎", "花子", "健太", "美咲", "蓮", "陽菜", "翔", "結衣", "湊", "凛"];

/**
 * Deterministic dummy students: 連番 start..start+n-1 を course_key に割り当てる。
 * 氏名はよくある姓名の組み合わせで機械的に作ったダミー。pilot 構成では
 * 氏名連携(`send_student_name: true`)により `student_display_name` として
 * 送信され、host の Moodle user upload・home の成績取り込み CSV にも反映される。
 */
function students(start: number, n: number, courseKey: string): Student[] {
  return Array.from({ length: n }, (_, i) => {
    const seq = start + i;
    return {
      id: `24K${String(seq).padStart(4, "0")}`,
      surname: SURNAMES[seq % 10] ?? "佐藤",
      given: GIVEN[Math.floor(seq / 10) % 10] ?? "太郎",
      courseKey,
    };
  });
}

/** Deterministic dummy score in 60..99. */
function scoreOf(s: Student): number {
  const n = Number(s.id.replace(/\D/g, ""));
  return 60 + ((n * 7) % 40);
}

// ---------------------------------------------------------------- renderers

const ROSTER_HEADER = "student_no,student_name,course_key,academic_year,enrollment_status,note";

/** Sample SIS 履修者一覧 — UTF-8。 */
function rosterCsv(list: Student[]): string {
  const rows = list.map((s) => `${s.id},${s.surname} ${s.given},${s.courseKey},${YEAR},enrolled,`);
  return `${[ROSTER_HEADER, ...rows].join("\r\n")}\r\n`;
}

const WITHDRAWAL_HEADER = "student_no,course_key,reason";

/** Sample SIS 履修取消一覧 — UTF-8。 */
function withdrawalCsv(list: Student[], reason: string): string {
  const rows = list.map((s) => `${s.id},${s.courseKey},${reason}`);
  return `${[WITHDRAWAL_HEADER, ...rows].join("\r\n")}\r\n`;
}

// Moodle のエクスポートと同じく、コース合計列だけダブルクォートで囲む。
const MOODLE_HEADER =
  '名,姓,IDナンバ,所属組織,部署,メールアドレス,"コース合計 (実データ)",このコースからの最新ダウンロード日時';

interface GradeRow {
  student: Student;
  /** 数値、または "-" (未採点)。 */
  score: number | "-";
}

/**
 * Moodle 評定エクスポート — UTF-8。提供大学 (host) 自身の学生を 1 名混ぜる。
 * 名/姓 は**氏名入り** — 氏名連携 (`send_student_name`) が有効な構成では
 * Moodle user upload に firstname/lastname が入るため、評定エクスポートにも
 * 氏名が現れる。Gateway アダプタはこの列を読まない — 突合はメール
 * アドレス(共通学生ID)のみで行う。
 */
function moodleGradesCsv(rows: GradeRow[], withLocalStudent = true): string {
  const body = rows.map(
    (r) =>
      `${r.student.given},${r.student.surname},,,,${r.student.id}@${HOME_DOMAIN},${r.score},1785135836`,
  );
  if (withLocalStudent) {
    body.push(`学生(本学),ダミー,,,,local001@${HOST_LOCAL},77,1785135836`);
  }
  return `${[MOODLE_HEADER, ...body].join("\r\n")}\r\n`;
}

// ---------------------------------------------------------------- main

function parseOutBase(argv: string[]): string {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--out-base") {
      const v = argv[i + 1];
      if (v && !v.startsWith("--")) return v;
    }
  }
  return "examples/csv/scenarios";
}

async function main(): Promise<void> {
  const outBase = join(parseOutBase(process.argv.slice(2)), "sample-sis");

  // ── Scenario A: backfill 60 名 (CX-101..103 × 20) ───────────────────
  {
    const dir = join(outBase, "scenario-a-backfill");
    await mkdir(dir, { recursive: true });
    const groups = [
      { courseKey: "CX-101", course: "データ活用入門", start: 1 },
      { courseKey: "CX-102", course: "地域連携演習", start: 21 },
      { courseKey: "CX-103", course: "国際コミュニケーション基礎", start: 41 },
    ];
    const all = groups.flatMap((g) => students(g.start, 20, g.courseKey));
    await writeFile(join(dir, "履修者一覧_60名.csv"), rosterCsv(all), "utf8");
    for (const g of groups) {
      const list = students(g.start, 20, g.courseKey);
      await writeFile(
        join(dir, `Moodle評定_${g.course}.csv`),
        moodleGradesCsv(
          list.map((s) => ({ student: s, score: scoreOf(s) })),
          true,
        ),
        "utf8",
      );
    }
  }

  // ── Scenario B: 分割履修 + 成績遅延 (CX-104, 10+5 名) ───────────────
  {
    const dir = join(outBase, "scenario-b-batches");
    await mkdir(dir, { recursive: true });
    const batch1 = students(101, 10, "CX-104");
    const batch2 = students(111, 5, "CX-104");
    const all = [...batch1, ...batch2];
    await writeFile(join(dir, "履修者一覧_batch1_10名.csv"), rosterCsv(batch1), "utf8");
    await writeFile(join(dir, "履修者一覧_batch2_5名.csv"), rosterCsv(batch2), "utf8");
    // 中間: 末尾 3 名が未採点("-") → 12 名だけ送信、3 名は警告
    const interim: GradeRow[] = all.map((s, i) => ({
      student: s,
      score: i >= 12 ? "-" : scoreOf(s),
    }));
    await writeFile(join(dir, "Moodle評定_中間_未採点3.csv"), moodleGradesCsv(interim), "utf8");
    // 最終: 全員採点済み → 送信済み 12 名は自動スキップ、残り 3 名のみ送信
    const final: GradeRow[] = all.map((s) => ({ student: s, score: scoreOf(s) }));
    await writeFile(join(dir, "Moodle評定_最終_全員.csv"), moodleGradesCsv(final), "utf8");
  }

  // ── Scenario C: 履修取消 (CX-105, 10 名 → 2 名取消) ─────────────────
  {
    const dir = join(outBase, "scenario-c-cancel");
    await mkdir(dir, { recursive: true });
    const list = students(201, 10, "CX-105");
    await writeFile(join(dir, "履修者一覧_10名.csv"), rosterCsv(list), "utf8");
    // 履修取消一覧 — 取り消す学生の行のみ。reason 列が取消理由になる
    // (未記入なら既定文言)。
    const cancelled = [list[4], list[7]].filter((s): s is Student => s !== undefined);
    await writeFile(
      join(dir, "履修取消一覧_2名.csv"),
      withdrawalCsv(cancelled, "履修取消(本人申請)"),
      "utf8",
    );
    // 成績は 10 名全員分 → 取消済 2 名は送信時に自動で弾かれる
    await writeFile(
      join(dir, "Moodle評定_10名.csv"),
      moodleGradesCsv(
        list.map((s) => ({ student: s, score: scoreOf(s) })),
        true,
      ),
      "utf8",
    );
  }

  // ── Scenario D: 異常系 ──────────────────────────────────────────────
  {
    const dir = join(outBase, "scenario-d-errors");
    await mkdir(dir, { recursive: true });
    // d1: コース対応表に無い course_key (CX-999) → プレビューでスキップ報告
    const okStudent = students(301, 1, "CX-101");
    const badKey = students(302, 2, "CX-999");
    await writeFile(
      join(dir, "履修者一覧_対応表なし.csv"),
      rosterCsv([...okStudent, ...badKey]),
      "utf8",
    );
    // d2: 対応表にはあるが host が開講していないコース (CX-106)
    //     → 送信時に 400 course_not_offered で拒否される
    await writeFile(
      join(dir, "履修者一覧_開講なし.csv"),
      rosterCsv(students(311, 2, "CX-106")),
      "utf8",
    );
    // d0: 素点の境界値 (0・100・小数 87.5) — 正常系として端まで通ること。
    //     受講登録 → 評定 → 成績取り込み出力まで値が保存される。
    //     専用コース (CX-107) に載せる — Scenario A の名簿と重ねない
    const boundary = students(331, 3, "CX-107");
    await writeFile(join(dir, "履修者一覧_境界値3名.csv"), rosterCsv(boundary), "utf8");
    const boundaryScores: (number | "-")[] = [0, 100, 87.5];
    const boundaryRows = boundary.map((s, i) => ({
      student: s,
      score: boundaryScores[i] ?? 0,
    }));
    await writeFile(
      join(dir, "Moodle評定_境界値3名.csv"),
      moodleGradesCsv(boundaryRows, false),
      "utf8",
    );
    // d3: 素点が範囲外 (150) → 取り込み時に行単位で reject
    const oor = students(321, 2, "CX-101");
    const oorRows = [
      `,,,,,${oor[0]?.id}@${HOME_DOMAIN},150,1785135836`,
      `,,,,,${oor[1]?.id}@${HOME_DOMAIN},85,1785135836`,
    ];
    await writeFile(
      join(dir, "Moodle評定_範囲外.csv"),
      `${[MOODLE_HEADER, ...oorRows].join("\r\n")}\r\n`,
      "utf8",
    );
  }

  await writeFile(join(outBase, "RUNBOOK.md"), RUNBOOK, "utf8");
  console.log(`Generated ${outBase}/ (scenario A〜D + RUNBOOK.md)`);
}

const RUNBOOK = `# サンプルシナリオ RUNBOOK

在籍大学 (home) の入力は**サンプル教務システム (Sample SIS)** の様式
(架空の様式。定義は [spec/sample-sis-format.md](../../../../spec/sample-sis-format.md))、
提供大学 (host) の入力は Moodle 評定エクスポート。学生・氏名・素点は
すべて機械的に生成したダミーで、\`pnpm generate-pilot-2026\` で再生成できる。
動かし方は [README](../../../../README.md) の「サンプルシナリオ」を参照。

| シナリオ | コース (course_key) | 内容 |
|---|---|---|
| [scenario-a-backfill](scenario-a-backfill/) | CX-101〜103 | 期途中導入: 受講登録 60 名 → コース別 Moodle 評定 3 ファイル |
| [scenario-b-batches](scenario-b-batches/) | CX-104 | 分割履修 10+5 名、未採点 3 名 → 再取込で残りだけ送信 |
| [scenario-c-cancel](scenario-c-cancel/) | CX-105 | 取消 2 名 → 成績送信時に取消済として自動で除外 |
| [scenario-d-errors](scenario-d-errors/) | CX-999 / CX-106 ほか | 対応表なし / 開講なし(400) / 範囲外素点 / 素点境界(0・100・87.5) |

- 相関キーは (共通学生ID × コース × 年度) — **実行順序に依存しない**
- Moodle 評定には提供大学自身の学生(\`local001@univ-b.example\`)が混ざって
  おり、名簿外として自動スキップされる(誤送信しない)ことの確認を兼ねる
- 同じ履修者一覧を投入し直しても、送信済みの行は送信済みスキップになる
`;

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
