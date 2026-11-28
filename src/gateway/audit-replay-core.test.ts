import { describe, expect, it, vi } from "vitest";
import type { AuditEntry } from "../audit/jsonl.js";
import type { AgreementList } from "../keys/agreement-list.js";
import type { Message } from "../messages/index.js";
import { pickRecipient, runAuditReplay } from "./audit-replay-core.js";

const HOME_ISS = "https://univ-a.example";
const HOST_ISS = "https://univ-b.example";

const dummyAgreementList: AgreementList = {
  version: 1,
  members: [
    {
      iss: HOME_ISS,
      name: "Univ A",
      gateway_url: "http://placeholder.invalid",
      jwks: { keys: [] },
    },
    {
      iss: HOST_ISS,
      name: "Univ B",
      gateway_url: "http://placeholder.invalid",
      jwks: { keys: [] },
    },
  ],
};

function outgoingEntry(
  request_id: string,
  msg_type: AuditEntry["msg_type"],
  options: {
    failed?: boolean;
    exception?: boolean;
    recipient_iss?: string;
    ts?: number;
  } = {},
): AuditEntry {
  const local_context: Record<string, string> = {};
  if (options.failed) local_context._failed = "400";
  if (options.exception) local_context._exception = "ECONNRESET";
  return {
    ts: options.ts ?? 0,
    direction: "outgoing",
    iss: HOME_ISS,
    request_id,
    msg_type,
    message: {
      iss: HOME_ISS,
      iat: 0,
      request_id,
      msg_type,
      target_course_id: "COURSE-101",
      target_term: "2026-fall",
      prerequisites_completed: [],
    } as Message,
    jws: `synthetic.jws.${request_id}`,
    local_context,
    recipient_iss: options.recipient_iss ?? HOST_ISS,
  };
}

describe("pickRecipient", () => {
  it("uses recipient_iss field when present", () => {
    const e = outgoingEntry("R1", "inquiry_request", {
      recipient_iss: "https://univ-c.example",
    });
    expect(pickRecipient(e, dummyAgreementList, HOME_ISS)).toBe("https://univ-c.example");
  });

  it("falls back to 'the other peer' when N=2 and no recipient_iss", () => {
    const e: AuditEntry = {
      ...outgoingEntry("R1", "inquiry_request"),
      recipient_iss: undefined,
    };
    expect(pickRecipient(e, dummyAgreementList, HOME_ISS)).toBe(HOST_ISS);
  });

  it("returns null when N>2 and no recipient_iss + no peerHint", () => {
    const list: AgreementList = {
      version: 1,
      members: [
        ...dummyAgreementList.members,
        {
          iss: "https://univ-c.example",
          name: "Univ C",
          gateway_url: "http://placeholder.invalid",
          jwks: { keys: [] },
        },
      ],
    };
    const e: AuditEntry = {
      ...outgoingEntry("R1", "inquiry_request"),
      recipient_iss: undefined,
    };
    expect(pickRecipient(e, list, HOME_ISS)).toBeNull();
  });
});

describe("runAuditReplay — failed-attempt skip (B-7 regression)", () => {
  beforeEach_mockFetch();

  it("skips entries flagged with _failed and counts them in skipped_failed", async () => {
    const audit: AuditEntry[] = [
      outgoingEntry("R1", "inquiry_request"), // good
      outgoingEntry("R2", "inquiry_request", { failed: true }), // skip
      outgoingEntry("R3", "enrollment_confirmation"), // good
      outgoingEntry("R4", "enrollment_confirmation", { exception: true }), // skip
    ];
    const result = await runAuditReplay(audit, dummyAgreementList, HOME_ISS);
    expect(result.selected).toBe(2);
    expect(result.skipped_failed).toBe(2);
    expect(result.replayed).toBe(2);
    expect(result.rows.map((r) => r.request_id)).toEqual(["R1", "R3"]);
  });

  it("preserves successful entries even if both failed and successful entries exist for related rows", async () => {
    const audit: AuditEntry[] = [
      // First attempt failed (different request_id, would have created phantom workflow if replayed)
      outgoingEntry("R1-failed-attempt", "inquiry_request", { failed: true }),
      // Successful retry under a new request_id
      outgoingEntry("R2-success", "inquiry_request"),
    ];
    const result = await runAuditReplay(audit, dummyAgreementList, HOME_ISS);
    expect(result.selected).toBe(1);
    expect(result.skipped_failed).toBe(1);
    expect(result.rows[0]?.request_id).toBe("R2-success");
  });

  it("counts 0 skipped when no failed entries are present", async () => {
    const audit: AuditEntry[] = [
      outgoingEntry("R1", "inquiry_request"),
      outgoingEntry("R2", "inquiry_request"),
    ];
    const result = await runAuditReplay(audit, dummyAgreementList, HOME_ISS);
    expect(result.skipped_failed).toBe(0);
    expect(result.selected).toBe(2);
    expect(result.replayed).toBe(2);
  });

  it("respects the since filter alongside the failed-attempt skip", async () => {
    const audit: AuditEntry[] = [
      outgoingEntry("R1-old", "inquiry_request", { ts: 100 }), // before since
      outgoingEntry("R2-failed", "inquiry_request", { ts: 200, failed: true }),
      outgoingEntry("R3-new", "inquiry_request", { ts: 300 }),
    ];
    const result = await runAuditReplay(audit, dummyAgreementList, HOME_ISS, {
      since: 200,
    });
    expect(result.selected).toBe(1); // only R3
    expect(result.skipped_failed).toBe(1); // R2
    // R1-old is not counted in skipped_failed (it's before `since`)
  });
});

/**
 * Mock fetch globally so postJwsRaw returns a happy 200 for every call.
 * The behavior we're testing is the candidate filtering, not the HTTP path.
 */
function beforeEach_mockFetch() {
  // biome-ignore lint/suspicious/noExplicitAny: vitest type pollution
  const originalFetch = globalThis.fetch as any;
  // biome-ignore lint/suspicious/noExplicitAny: same
  (globalThis as any).fetch = vi.fn().mockResolvedValue({
    status: 200,
    text: async () => JSON.stringify({ ok: true }),
  });
  // restore on next test isolation; vitest auto-isolates `vi.fn()`.
  // (no afterEach needed — vi.fn cleans up)
  void originalFetch;
}
