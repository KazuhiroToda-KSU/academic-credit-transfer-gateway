import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { JsonlDownloadLog } from "../audit/downloads.js";
import { JsonlAuditTrail } from "../audit/jsonl.js";
import { signMessage } from "../jws/sign.js";
import type { AgreementList } from "../keys/agreement-list.js";
import { generateInstitutionCertificate } from "../keys/certificate.js";
import { type InstitutionKey, generateInstitutionKey } from "../keys/keypair.js";
import type {
  EnrollmentCancellation,
  EnrollmentConfirmation,
  GradeReport,
  InquiryResponse,
} from "../messages/index.js";
import { sendMessage } from "./client.js";
import { buildGateway } from "./server.js";
import { setWireLogEnabled } from "./wire-log.js";

const HOME_ISS = "https://univ-a.example";
const HOST_ISS = "https://univ-b.example";

interface PoCFixture {
  list: AgreementList;
  univA: InstitutionKey;
  univB: InstitutionKey;
}

async function buildFixture(): Promise<PoCFixture> {
  const univA = await generateInstitutionKey("gw-2026-01");
  const univB = await generateInstitutionKey("gw-2026-01");
  const list: AgreementList = {
    version: 1,
    members: [
      {
        iss: HOME_ISS,
        name: "University A",
        gateway_url: "http://placeholder.invalid",
        jwks: { keys: [univA.publicJwk] },
      },
      {
        iss: HOST_ISS,
        name: "University B",
        gateway_url: "http://placeholder.invalid",
        jwks: { keys: [univB.publicJwk] },
      },
    ],
  };
  return { list, univA, univB };
}

const exampleEnrollment: EnrollmentConfirmation = {
  iss: HOME_ISS,
  aud: HOST_ISS,
  iat: 1782864000,
  request_id: "0a4d8f12-7c63-4a9b-8e12-3b5d9c2a4f1b",
  msg_type: "enrollment_confirmation",
  student_shared_id: "a4b8c2d1e7f3@univ-a.example",
  student_email: "yamada-taro@univ-a.example",
  target_course_id: "EDU101",
  target_term: "2026-fall",
};

const exampleGrade: GradeReport = {
  iss: HOST_ISS,
  aud: HOME_ISS,
  iat: 1789689600,
  request_id: "0a4d8f12-7c63-4a9b-8e12-3b5d9c2a4f1b",
  msg_type: "grade_report",
  score: 85,
  student_shared_id: "a4b8c2d1e7f3@univ-a.example",
  target_course_id: "EDU101",
  target_term: "2026-fall",
};

