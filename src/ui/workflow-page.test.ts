import { describe, expect, it } from "vitest";
import { JsonlDownloadLog } from "../audit/downloads.js";
import type { AuditEntry } from "../audit/jsonl.js";
import type { Message } from "../messages/index.js";
import {
  isFullyDone,
  needsGradeUpload,
  pendingCsvDownloads,
  reachableStages,
  relevantStagesForRole,
} from "./workflow-page.js";

function entry(args: {
  direction: "incoming" | "outgoing";
  msg_type: AuditEntry["msg_type"];
  request_id: string;
}): AuditEntry {
  return {
    ts: 0,
    direction: args.direction,
    iss: "https://univ-a.example",
    request_id: args.request_id,
    msg_type: args.msg_type,
    message: {
      iss: "https://univ-a.example",
      iat: 0,
      request_id: args.request_id,
      msg_type: args.msg_type,
    } as Message,
    jws: "x",
  };
}

/**
 * 要CSVアップロード gate (host owes a grade): enrollment downloaded, no
 * grade sent, and no *downloaded* cancellation. A received-but-not-yet-
 * downloaded cancellation still counts — the count drops on the
 * cancellation download, not on receipt.
 */
describe("needsGradeUpload", () => {
  const REQ = "req-1";
  const enrollKey = JsonlDownloadLog.keyOf(REQ, "enrollment_confirmation");
  const cancelKey = JsonlDownloadLog.keyOf(REQ, "enrollment_cancellation");
  const incomingEnroll = entry({
    direction: "incoming",
    msg_type: "enrollment_confirmation",
    request_id: REQ,
  });
  const incomingCancel = entry({
    direction: "incoming",
    msg_type: "enrollment_cancellation",
    request_id: REQ,
  });
  const outgoingGrade = entry({
    direction: "outgoing",
    msg_type: "grade_report",
    request_id: REQ,
  });

  it("true when enrollment downloaded, no grade, no cancellation", () => {
    expect(needsGradeUpload([incomingEnroll], new Set([enrollKey]))).toBe(true);
  });

  it("false when enrollment received but NOT downloaded", () => {
    expect(needsGradeUpload([incomingEnroll], new Set())).toBe(false);
  });

  it("false once the grade has been sent", () => {
    expect(needsGradeUpload([incomingEnroll, outgoingGrade], new Set([enrollKey]))).toBe(false);
  });

  it("still true when a cancellation arrived but is NOT yet downloaded", () => {
    expect(needsGradeUpload([incomingEnroll, incomingCancel], new Set([enrollKey]))).toBe(true);
  });

  it("false once the cancellation has been downloaded (student un-enrolled)", () => {
    expect(
      needsGradeUpload([incomingEnroll, incomingCancel], new Set([enrollKey, cancelKey])),
    ).toBe(false);
  });
});

/**
 * 次のアクション translation: incoming messages still awaiting CSV
 * download are the operator's real next task, even when the protocol
 * stage is already terminal (completed / cancelled).
 */
describe("pendingCsvDownloads", () => {
  const REQ = "req-1";
  const incomingGrade = entry({
    direction: "incoming",
    msg_type: "grade_report",
    request_id: REQ,
  });
  const incomingEnroll = entry({
    direction: "incoming",
    msg_type: "enrollment_confirmation",
    request_id: REQ,
  });
  const outgoingGrade = entry({
    direction: "outgoing",
    msg_type: "grade_report",
    request_id: REQ,
  });

  it("reports an undownloaded incoming grade (home, completed-but-not-done)", () => {
    expect(pendingCsvDownloads([incomingGrade], new Set())).toEqual(["grade_report"]);
  });

  it("empty once the grade has been downloaded", () => {
    const key = JsonlDownloadLog.keyOf(REQ, "grade_report");
    expect(pendingCsvDownloads([incomingGrade], new Set([key]))).toEqual([]);
  });

  it("ignores outgoing messages (host's sent grade owes nothing)", () => {
    expect(pendingCsvDownloads([outgoingGrade], new Set())).toEqual([]);
  });

  it("lists multiple undownloaded incoming types once each", () => {
    expect(pendingCsvDownloads([incomingEnroll, incomingEnroll, incomingGrade], new Set())).toEqual(
      ["enrollment_confirmation", "grade_report"],
    );
  });
});

