import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import iconv from "iconv-lite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { JsonlAuditTrail } from "../audit/jsonl.js";
import type { CourseMap, OfferedCourses } from "../gateway/config.js";
import { buildGateway } from "../gateway/server.js";
import type { AgreementList } from "../keys/agreement-list.js";
import { type InstitutionKey, generateInstitutionKey } from "../keys/keypair.js";
import type { EnrollmentConfirmation } from "../messages/index.js";
import { describeSendFailure } from "./pilot-page.js";

const HOME_ISS = "https://univ-a.example";
const HOST_ISS = "https://univ-b.example";

const COURSE_MAP: CourseMap = [
  {
    course_key: "CX-101",
    course1: "データ活用入門",
    provider_iss: HOST_ISS,
    term: "2026",
    course_code: "XC-0101",
    course_title: "データ活用入門(単位互換)",
    term_code: "S1",
  },
];

const OFFERED: OfferedCourses = [
  { course1: "データ活用入門", term: "2026" },
  { course1: "地域連携演習", term: "2026" },
];

interface Fixture {
  list: AgreementList;
  home: InstitutionKey;
  host: InstitutionKey;
}

async function buildFixture(): Promise<Fixture> {
  const home = await generateInstitutionKey("gw-2026-01");
  const host = await generateInstitutionKey("gw-2026-01");
  const list: AgreementList = {
    version: 1,
    members: [
      {
        iss: HOME_ISS,
        name: "University A",
        gateway_url: "http://placeholder.invalid",
        jwks: { keys: [home.publicJwk] },
      },
      {
        iss: HOST_ISS,
        name: "University B",
        gateway_url: "http://placeholder.invalid",
        jwks: { keys: [host.publicJwk] },
      },
    ],
  };
  return { list, home, host };
}