describe("Gateway server (inject)", () => {
  let tempDir: string;
  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "gw-test-"));
  });
  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("accepts a valid enrollment_confirmation and appends to the audit trail", async () => {
    const fx = await buildFixture();
    const audit = new JsonlAuditTrail(join(tempDir, "audit.jsonl"));
    const app = await buildGateway({
      iss: HOST_ISS,
      privateJwk: fx.univB.privateJwk,
      agreementList: fx.list,
      audit,
      loggerLevel: false,
    });

    const jws = await signMessage(exampleEnrollment, fx.univA.privateJwk);
    const response = await app.inject({
      method: "POST",
      url: "/messages",
      headers: { "content-type": "application/jose" },
      payload: jws,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      ok: true,
      msg_type: "enrollment_confirmation",
      request_id: exampleEnrollment.request_id,
    });

    const entries = await audit.readAll();
    expect(entries).toHaveLength(1);
    expect(entries[0]?.iss).toBe(HOME_ISS);
    expect(entries[0]?.msg_type).toBe("enrollment_confirmation");

    await app.close();
  });

  it("rejects a body whose signature does not match any agreement-list key", async () => {
    const fx = await buildFixture();
    // Replace Univ A's published key with a different one so verification fails.
    const otherKey = await generateInstitutionKey("gw-2026-01");
    // biome-ignore lint/style/noNonNullAssertion: the fixture always has two members
    fx.list.members[0]!.jwks.keys = [otherKey.publicJwk];
    const audit = new JsonlAuditTrail(join(tempDir, "audit.jsonl"));
    const app = await buildGateway({
      iss: HOST_ISS,
      privateJwk: fx.univB.privateJwk,
      agreementList: fx.list,
      audit,
      loggerLevel: false,
    });

    const jws = await signMessage(exampleEnrollment, fx.univA.privateJwk);
    const response = await app.inject({
      method: "POST",
      url: "/messages",
      headers: { "content-type": "application/jose" },
      payload: jws,
    });

    expect(response.statusCode).toBe(400);
    expect(await audit.readAll()).toHaveLength(0);

    await app.close();
  });

  it("rejects a message whose aud names another institution (400 aud_mismatch)", async () => {
    const fx = await buildFixture();
    const audit = new JsonlAuditTrail(join(tempDir, "audit.jsonl"));
    const app = await buildGateway({
      iss: HOST_ISS,
      privateJwk: fx.univB.privateJwk,
      agreementList: fx.list,
      audit,
      loggerLevel: false,
    });

    // Validly signed by Univ A, but addressed to a third institution.
    const forwarded = { ...exampleEnrollment, aud: "https://univ-c.example" };
    const jws = await signMessage(forwarded, fx.univA.privateJwk);
    const response = await app.inject({
      method: "POST",
      url: "/messages",
      headers: { "content-type": "application/jose" },
      payload: jws,
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({
      error: "aud_mismatch",
      aud: "https://univ-c.example",
      self: HOST_ISS,
    });
    expect(await audit.readAll()).toHaveLength(0);

    await app.close();
  });

  it("rejects an empty body", async () => {
    const fx = await buildFixture();
    const audit = new JsonlAuditTrail(join(tempDir, "audit.jsonl"));
    const app = await buildGateway({
      iss: HOST_ISS,
      privateJwk: fx.univB.privateJwk,
      agreementList: fx.list,
      audit,
      loggerLevel: false,
    });

    const response = await app.inject({
      method: "POST",
      url: "/messages",
      headers: { "content-type": "application/jose" },
      payload: "",
    });

    expect(response.statusCode).toBe(400);
    await app.close();
  });

  it("rejects an enrollment for a course/term not in the offered list (400 course_not_offered)", async () => {
    const fx = await buildFixture();
    const audit = new JsonlAuditTrail(join(tempDir, "audit.jsonl"));
    const app = await buildGateway({
      iss: HOST_ISS,
      privateJwk: fx.univB.privateJwk,
      agreementList: fx.list,
      audit,
      offeredCourses: [{ course1: "EDU101", term: "2027-spring" }],
      loggerLevel: false,
    });

    // Same course, wrong term → 開講外.
    const jws = await signMessage(exampleEnrollment, fx.univA.privateJwk);
    const rejected = await app.inject({
      method: "POST",
      url: "/messages",
      headers: { "content-type": "application/jose" },
      payload: jws,
    });
    expect(rejected.statusCode).toBe(400);
    expect(rejected.json()).toMatchObject({ error: "course_not_offered" });
    expect(await audit.readAll()).toHaveLength(0);

    await app.close();
  });

  it("accepts an enrollment matching the offered list", async () => {
    const fx = await buildFixture();
    const audit = new JsonlAuditTrail(join(tempDir, "audit.jsonl"));
    const app = await buildGateway({
      iss: HOST_ISS,
      privateJwk: fx.univB.privateJwk,
      agreementList: fx.list,
      audit,
      offeredCourses: [{ course1: "EDU101", term: "2026-fall" }],
      loggerLevel: false,
    });

    const jws = await signMessage(exampleEnrollment, fx.univA.privateJwk);
    const accepted = await app.inject({
      method: "POST",
      url: "/messages",
      headers: { "content-type": "application/jose" },
      payload: jws,
    });
    expect(accepted.statusCode).toBe(200);

    await app.close();
  });

  it("rejects a duplicate enrollment_confirmation with 409", async () => {
    const fx = await buildFixture();
    const audit = new JsonlAuditTrail(join(tempDir, "audit.jsonl"));
    const app = await buildGateway({
      iss: HOST_ISS,
      privateJwk: fx.univB.privateJwk,
      agreementList: fx.list,
      audit,
      loggerLevel: false,
    });

    const jws = await signMessage(exampleEnrollment, fx.univA.privateJwk);
    const first = await app.inject({
      method: "POST",
      url: "/messages",
      headers: { "content-type": "application/jose" },
      payload: jws,
    });
    expect(first.statusCode).toBe(200);

    const second = await app.inject({
      method: "POST",
      url: "/messages",
      headers: { "content-type": "application/jose" },
      payload: jws,
    });
    expect(second.statusCode).toBe(409);
    expect(second.json()).toMatchObject({ error: "duplicate_message" });

    expect(await audit.readAll()).toHaveLength(1);
    await app.close();
  });

  it("rejects a grade_report when no prior enrollment_confirmation exists (400)", async () => {
    const fx = await buildFixture();
    const audit = new JsonlAuditTrail(join(tempDir, "audit.jsonl"));
    const app = await buildGateway({
      iss: HOME_ISS,
      privateJwk: fx.univA.privateJwk,
      agreementList: fx.list,
      audit,
      loggerLevel: false,
    });

    const jws = await signMessage(exampleGrade, fx.univB.privateJwk);
    const response = await app.inject({
      method: "POST",
      url: "/messages",
      headers: { "content-type": "application/jose" },
      payload: jws,
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({
      error: "no_matching_outgoing",
      msg_type: "grade_report",
    });
    expect(await audit.readAll()).toHaveLength(0);
    await app.close();
  });

  it("rejects a grade_report signed by a partner other than the one the enrollment was sent to (400 no_matching_outgoing)", async () => {
    const fx = await buildFixture();
    // A third partner, University C, is in University A's trust list too.
    const OTHER_ISS = "https://univ-c.example";
    const univC = await generateInstitutionKey("gw-2026-01");
    const list: AgreementList = {
      ...fx.list,
      members: [
        ...fx.list.members,
        {
          iss: OTHER_ISS,
          name: "University C",
          gateway_url: "http://placeholder.invalid",
          jwks: { keys: [univC.publicJwk] },
        },
      ],
    };
    const audit = new JsonlAuditTrail(join(tempDir, "audit-three-partners.jsonl"));
    // University A sent the enrollment to University B.
    await audit.append({
      ts: 1,
      direction: "outgoing",
      iss: HOME_ISS,
      request_id: exampleGrade.request_id,
      msg_type: "enrollment_confirmation",
      message: exampleEnrollment,
      jws: "synthetic",
    });
    const app = await buildGateway({
      iss: HOME_ISS,
      privateJwk: fx.univA.privateJwk,
      agreementList: list,
      audit,
      loggerLevel: false,
    });

    // University C answers that workflow with a validly signed grade_report.
    const fromC = await signMessage({ ...exampleGrade, iss: OTHER_ISS }, univC.privateJwk);
    const rejected = await app.inject({
      method: "POST",
      url: "/messages",
      headers: { "content-type": "application/jose" },
      payload: fromC,
    });
    expect(rejected.statusCode).toBe(400);
    expect(rejected.json()).toMatchObject({
      error: "no_matching_outgoing",
      msg_type: "grade_report",
    });
    expect(await audit.readAll()).toHaveLength(1);

    // The same grade_report from University B is accepted.
    const fromB = await signMessage(exampleGrade, fx.univB.privateJwk);
    const accepted = await app.inject({
      method: "POST",
      url: "/messages",
      headers: { "content-type": "application/jose" },
      payload: fromB,
    });
    expect(accepted.statusCode).toBe(200);
    await app.close();
  });

  it("rejects inquiry_response when no prior outgoing inquiry_request exists (400)", async () => {
    const fx = await buildFixture();
    const audit = new JsonlAuditTrail(join(tempDir, "audit.jsonl"));
    const app = await buildGateway({
      iss: HOME_ISS,
      privateJwk: fx.univA.privateJwk,
      agreementList: fx.list,
      audit,
      loggerLevel: false,
    });

    const orphanResponse: InquiryResponse = {
      iss: HOST_ISS,
      aud: HOME_ISS,
      iat: 1782864000,
      request_id: "00000000-0000-0000-0000-000000000001",
      msg_type: "inquiry_response",
      status: "acceptable",
    };
    const jws = await signMessage(orphanResponse, fx.univB.privateJwk);
    const response = await app.inject({
      method: "POST",
      url: "/messages",
      headers: { "content-type": "application/jose" },
      payload: jws,
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({
      error: "no_matching_outgoing",
      msg_type: "inquiry_response",
    });
    expect(await audit.readAll()).toHaveLength(0);
    await app.close();
  });

  it("accepts grade_report once enrollment_confirmation has arrived", async () => {
    const fx = await buildFixture();
    const audit = new JsonlAuditTrail(join(tempDir, "audit.jsonl"));

    // Univ A receives the grade_report — but first it must have already sent an
    // enrollment_confirmation (modeled here by an outgoing audit entry).
    await audit.append({
      ts: 1,
      direction: "outgoing",
      iss: HOME_ISS,
      request_id: exampleGrade.request_id,
      msg_type: "enrollment_confirmation",
      message: exampleEnrollment,
      jws: "synthetic",
    });

    const app = await buildGateway({
      iss: HOME_ISS,
      privateJwk: fx.univA.privateJwk,
      agreementList: fx.list,
      audit,
      loggerLevel: false,
    });

    const jws = await signMessage(exampleGrade, fx.univB.privateJwk);
    const response = await app.inject({
      method: "POST",
      url: "/messages",
      headers: { "content-type": "application/jose" },
      payload: jws,
    });
    expect(response.statusCode).toBe(200);
    await app.close();
  });

  // ─────────────────── enrollment_cancellation ───────────────────
  //
  // The 4 cases below verify the receiver-side preconditions in
  // `src/gateway/server.ts` + `src/workflow/state.ts` for cancellation:
  //
  //   (a) happy path     — ENROLLED → CANCELLED
  //   (b) orphan reject  — no prior workflow → 400 no_matching_outgoing
  //   (c) duplicate      — already CANCELLED → 409 duplicate_message
  //   (d) terminal reject — COMPLETED → cancellation is rejected by state machine
  //
  // (a) and (c) share the same fixture-as-host pattern: Univ B receives the
  // cancellation from Univ A. (d) uses Univ A as receiver because grade_report
  // (host → home) sets state to COMPLETED on the home side.

  const exampleCancellation: EnrollmentCancellation = {
    iss: HOME_ISS,
    aud: HOST_ISS,
    iat: 1782900000,
    request_id: "0a4d8f12-7c63-4a9b-8e12-3b5d9c2a4f1b",
    msg_type: "enrollment_cancellation",
    reason: "学生本人より履修取消の申し出があったため",
  };

  it("(a) accepts enrollment_cancellation against an ENROLLED workflow (ENROLLED → CANCELLED)", async () => {
    const fx = await buildFixture();
    const audit = new JsonlAuditTrail(join(tempDir, "audit.jsonl"));
    // Univ B has already received the enrollment from Univ A → state is ENROLLED.
    await audit.append({
      ts: 1,
      direction: "incoming",
      iss: HOME_ISS,
      request_id: exampleCancellation.request_id,
      msg_type: "enrollment_confirmation",
      message: exampleEnrollment,
      jws: "synthetic",
    });

    const app = await buildGateway({
      iss: HOST_ISS,
      privateJwk: fx.univB.privateJwk,
      agreementList: fx.list,
      audit,
      loggerLevel: false,
    });

    const jws = await signMessage(exampleCancellation, fx.univA.privateJwk);
    const response = await app.inject({
      method: "POST",
      url: "/messages",
      headers: { "content-type": "application/jose" },
      payload: jws,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      ok: true,
      request_id: exampleCancellation.request_id,
    });

    const entries = await audit.readAll();
    expect(entries).toHaveLength(2);
    expect(entries[1]?.msg_type).toBe("enrollment_cancellation");
    expect(entries[1]?.direction).toBe("incoming");
    await app.close();
  });

  it("(b) rejects orphan enrollment_cancellation for an unknown request_id (400 no_matching_outgoing)", async () => {
    const fx = await buildFixture();
    const audit = new JsonlAuditTrail(join(tempDir, "audit.jsonl"));
    // No prior entry for this request_id — receiver has never heard of the workflow.
    const app = await buildGateway({
      iss: HOST_ISS,
      privateJwk: fx.univB.privateJwk,
      agreementList: fx.list,
      audit,
      loggerLevel: false,
    });

    const orphanCancellation: EnrollmentCancellation = {
      ...exampleCancellation,
      request_id: "ffffffff-ffff-4fff-8fff-ffffffffffff",
    };
    const jws = await signMessage(orphanCancellation, fx.univA.privateJwk);
    const response = await app.inject({
      method: "POST",
      url: "/messages",
      headers: { "content-type": "application/jose" },
      payload: jws,
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({
      error: "no_matching_outgoing",
      msg_type: "enrollment_cancellation",
    });
    expect(await audit.readAll()).toHaveLength(0);
    await app.close();
  });

  it("(c) rejects duplicate enrollment_cancellation (already CANCELLED → 409)", async () => {
    const fx = await buildFixture();
    const audit = new JsonlAuditTrail(join(tempDir, "audit.jsonl"));
    // Workflow already cancelled (enrollment + cancellation already recorded).
    await audit.append({
      ts: 1,
      direction: "incoming",
      iss: HOME_ISS,
      request_id: exampleCancellation.request_id,
      msg_type: "enrollment_confirmation",
      message: exampleEnrollment,
      jws: "synthetic",
    });
    await audit.append({
      ts: 2,
      direction: "incoming",
      iss: HOME_ISS,
      request_id: exampleCancellation.request_id,
      msg_type: "enrollment_cancellation",
      message: exampleCancellation,
      jws: "synthetic-cancel",
    });

    const app = await buildGateway({
      iss: HOST_ISS,
      privateJwk: fx.univB.privateJwk,
      agreementList: fx.list,
      audit,
      loggerLevel: false,
    });

    const jws = await signMessage(exampleCancellation, fx.univA.privateJwk);
    const response = await app.inject({
      method: "POST",
      url: "/messages",
      headers: { "content-type": "application/jose" },
      payload: jws,
    });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({
      error: "duplicate_message",
      msg_type: "enrollment_cancellation",
    });
    // Audit unchanged (still 2 entries — duplicate is not appended).
    expect(await audit.readAll()).toHaveLength(2);
    await app.close();
  });

  it("(d) rejects enrollment_cancellation against a COMPLETED workflow (state machine: terminal)", async () => {
    const fx = await buildFixture();
    const audit = new JsonlAuditTrail(join(tempDir, "audit.jsonl"));
    // Univ A: sent enrollment_confirmation, then received grade_report → COMPLETED.
    await audit.append({
      ts: 1,
      direction: "outgoing",
      iss: HOME_ISS,
      request_id: exampleCancellation.request_id,
      msg_type: "enrollment_confirmation",
      message: exampleEnrollment,
      jws: "synthetic",
    });
    await audit.append({
      ts: 2,
      direction: "incoming",
      iss: HOST_ISS,
      request_id: exampleCancellation.request_id,
      msg_type: "grade_report",
      message: exampleGrade,
      jws: "synthetic-grade",
    });

    const app = await buildGateway({
      iss: HOME_ISS,
      privateJwk: fx.univA.privateJwk,
      agreementList: fx.list,
      audit,
      loggerLevel: false,
    });

    // Univ B (host) sends a late cancellation to Univ A — state is already COMPLETED.
    const lateCancel: EnrollmentCancellation = {
      ...exampleCancellation,
      iss: HOST_ISS,
      aud: HOME_ISS,
      reason: "コース閉講により受入中止 (late)",
    };
    const jws = await signMessage(lateCancel, fx.univB.privateJwk);
    const response = await app.inject({
      method: "POST",
      url: "/messages",
      headers: { "content-type": "application/jose" },
      payload: jws,
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({
      error: "invalid_state_transition",
      msg_type: "enrollment_cancellation",
      current_state: "COMPLETED",
    });
    // Audit still 2 entries — the rejected cancellation is not appended.
    expect(await audit.readAll()).toHaveLength(2);
    await app.close();
  });

  // ─────────────────── /enrollment_cancellation ───────────────────

  it("serves /health", async () => {
    const fx = await buildFixture();
    const audit = new JsonlAuditTrail(join(tempDir, "audit.jsonl"));
    const app = await buildGateway({
      iss: HOST_ISS,
      privateJwk: fx.univB.privateJwk,
      agreementList: fx.list,
      audit,
      loggerLevel: false,
    });

    const res = await app.inject({ method: "GET", url: "/health" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, iss: HOST_ISS });

    await app.close();
  });

  it("enabled_msg_types — rejects an inquiry_request when not in the allowlist", async () => {
    const fx = await buildFixture();
    const auditB = new JsonlAuditTrail(join(tempDir, "audit.jsonl"));
    const app = await buildGateway({
      iss: HOST_ISS,
      privateJwk: fx.univB.privateJwk,
      agreementList: fx.list,
      audit: auditB,
      loggerLevel: false,
      enabledMsgTypes: ["enrollment_confirmation", "grade_report", "enrollment_cancellation"],
    });

    const inquiry = {
      iss: HOME_ISS,
      aud: HOST_ISS,
      iat: 1782864000,
      request_id: "a1b2c3d4-e5f6-4789-abcd-ef0123456789",
      msg_type: "inquiry_request" as const,
      student_shared_id: "test-001@univ-a.example",
      target_course_id: "EDU101",
      target_term: "2026-fall",
      response_deadline: "2026-07-01",
    };
    const jws = await signMessage(inquiry, fx.univA.privateJwk);
    const response = await app.inject({
      method: "POST",
      url: "/messages",
      headers: { "content-type": "application/jose" },
      payload: jws,
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({
      error: "msg_type_disabled",
      msg_type: "inquiry_request",
    });

    const entries = await auditB.readAll();
    expect(entries).toHaveLength(0);

    await app.close();
  });

  it("workflow list: 受信メッセージ pill filter surfaces the CSV download shortcut", async () => {
    const fx = await buildFixture();
    const audit = new JsonlAuditTrail(join(tempDir, "audit.jsonl"));
    const app = await buildGateway({
      iss: HOST_ISS,
      privateJwk: fx.univB.privateJwk,
      agreementList: fx.list,
      audit,
      loggerLevel: false,
    });

    const jws = await signMessage(exampleEnrollment, fx.univA.privateJwk);
    const received = await app.inject({
      method: "POST",
      url: "/messages",
      headers: { "content-type": "application/jose" },
      payload: jws,
    });
    expect(received.statusCode).toBe(200);

    // The filter pills are offered on the unfiltered list, but the
    // download shortcut only appears once a filter is applied.
    const unfiltered = await app.inject({ method: "GET", url: "/ui/workflows" });
    expect(unfiltered.body).toContain("受信メッセージで絞り込み");
    expect(unfiltered.body).toContain("送信メッセージで絞り込み");
    expect(unfiltered.body).not.toContain("この種別の受信メッセージを CSV ダウンロード");
    // Transaction-number link carries the full UUID as a hover tooltip.
    expect(unfiltered.body).toContain(`title="${exampleEnrollment.request_id}">`);

    const filtered = await app.inject({
      method: "GET",
      url: "/ui/workflows?msg_type=enrollment_confirmation&direction=incoming",
    });
    expect(filtered.body).toContain("この種別の受信メッセージを CSV ダウンロード");
    expect(filtered.body).toContain("/ui/csv/select?kind=enrollment");
    // Pills toggle: the active pill links back to the unfiltered list.
    expect(filtered.body).toContain('<a href="/ui/workflows" class="button" ');
    expect(filtered.body).not.toContain("解除 ✕");

    // An empty result must not offer a download button (dead end).
    const empty = await app.inject({
      method: "GET",
      url: "/ui/workflows?msg_type=enrollment_cancellation&direction=incoming",
    });
    expect(empty.body).toContain("該当ワークフローがありません");
    expect(empty.body).not.toContain("この種別の受信メッセージを CSV ダウンロード");

    await app.close();
  });

  it("workflow list: awaiting_upload drill-down highlights the 成績通知準備 pill", async () => {
    const fx = await buildFixture();
    const audit = new JsonlAuditTrail(join(tempDir, "audit.jsonl"));
    const app = await buildGateway({
      iss: HOST_ISS,
      privateJwk: fx.univB.privateJwk,
      agreementList: fx.list,
      audit,
      role: "host",
      loggerLevel: false,
    });

    // Dashboard 受講中 (host) links to ?awaiting_upload=1 without a stage
    // param (count parity with the download-gated tile) — the pill row
    // must still show which stage the operator landed on.
    const page = await app.inject({ method: "GET", url: "/ui/workflows?awaiting_upload=1" });
    expect(page.body).toMatch(/class="button" [^>]*>\s*成績通知準備/);
    expect(page.body).not.toMatch(/class="button" [^>]*>\s*すべての段階/);

    // Without the filter, すべての段階 is the active pill again.
    const plain = await app.inject({ method: "GET", url: "/ui/workflows" });
    expect(plain.body).toMatch(/class="button" [^>]*>\s*すべての段階/);

    await app.close();
  });

  it("audit page renders transaction numbers with institution_codes", async () => {
    const fx = await buildFixture();
    const audit = new JsonlAuditTrail(join(tempDir, "audit.jsonl"));
    const app = await buildGateway({
      iss: HOST_ISS,
      privateJwk: fx.univB.privateJwk,
      agreementList: fx.list,
      audit,
      institutionCodes: { [HOME_ISS]: "UNA", [HOST_ISS]: "UNB" },
      loggerLevel: false,
    });

    const jws = await signMessage(exampleEnrollment, fx.univA.privateJwk);
    await app.inject({
      method: "POST",
      url: "/messages",
      headers: { "content-type": "application/jose" },
      payload: jws,
    });

    // The workflow list already honored the code map; the audit page must
    // agree with it instead of falling back to hostname-derived A-B codes.
    const auditPage = await app.inject({ method: "GET", url: "/ui/audit" });
    expect(auditPage.body).toContain("UNA-UNB-");
    expect(auditPage.body).not.toContain(">A-B-");

    await app.close();
  });

  it("workflow list & detail surface undownloaded incoming messages as 要CSVダウンロード", async () => {
    const fx = await buildFixture();
    const audit = new JsonlAuditTrail(join(tempDir, "audit.jsonl"));
    const app = await buildGateway({
      iss: HOST_ISS,
      privateJwk: fx.univB.privateJwk,
      agreementList: fx.list,
      audit,
      role: "host",
      loggerLevel: false,
    });

    const jws = await signMessage(exampleEnrollment, fx.univA.privateJwk);
    await app.inject({
      method: "POST",
      url: "/messages",
      headers: { "content-type": "application/jose" },
      payload: jws,
    });

    // The protocol's next step is the grade_report, but the operator's
    // real next task is downloading the received enrollment CSV — the
    // list's 次のアクション must say so until the download happens.
    const list = await app.inject({ method: "GET", url: "/ui/workflows" });
    expect(list.body).toContain("要CSVダウンロード (受講登録)");
    // 学生 / 科目 columns spare the detail-page round trip; the constant
    // 役割 column is dropped on a role-fixed gateway.
    // v2: names never cross the wire — the 学生 cell shows the local
    // 学生ID derived from student_shared_id's local part instead.
    expect(list.body).not.toContain("山田 太郎");
    expect(list.body).toContain("a4b8c2d1e7f3");
    expect(list.body).toContain("EDU101");
    expect(list.body).not.toContain("host (受信側)");

    const detail = await app.inject({
      method: "GET",
      url: `/ui/workflow/${exampleEnrollment.request_id}`,
    });
    expect(detail.body).toContain("要CSVダウンロード");
    expect(detail.body).toContain("受講登録 CSV をダウンロード");

    // Once downloaded, the button gives way to a muted note + re-download
    // link, and the next-action column reverts to the protocol step.
    await new JsonlDownloadLog(join(tempDir, "downloads.jsonl")).append({
      ts: 1,
      request_id: exampleEnrollment.request_id,
      msg_type: "enrollment_confirmation",
    });
    const afterDl = await app.inject({
      method: "GET",
      url: "/ui/workflows?msg_type=enrollment_confirmation&direction=incoming",
    });
    expect(afterDl.body).not.toContain("この種別の受信メッセージを CSV ダウンロード");
    expect(afterDl.body).toContain("すべてダウンロード済みです");
    expect(afterDl.body).toContain("再ダウンロードはこちら");
    expect(afterDl.body).not.toContain("要CSVダウンロード (受講登録)");

    await app.close();
  });

  it("pilot subset prunes unreachable stage pills and merges message pills into one role-aware row", async () => {
    const fx = await buildFixture();
    const audit = new JsonlAuditTrail(join(tempDir, "audit.jsonl"));
    const app = await buildGateway({
      iss: HOST_ISS,
      privateJwk: fx.univB.privateJwk,
      agreementList: fx.list,
      audit,
      role: "host",
      enabledMsgTypes: ["enrollment_confirmation", "grade_report", "enrollment_cancellation"],
      loggerLevel: false,
    });

    const page = await app.inject({ method: "GET", url: "/ui/workflows" });
    // Unreachable without the inquiry phase — permanently-0 pills read as bugs.
    expect(page.body).not.toContain("受講登録待ち");
    expect(page.body).not.toContain("照会応答準備");
    expect(page.body).not.toContain("拒否済");
    expect(page.body).toContain("成績通知準備");
    // Role fixes each type's direction, so 受信/送信 collapse into one row.
    expect(page.body).toContain("メッセージで絞り込み");
    expect(page.body).not.toContain("受信メッセージで絞り込み");
    expect(page.body).toContain("受講登録 (受信)");
    expect(page.body).toContain("成績通知 (送信)");
    expect(page.body).toContain("受講取消 (受信)");

    await app.close();
  });
});

describe("Gateway end-to-end (real port)", () => {
  let tempDir: string;
  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "gw-e2e-"));
  });
  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("Univ A signs an enrollment_confirmation, posts to Univ B Gateway, Univ B audit captures it", async () => {
    const fx = await buildFixture();

    const auditB = new JsonlAuditTrail(join(tempDir, "univ-b-audit.jsonl"));
    const appB = await buildGateway({
      iss: HOST_ISS,
      privateJwk: fx.univB.privateJwk,
      agreementList: fx.list,
      audit: auditB,
      loggerLevel: false,
    });

    await appB.listen({ port: 0, host: "127.0.0.1" });
    const address = appB.server.address() as AddressInfo;
    const recipientUrl = `http://127.0.0.1:${address.port}`;

    const result = await sendMessage(exampleEnrollment, HOST_ISS, {
      agreementList: fx.list,
      privateJwk: fx.univA.privateJwk,
      gatewayUrlOverride: recipientUrl,
    });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      ok: true,
      request_id: exampleEnrollment.request_id,
    });

    const entries = await auditB.readAll();
    expect(entries).toHaveLength(1);
    expect(entries[0]?.iss).toBe(HOME_ISS);
    expect(entries[0]?.msg_type).toBe("enrollment_confirmation");

    await appB.close();
  });

  it("Univ B signs a grade_report, posts to Univ A Gateway (after enrollment), Univ A audit captures it", async () => {
    const fx = await buildFixture();

    const auditA = new JsonlAuditTrail(join(tempDir, "univ-a-audit.jsonl"));
    // The Gateway state check requires a prior enrollment_confirmation for
    // the same request_id; we synthesize one as an outgoing audit entry
    // (representing Univ A having already sent it) so the workflow is in
    // the ENROLLED state before the grade_report arrives.
    await auditA.append({
      ts: 1,
      direction: "outgoing",
      iss: HOME_ISS,
      request_id: exampleGrade.request_id,
      msg_type: "enrollment_confirmation",
      message: exampleEnrollment,
      jws: "synthetic",
    });

    const appA = await buildGateway({
      iss: HOME_ISS,
      privateJwk: fx.univA.privateJwk,
      agreementList: fx.list,
      audit: auditA,
      loggerLevel: false,
    });

    await appA.listen({ port: 0, host: "127.0.0.1" });
    const address = appA.server.address() as AddressInfo;
    const recipientUrl = `http://127.0.0.1:${address.port}`;

    const result = await sendMessage(exampleGrade, HOME_ISS, {
      agreementList: fx.list,
      privateJwk: fx.univB.privateJwk,
      gatewayUrlOverride: recipientUrl,
    });
    expect(result.status).toBe(200);

    const entries = await auditA.readAll();
    expect(entries).toHaveLength(2);
    expect(entries[1]?.iss).toBe(HOST_ISS);
    expect(entries[1]?.msg_type).toBe("grade_report");
    await appA.close();
  });

  it("does not return the home's student number in the response to a grade_report", async () => {
    const fx = await buildFixture();
    const auditA = new JsonlAuditTrail(join(tempDir, "univ-a-audit-no-leak.jsonl"));
    // The home sent the enrollment and recorded its own student number.
    await auditA.append({
      ts: 1,
      direction: "outgoing",
      iss: HOME_ISS,
      request_id: exampleGrade.request_id,
      msg_type: "enrollment_confirmation",
      message: exampleEnrollment,
      jws: "synthetic",
      local_context: { 学生ID: "24K0001" },
    });
    const appA = await buildGateway({
      iss: HOME_ISS,
      privateJwk: fx.univA.privateJwk,
      agreementList: fx.list,
      audit: auditA,
      loggerLevel: false,
    });
    const response = await appA.inject({
      method: "POST",
      url: "/messages",
      headers: { "content-type": "application/jose" },
      payload: await signMessage(exampleGrade, fx.univB.privateJwk),
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      ok: true,
      request_id: exampleGrade.request_id,
      msg_type: "grade_report",
    });
    expect(response.body).not.toContain("24K0001");
    // The student number stays in the home's own audit trail.
    const entries = await auditA.readAll();
    expect(entries[1]?.local_context?.学生ID).toBe("24K0001");
    await appA.close();
  });

  it("同一 学生×コース×年度 の受講登録は request_id が違っても 409 duplicate_enrollment、取消後は再登録できる", async () => {
    const fx = await buildFixture();
    const auditB = new JsonlAuditTrail(join(tempDir, "univ-b-audit.jsonl"));
    const appB = await buildGateway({
      iss: HOST_ISS,
      privateJwk: fx.univB.privateJwk,
      agreementList: fx.list,
      audit: auditB,
      loggerLevel: false,
    });
    await appB.listen({ port: 0, host: "127.0.0.1" });
    const address = appB.server.address() as AddressInfo;
    const opts = {
      agreementList: fx.list,
      privateJwk: fx.univA.privateJwk,
      gatewayUrlOverride: `http://127.0.0.1:${address.port}`,
    };

    // 1 通目: 受理
    const first = await sendMessage(exampleEnrollment, HOST_ISS, opts);
    expect(first.status).toBe(200);

    // 2 通目: request_id を変えても同一トリプルなので 409 duplicate_enrollment
    const dupId = "0a4d8f12-7c63-4a9b-8e12-3b5d9c2a4f99";
    const second = await sendMessage({ ...exampleEnrollment, request_id: dupId }, HOST_ISS, opts);
    expect(second.status).toBe(409);
    expect(second.body).toMatchObject({
      error: "duplicate_enrollment",
      prior_request_id: exampleEnrollment.request_id,
    });

    // 取消を受理させると、同一トリプルの再登録は通る (取消→再履修)
    const cancel: EnrollmentCancellation = {
      iss: HOME_ISS,
      aud: HOST_ISS,
      iat: exampleEnrollment.iat + 10,
      request_id: exampleEnrollment.request_id,
      msg_type: "enrollment_cancellation",
      reason: "履修取消",
    };
    const cancelRes = await sendMessage(cancel, HOST_ISS, opts);
    expect(cancelRes.status).toBe(200);
    const third = await sendMessage({ ...exampleEnrollment, request_id: dupId }, HOST_ISS, opts);
    expect(third.status).toBe(200);

    await appB.close();
  });

  it("wire_log_stdout: 有効時は送信・受信・応答が [wire] 行として標準出力に出る", async () => {
    const fx = await buildFixture();
    const auditB = new JsonlAuditTrail(join(tempDir, "univ-b-audit.jsonl"));
    const appB = await buildGateway({
      iss: HOST_ISS,
      privateJwk: fx.univB.privateJwk,
      agreementList: fx.list,
      audit: auditB,
      loggerLevel: false,
    });
    await appB.listen({ port: 0, host: "127.0.0.1" });
    const address = appB.server.address() as AddressInfo;
    const recipientUrl = `http://127.0.0.1:${address.port}`;

    const lines: string[] = [];
    const origLog = console.log;
    console.log = (...a: unknown[]) => {
      lines.push(a.join(" "));
    };
    setWireLogEnabled(true);
    try {
      await sendMessage(exampleEnrollment, HOST_ISS, {
        agreementList: fx.list,
        privateJwk: fx.univA.privateJwk,
        gatewayUrlOverride: recipientUrl,
      });
    } finally {
      setWireLogEnabled(false);
      console.log = origLog;
    }
    await appB.close();

    const wire = lines.filter((l) => l.startsWith("[wire] "));
    // 送信 payload・受信 payload・応答の 3 系統が揃う
    expect(wire.some((l) => l.includes("SEND →") && l.includes(exampleEnrollment.request_id))).toBe(
      true,
    );
    expect(wire.some((l) => l.includes(`RECV ← ${HOME_ISS}`))).toBe(true);
    expect(wire.some((l) => l.includes("RECV reply status=200"))).toBe(true);
    expect(wire.some((l) => l.includes(`payload={"iss"`))).toBe(true);
  });

  it("wire_log_stdout: 既定(無効)では [wire] 行は出ない", async () => {
    const fx = await buildFixture();
    const auditB = new JsonlAuditTrail(join(tempDir, "univ-b-audit.jsonl"));
    const appB = await buildGateway({
      iss: HOST_ISS,
      privateJwk: fx.univB.privateJwk,
      agreementList: fx.list,
      audit: auditB,
      loggerLevel: false,
    });
    await appB.listen({ port: 0, host: "127.0.0.1" });
    const address = appB.server.address() as AddressInfo;
    const recipientUrl = `http://127.0.0.1:${address.port}`;

    const lines: string[] = [];
    const origLog = console.log;
    console.log = (...a: unknown[]) => {
      lines.push(a.join(" "));
    };
    try {
      await sendMessage(exampleEnrollment, HOST_ISS, {
        agreementList: fx.list,
        privateJwk: fx.univA.privateJwk,
        gatewayUrlOverride: recipientUrl,
      });
    } finally {
      console.log = origLog;
    }
    await appB.close();
    expect(lines.filter((l) => l.startsWith("[wire] "))).toHaveLength(0);
  });
});

describe("Gateway end-to-end (mTLS)", () => {
  let tempDir: string;
  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "gw-mtls-"));
  });
  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("accepts inbound /messages when the client presents a trusted cert", async () => {
    const fx = await buildMtlsFixture();
    const auditB = new JsonlAuditTrail(join(tempDir, "host-audit.jsonl"));
    const appB = await buildGateway({
      iss: HOST_ISS,
      privateJwk: fx.univB.privateJwk,
      agreementList: fx.list,
      audit: auditB,
      loggerLevel: false,
      routes: "messages",
      https: {
        key: fx.univBCert.privateKeyPem,
        cert: fx.univBCert.certPem,
        ca: fx.univACert.certPem,
        requestCert: true,
        rejectUnauthorized: true,
      },
    });
    await appB.listen({ port: 0, host: "127.0.0.1" });
    const address = appB.server.address() as AddressInfo;
    const recipientUrl = `https://127.0.0.1:${address.port}`;

    const result = await sendMessage(exampleEnrollment, HOST_ISS, {
      agreementList: fx.list,
      privateJwk: fx.univA.privateJwk,
      gatewayUrlOverride: recipientUrl,
      tls: {
        key: Buffer.from(fx.univACert.privateKeyPem),
        cert: Buffer.from(fx.univACert.certPem),
      },
    });
    expect(result.status).toBe(200);

    const entries = await auditB.readAll();
    expect(entries).toHaveLength(1);
    expect(entries[0]?.msg_type).toBe("enrollment_confirmation");

    await appB.close();
  });

  it("rejects the handshake when the client cert is not in the CA pool", async () => {
    const fx = await buildMtlsFixture();
    const rogueCert = generateInstitutionCertificate({
      iss: "https://rogue.example",
      hostnames: ["rogue"],
    });
    const auditB = new JsonlAuditTrail(join(tempDir, "host-audit.jsonl"));
    const appB = await buildGateway({
      iss: HOST_ISS,
      privateJwk: fx.univB.privateJwk,
      agreementList: fx.list,
      audit: auditB,
      loggerLevel: false,
      routes: "messages",
      https: {
        key: fx.univBCert.privateKeyPem,
        cert: fx.univBCert.certPem,
        ca: fx.univACert.certPem,
        requestCert: true,
        rejectUnauthorized: true,
      },
    });
    await appB.listen({ port: 0, host: "127.0.0.1" });
    const address = appB.server.address() as AddressInfo;
    const recipientUrl = `https://127.0.0.1:${address.port}`;

    await expect(
      sendMessage(exampleEnrollment, HOST_ISS, {
        agreementList: fx.list,
        privateJwk: fx.univA.privateJwk,
        gatewayUrlOverride: recipientUrl,
        tls: {
          key: Buffer.from(rogueCert.privateKeyPem),
          cert: Buffer.from(rogueCert.certPem),
        },
      }),
    ).rejects.toThrow();

    const entries = await auditB.readAll();
    expect(entries).toHaveLength(0);

    await appB.close();
  });
});

interface MtlsFixture extends PoCFixture {
  univACert: { privateKeyPem: string; certPem: string };
  univBCert: { privateKeyPem: string; certPem: string };
}

async function buildMtlsFixture(): Promise<MtlsFixture> {
  const base = await buildFixture();
  const univACert = generateInstitutionCertificate({
    iss: HOME_ISS,
    hostnames: ["univ-a", "127.0.0.1"],
  });
  const univBCert = generateInstitutionCertificate({
    iss: HOST_ISS,
    hostnames: ["univ-b", "127.0.0.1"],
  });
  // Attach tls_cert_pem to each member so the client picks it up as the CA.
  const list: AgreementList = {
    version: 1,
    members: base.list.members.map((m) =>
      m.iss === HOME_ISS
        ? { ...m, tls_cert_pem: univACert.certPem }
        : m.iss === HOST_ISS
          ? { ...m, tls_cert_pem: univBCert.certPem }
          : m,
    ),
  };
  return { ...base, list, univACert, univBCert };
}