/**
 * 全完了 gate: a completed workflow is "done" unless it has an incoming
 * grade_report still awaiting download. Home (incoming grade) must
 * download it; host (outgoing grade) is done on send.
 */
describe("isFullyDone", () => {
  const REQ = "req-9";
  const gradeKey = JsonlDownloadLog.keyOf(REQ, "grade_report");
  const incomingGrade = entry({
    direction: "incoming",
    msg_type: "grade_report",
    request_id: REQ,
  });
  const outgoingGrade = entry({
    direction: "outgoing",
    msg_type: "grade_report",
    request_id: REQ,
  });
  const outgoingEnroll = entry({
    direction: "outgoing",
    msg_type: "enrollment_confirmation",
    request_id: REQ,
  });

  it("home: received grade downloaded → fully done", () => {
    expect(isFullyDone([outgoingEnroll, incomingGrade], new Set([gradeKey]))).toBe(true);
  });

  it("home: received grade NOT downloaded → not fully done", () => {
    expect(isFullyDone([outgoingEnroll, incomingGrade], new Set())).toBe(false);
  });

  it("host: outgoing grade (no incoming grade) → always fully done", () => {
    const incomingEnroll = entry({
      direction: "incoming",
      msg_type: "enrollment_confirmation",
      request_id: REQ,
    });
    expect(isFullyDone([incomingEnroll, outgoingGrade], new Set())).toBe(true);
  });
});

/**
 * Stage-pill pruning by role. Each non-terminal stage belongs to exactly
 * one side; terminals (completed/cancelled/rejected) belong to both. A
 * role-unset Gateway keeps every stage.
 */
describe("relevantStagesForRole", () => {
  const TERMINAL = ["completed", "cancelled", "rejected"];
  const HOME_ONLY = ["inquiry_pending", "enroll_to_send", "grade_pending"];
  const HOST_ONLY = ["inquiry_to_reply", "enroll_to_receive", "grade_to_send"];

  it("role unset → all 9 stages", () => {
    expect(relevantStagesForRole(undefined)).toHaveLength(9);
  });

  it("home keeps its own non-terminal stages + terminals, drops host stages", () => {
    const stages = relevantStagesForRole("home");
    for (const s of HOME_ONLY) expect(stages).toContain(s);
    for (const s of TERMINAL) expect(stages).toContain(s);
    for (const s of HOST_ONLY) expect(stages).not.toContain(s);
  });

  it("host keeps its own non-terminal stages + terminals, drops home stages", () => {
    const stages = relevantStagesForRole("host");
    for (const s of HOST_ONLY) expect(stages).toContain(s);
    for (const s of TERMINAL) expect(stages).toContain(s);
    for (const s of HOME_ONLY) expect(stages).not.toContain(s);
  });

  it("home and host stage sets are disjoint except for terminals", () => {
    const home = new Set(relevantStagesForRole("home"));
    const host = new Set(relevantStagesForRole("host"));
    const shared = [...home].filter((s) => host.has(s));
    expect(shared.sort()).toEqual([...TERMINAL].sort());
  });
});

/**
 * Stage pills must not offer stages the deployment's message subset can
 * never reach — e.g. 受講登録待ち with no inquiry phase is permanently 0
 * and reads as a bug.
 */
describe("reachableStages", () => {
  const PILOT_SUBSET = ["enrollment_confirmation", "grade_report", "enrollment_cancellation"];

  it("pilot subset, host → 成績通知準備 + 全完了 + 取消済 only", () => {
    expect(reachableStages("host", PILOT_SUBSET)).toEqual([
      "grade_to_send",
      "completed",
      "cancelled",
    ]);
  });

  it("pilot subset, home → 成績通知待ち + 全完了 + 取消済 only", () => {
    expect(reachableStages("home", PILOT_SUBSET)).toEqual([
      "grade_pending",
      "completed",
      "cancelled",
    ]);
  });

  it("no enabledMsgTypes restriction → same as relevantStagesForRole", () => {
    expect(reachableStages("host", undefined)).toEqual(relevantStagesForRole("host"));
  });

  it("subset without cancellation also drops 取消済", () => {
    expect(reachableStages("home", ["enrollment_confirmation", "grade_report"])).toEqual([
      "grade_pending",
      "completed",
    ]);
  });
});