/** Build a multipart/form-data payload with a single `csv` file part. */
function multipartCsv(content: Buffer): { payload: Buffer; contentType: string } {
  const boundary = "----pilotTestBoundary";
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="csv"; filename="test.csv"\r\nContent-Type: text/csv\r\n\r\n`,
    "utf8",
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8");
  return {
    payload: Buffer.concat([head, content, tail]),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

describe("pilot UI routes (inject)", () => {
  let tempDir: string;
  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "pilot-ui-"));
  });
  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("shows the pilot section on /ui/csv when home config is present", async () => {
    const fx = await buildFixture();
    const app = await buildGateway({
      iss: HOME_ISS,
      privateJwk: fx.home.privateJwk,
      agreementList: fx.list,
      audit: new JsonlAuditTrail(join(tempDir, "audit.jsonl")),
      uiEnabled: true,
      courseMap: COURSE_MAP,
      sharedIdDomain: "univ-a.example",
      loggerLevel: false,
    });
    const res = await app.inject({ method: "GET", url: "/ui/csv" });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain("サンプル教務システム形式(実証実験用)");
    expect(res.body).toContain("/ui/pilot/enroll/preview");
    // host-only card must be absent on a home-only Gateway
    expect(res.body).not.toContain("Moodle 形式(実証実験用)");
    await app.close();
  });

  it("previews a Shift_JIS 受講登録 CSV with course-map join (home)", async () => {
    const fx = await buildFixture();
    const app = await buildGateway({
      iss: HOME_ISS,
      privateJwk: fx.home.privateJwk,
      agreementList: fx.list,
      audit: new JsonlAuditTrail(join(tempDir, "audit.jsonl")),
      uiEnabled: true,
      courseMap: COURSE_MAP,
      sharedIdDomain: "univ-a.example",
      loggerLevel: false,
    });
    const csv =
      "student_no,course_key,student_name\nu0001,CX-101,山田 太郎\nu0002,CX-999,鈴木 花子\n";
    const { payload, contentType } = multipartCsv(iconv.encode(csv, "shift_jis"));
    const res = await app.inject({
      method: "POST",
      url: "/ui/pilot/enroll/preview",
      headers: { "content-type": contentType },
      payload,
    });
    expect(res.statusCode).toBe(200);
    // mapped row: ePPN + course1 + aud derived from the course map
    expect(res.body).toContain("u0001@univ-a.example");
    expect(res.body).toContain("データ活用入門");
    expect(res.body).toContain(HOST_ISS);
    // unmapped course_key row is reported as a skip; names stay out of the
    // preview table (the raw CSV only survives inside the hidden round-trip field)
    expect(res.body).toContain("スキップ 1 件");
    expect(res.body).not.toContain("<td>山田");
    await app.close();
  });

  it("send_student_name の ON/OFF でプレビューの氏名列・注記が切り替わる", async () => {
    const fx = await buildFixture();
    const csv = "student_no,course_key,student_name\nu0001,CX-101,山田 太郎\n";
    const preview = async (sendStudentName: boolean) => {
      const app = await buildGateway({
        iss: HOME_ISS,
        privateJwk: fx.home.privateJwk,
        agreementList: fx.list,
        audit: new JsonlAuditTrail(join(tempDir, `audit-${sendStudentName}.jsonl`)),
        uiEnabled: true,
        courseMap: COURSE_MAP,
        sharedIdDomain: "univ-a.example",
        sendStudentName,
        loggerLevel: false,
      });
      const { payload, contentType } = multipartCsv(iconv.encode(csv, "shift_jis"));
      const res = await app.inject({
        method: "POST",
        url: "/ui/pilot/enroll/preview",
        headers: { "content-type": contentType },
        payload,
      });
      await app.close();
      expect(res.statusCode).toBe(200);
      return res.body;
    };

    const off = await preview(false);
    expect(off).toContain("氏名は送信されません");
    expect(off).not.toContain("氏名(送信されます)");
    expect(off).not.toContain("<td>山田 太郎</td>");

    const on = await preview(true);
    expect(on).toContain("学生氏名も相手大学へ送信されます");
    expect(on).toContain("氏名(送信されます)");
    expect(on).toContain("<td>山田 太郎</td>");
  });

  it("auto-infers the course by roster matching on grades preview (host)", async () => {
    const fx = await buildFixture();
    const audit = new JsonlAuditTrail(join(tempDir, "audit.jsonl"));
    const enrollment: EnrollmentConfirmation = {
      iss: HOME_ISS,
      aud: HOST_ISS,
      iat: 1782864000,
      request_id: "0a4d8f12-7c63-4a9b-8e12-3b5d9c2a4f1b",
      msg_type: "enrollment_confirmation",
      student_shared_id: "u0001@univ-a.example",
      target_course_id: "データ活用入門",
      target_term: "2026",
    };
    await audit.append({
      ts: 1782864000,
      direction: "incoming",
      iss: HOME_ISS,
      request_id: enrollment.request_id,
      msg_type: "enrollment_confirmation",
      message: enrollment,
      jws: "test",
    });
    const app = await buildGateway({
      iss: HOST_ISS,
      privateJwk: fx.host.privateJwk,
      agreementList: fx.list,
      audit,
      uiEnabled: true,
      offeredCourses: OFFERED,
      loggerLevel: false,
    });
    const csv = "名,姓,メールアドレス,コース合計(実点)\n太郎,山田,u0001@univ-a.example,85\n";
    const { payload, contentType } = multipartCsv(Buffer.from(csv, "utf8"));
    const res = await app.inject({
      method: "POST",
      url: "/ui/pilot/grades/preview",
      headers: { "content-type": contentType },
      payload,
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain("コース自動推定");
    expect(res.body).toContain("名簿一致 1/1");
    expect(res.body).toContain("この内容で送信する");
    await app.close();
  });

  it("同じ受講登録 CSV の再プレビューは全行 送信済みスキップ+送信ボタン無効", async () => {
    const fx = await buildFixture();
    const audit = new JsonlAuditTrail(join(tempDir, "audit-dup.jsonl"));
    // 1 回目の送信済みを監査ログに再現 (outgoing enrollment)
    await audit.append({
      ts: 1782864000,
      direction: "outgoing",
      iss: HOME_ISS,
      request_id: "0a4d8f12-7c63-4a9b-8e12-3b5d9c2a4f1b",
      msg_type: "enrollment_confirmation",
      message: {
        iss: HOME_ISS,
        aud: HOST_ISS,
        iat: 1782864000,
        request_id: "0a4d8f12-7c63-4a9b-8e12-3b5d9c2a4f1b",
        msg_type: "enrollment_confirmation",
        student_shared_id: "u0001@univ-a.example",
        target_course_id: "データ活用入門",
        target_term: "2026",
      },
      jws: "test",
      local_context: { 学生ID: "u0001" },
      recipient_iss: HOST_ISS,
    });
    const app = await buildGateway({
      iss: HOME_ISS,
      privateJwk: fx.home.privateJwk,
      agreementList: fx.list,
      audit,
      uiEnabled: true,
      courseMap: COURSE_MAP,
      sharedIdDomain: "univ-a.example",
      loggerLevel: false,
    });
    const csv = "student_no,course_key\nu0001,CX-101\n";
    const { payload, contentType } = multipartCsv(iconv.encode(csv, "shift_jis"));
    const res = await app.inject({
      method: "POST",
      url: "/ui/pilot/enroll/preview",
      headers: { "content-type": contentType },
      payload,
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain("送信済みスキップ");
    expect(res.body).toContain("送信 <strong>0</strong> 件");
    expect(res.body).toMatch(/type="submit" disabled/);
    await app.close();
  });

  it("UI の成績送信でも学籍番号変換規則が突合に効く (回帰)", async () => {
    const fx = await buildFixture();
    const REQ = "0a4d8f12-7c63-4a9b-8e12-3b5d9c2a4f1b";
    const enrollment: EnrollmentConfirmation = {
      iss: HOME_ISS,
      aud: HOST_ISS,
      iat: 1782864000,
      request_id: REQ,
      msg_type: "enrollment_confirmation",
      student_shared_id: "u0001k@univ-a.example",
      target_course_id: "データ活用入門",
      target_term: "2026",
    };
    // 受け側 (home) を実ポートで立て、grade_report を受理できる状態にする
    const homeAudit = new JsonlAuditTrail(join(tempDir, "home-audit.jsonl"));
    await homeAudit.append({
      ts: 1782864000,
      direction: "outgoing",
      iss: HOME_ISS,
      request_id: REQ,
      msg_type: "enrollment_confirmation",
      message: enrollment,
      jws: "test",
    });
    const homeApp = await buildGateway({
      iss: HOME_ISS,
      privateJwk: fx.home.privateJwk,
      agreementList: fx.list,
      audit: homeAudit,
      uiEnabled: false,
      loggerLevel: false,
    });
    await homeApp.listen({ port: 0, host: "127.0.0.1" });
    const addr = homeApp.server.address() as import("node:net").AddressInfo;
    const homeMember = fx.list.members.find((m) => m.iss === HOME_ISS);
    if (homeMember) homeMember.gateway_url = `http://127.0.0.1:${addr.port}`;

    const hostAudit = new JsonlAuditTrail(join(tempDir, "host-audit.jsonl"));
    await hostAudit.append({
      ts: 1782864000,
      direction: "incoming",
      iss: HOME_ISS,
      request_id: REQ,
      msg_type: "enrollment_confirmation",
      message: enrollment,
      jws: "test",
    });
    const app = await buildGateway({
      iss: HOST_ISS,
      privateJwk: fx.host.privateJwk,
      agreementList: fx.list,
      audit: hostAudit,
      uiEnabled: true,
      offeredCourses: OFFERED,
      domainNormalization: { "mail.univ-a.example": "univ-a.example" },
      sharedIdLocalRule: { prefix: "u", lowercase: true },
      loggerLevel: false,
    });
    // 評定メールは教務システムの元表記 (0001K@mail...) — 変換規則+正規化で名簿と突合される
    const csv =
      "名,姓,メールアドレス,コース合計 (実データ)\n太郎,山田,0001K@mail.univ-a.example,85\n";
    const res = await app.inject({
      method: "POST",
      url: "/ui/pilot/grades/send",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams({
        csv,
        course1: "データ活用入門",
        term: "2026",
      }).toString(),
    });
    expect(res.statusCode).toBe(303);
    const result = await app.inject({ method: "GET", url: res.headers.location as string });
    expect(result.body).toContain("送信 1 件");
    expect(result.body).not.toContain("名簿外スキップ: 1");
    await app.close();
    await homeApp.close();
  });

  it("re-renders the plan for an explicitly selected course (formbody round-trip)", async () => {
    const fx = await buildFixture();
    const app = await buildGateway({
      iss: HOST_ISS,
      privateJwk: fx.host.privateJwk,
      agreementList: fx.list,
      audit: new JsonlAuditTrail(join(tempDir, "audit.jsonl")),
      uiEnabled: true,
      offeredCourses: OFFERED,
      loggerLevel: false,
    });
    const csv = "名,姓,メールアドレス,コース合計(実点)\n太郎,山田,u0001@univ-a.example,85\n";
    const res = await app.inject({
      method: "POST",
      url: "/ui/pilot/grades/preview",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams({ csv, course: "地域連携演習 2026" }).toString(),
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain("送信計画 — 地域連携演習(2026)");
    await app.close();
  });

  it("serves the Moodle user-upload export with the configured encoding (host)", async () => {
    const fx = await buildFixture();
    const app = await buildGateway({
      iss: HOST_ISS,
      privateJwk: fx.host.privateJwk,
      agreementList: fx.list,
      audit: new JsonlAuditTrail(join(tempDir, "audit.jsonl")),
      uiEnabled: true,
      offeredCourses: OFFERED,
      loggerLevel: false,
    });
    const res = await app.inject({ method: "GET", url: "/ui/pilot/export/moodle-users" });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("text/csv; charset=Shift_JIS");
    expect(res.headers["content-disposition"]).toContain("moodle-user-upload.csv");
    await app.close();
  });

  it("send is Post/Redirect/Get: back button never re-submits", async () => {
    const fx = await buildFixture();
    const app = await buildGateway({
      iss: HOME_ISS,
      privateJwk: fx.home.privateJwk,
      agreementList: fx.list,
      audit: new JsonlAuditTrail(join(tempDir, "audit.jsonl")),
      uiEnabled: true,
      courseMap: COURSE_MAP,
      sharedIdDomain: "univ-a.example",
      loggerLevel: false,
    });
    const csv = "student_no,course_key\nu0001,CX-101\n";
    const post = await app.inject({
      method: "POST",
      url: "/ui/pilot/enroll/send",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams({ csv }).toString(),
    });
    expect(post.statusCode).toBe(303);
    const location = post.headers.location as string;
    expect(location).toMatch(/^\/ui\/send-result\//);
    // the GET result page renders the outcome (send itself failed — no peer
    // server — but the page structure is what we assert)
    const result = await app.inject({ method: "GET", url: location });
    expect(result.statusCode).toBe(200);
    expect(result.body).toContain("受講登録の送信結果");
    // re-GET is idempotent (back button lands here, not on the POST)
    const again = await app.inject({ method: "GET", url: location });
    expect(again.statusCode).toBe(200);
    // unknown id → friendly expiry page pointing at workflows, not an error
    const expired = await app.inject({ method: "GET", url: "/ui/send-result/no-such-id" });
    expect(expired.statusCode).toBe(200);
    expect(expired.body).toContain("期限切れ");
    await app.close();
  });

  it("paginates the workflow list at 50 rows, preserving filters", async () => {
    const fx = await buildFixture();
    const audit = new JsonlAuditTrail(join(tempDir, "audit.jsonl"));
    for (let i = 0; i < 55; i++) {
      const rid = `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
      await audit.append({
        ts: 1782864000 + i,
        direction: "outgoing",
        iss: HOME_ISS,
        request_id: rid,
        msg_type: "enrollment_confirmation",
        message: {
          iss: HOME_ISS,
          aud: HOST_ISS,
          iat: 1782864000,
          request_id: rid,
          msg_type: "enrollment_confirmation",
          student_shared_id: `s${String(i).padStart(4, "0")}@univ-a.example`,
          target_course_id: "データ活用入門",
          target_term: "2026",
        },
        jws: "test",
        recipient_iss: HOST_ISS,
      });
    }
    const app = await buildGateway({
      iss: HOME_ISS,
      privateJwk: fx.home.privateJwk,
      agreementList: fx.list,
      audit,
      uiEnabled: true,
      courseMap: COURSE_MAP,
      sharedIdDomain: "univ-a.example",
      loggerLevel: false,
    });
    const p1 = await app.inject({ method: "GET", url: "/ui/workflows" });
    expect(p1.statusCode).toBe(200);
    expect(p1.body).toContain("ページ 1 / 2");
    expect(p1.body).toContain("1〜50 件目");
    expect(p1.body).toContain('href="/ui/workflows?page=2"');
    const p2 = await app.inject({ method: "GET", url: "/ui/workflows?page=2" });
    expect(p2.body).toContain("ページ 2 / 2");
    expect(p2.body).toContain("51〜55 件目");
    expect(p2.body).toContain("← 前のページ");
    // 絞り込みと共存: stage フィルタ付きでも page がリンクに保持される
    const filtered = await app.inject({
      method: "GET",
      url: "/ui/workflows?stage=grade_pending",
    });
    expect(filtered.body).toContain('href="/ui/workflows?stage=grade_pending&amp;page=2"');
    // 範囲外ページは最終ページに丸める(空にならない)
    const over = await app.inject({ method: "GET", url: "/ui/workflows?page=99" });
    expect(over.body).toContain("51〜55 件目");
    await app.close();
  });

  it("workflow detail linked from a send result offers a way back", async () => {
    const fx = await buildFixture();
    const audit = new JsonlAuditTrail(join(tempDir, "audit.jsonl"));
    const rid = "0a4d8f12-7c63-4a9b-8e12-3b5d9c2a4f1b";
    await audit.append({
      ts: 1782864000,
      direction: "outgoing",
      iss: HOME_ISS,
      request_id: rid,
      msg_type: "enrollment_confirmation",
      message: {
        iss: HOME_ISS,
        aud: HOST_ISS,
        iat: 1782864000,
        request_id: rid,
        msg_type: "enrollment_confirmation",
        student_shared_id: "u0001@univ-a.example",
        target_course_id: "データ活用入門",
        target_term: "2026",
      },
      jws: "test",
      recipient_iss: HOST_ISS,
    });
    const app = await buildGateway({
      iss: HOME_ISS,
      privateJwk: fx.home.privateJwk,
      agreementList: fx.list,
      audit,
      uiEnabled: true,
      courseMap: COURSE_MAP,
      sharedIdDomain: "univ-a.example",
      loggerLevel: false,
    });
    const from = "/ui/send-result/12345678-1234-4123-8123-123456789abc";
    const withFrom = await app.inject({
      method: "GET",
      url: `/ui/workflow/${rid}?from=${encodeURIComponent(from)}`,
    });
    expect(withFrom.statusCode).toBe(200);
    expect(withFrom.body).toContain("← 送信結果に戻る");
    expect(withFrom.body).toContain(from);
    // 内部の send-result 以外の from は無視される(open redirect 防止)
    const external = await app.inject({
      method: "GET",
      url: `/ui/workflow/${rid}?from=${encodeURIComponent("https://evil.example/")}`,
    });
    expect(external.body).not.toContain("← 送信結果に戻る");
    await app.close();
  });

  it("refuses a cross-site state-changing request to the UI, accepts a same-origin one", async () => {
    const fx = await buildFixture();
    const app = await buildGateway({
      iss: HOME_ISS,
      privateJwk: fx.home.privateJwk,
      agreementList: fx.list,
      audit: new JsonlAuditTrail(join(tempDir, "audit.jsonl")),
      uiEnabled: true,
      loggerLevel: false,
    });
    const post = (headers: Record<string, string>) =>
      app.inject({ method: "POST", url: "/ui/admin/reset", headers });
    // A page on another site submitting the form through the operator's browser.
    expect((await post({ "sec-fetch-site": "cross-site" })).statusCode).toBe(403);
    expect(
      (await post({ origin: "https://evil.example", host: "localhost:8080" })).statusCode,
    ).toBe(403);
    // The UI's own form.
    expect((await post({ "sec-fetch-site": "same-origin" })).statusCode).not.toBe(403);
    expect(
      (await post({ origin: "https://localhost:8080", host: "localhost:8080" })).statusCode,
    ).not.toBe(403);
    // A percent-encoded path reaches the same handler and must be refused too.
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/%75i/admin/reset",
          headers: { "sec-fetch-site": "cross-site" },
        })
      ).statusCode,
    ).toBe(403);
    // A read-only GET is not blocked by the guard.
    const get = await app.inject({
      method: "GET",
      url: "/ui/csv",
      headers: { "sec-fetch-site": "cross-site" },
    });
    expect(get.statusCode).toBe(200);
    await app.close();
  });

  it("refuses a cross-site GET to an export that marks rows as downloaded", async () => {
    const fx = await buildFixture();
    const app = await buildGateway({
      iss: HOME_ISS,
      privateJwk: fx.home.privateJwk,
      agreementList: fx.list,
      audit: new JsonlAuditTrail(join(tempDir, "audit.jsonl")),
      uiEnabled: true,
      courseMap: COURSE_MAP,
      sharedIdDomain: "univ-a.example",
      loggerLevel: false,
    });
    const get = (headers: Record<string, string>) =>
      app.inject({ method: "GET", url: "/ui/pilot/export/sis-grades", headers });
    expect((await get({ "sec-fetch-site": "cross-site" })).statusCode).toBe(403);
    expect((await get({ "sec-fetch-site": "same-origin" })).statusCode).toBe(200);
    await app.close();
  });

  it("does not register pilot routes without pilot config", async () => {
    const fx = await buildFixture();
    const app = await buildGateway({
      iss: HOME_ISS,
      privateJwk: fx.home.privateJwk,
      agreementList: fx.list,
      audit: new JsonlAuditTrail(join(tempDir, "audit.jsonl")),
      uiEnabled: true,
      loggerLevel: false,
    });
    const res = await app.inject({ method: "POST", url: "/ui/pilot/enroll/preview" });
    expect(res.statusCode).toBe(404);
    const csvPage = await app.inject({ method: "GET", url: "/ui/csv" });
    expect(csvPage.body).not.toContain("実証実験用");
    await app.close();
  });
});

describe("describeSendFailure — サーバ応答の日本語化", () => {
  it("course_not_offered をコース・年度と hint 付きで説明する", () => {
    const body = JSON.stringify({
      error: "course_not_offered",
      target_course_id: "環境科学概論",
      target_term: "2026",
      hint: "開講コース一覧に無いコース・年度です。コース対応表(送信側)の設定を確認してください",
    });
    const text = describeSendFailure(400, body);
    expect(text).toContain("相手大学が開講していないコース");
    expect(text).toContain("環境科学概論");
    expect(text).toContain("2026");
    expect(text).toContain("コース対応表(送信側)の設定を確認");
    expect(text).not.toContain("{");
  });

  it("object の body でも [object Object] にならない", () => {
    const text = describeSendFailure(400, { error: "aud_mismatch", hint: "宛先が違います" });
    expect(text).toContain("宛先(aud)の不一致");
    expect(text).not.toContain("[object Object]");
  });

  it("未知の応答は HTTP ステータスと内容を添えて返す", () => {
    expect(describeSendFailure(500, "Internal Server Error")).toContain("HTTP 500");
  });
});
