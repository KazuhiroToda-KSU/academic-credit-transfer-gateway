import { describe, expect, it } from "vitest";
import type { AuditEntry } from "../audit/jsonl.js";
import type { Message } from "../messages/index.js";
import {
  displayIdForOutgoing,
  displayIdForWorkflow,
  institutionCode,
  resolveHomeHost,
  transactionDisplayId,
} from "./transaction-id.js";

const HOME_ISS = "https://univ-a.example";
const HOST_ISS = "https://univ-b.example";

function entry(args: {
  direction: "incoming" | "outgoing";
  msg_type: AuditEntry["msg_type"];
  iss: string;
  recipient_iss?: string;
  request_id?: string;
}): AuditEntry {
  const e: AuditEntry = {
    ts: 0,
    direction: args.direction,
    iss: args.iss,
    request_id: args.request_id ?? "00000000-0000-0000-0000-000000000000",
    msg_type: args.msg_type,
    message: {
      iss: args.iss,
      iat: 0,
      request_id: args.request_id ?? "00000000-0000-0000-0000-000000000000",
      msg_type: args.msg_type,
    } as Message,
    jws: "x",
  };
  if (args.recipient_iss) {
    (e as AuditEntry & { recipient_iss?: string }).recipient_iss = args.recipient_iss;
  }
  return e;
}

describe("institutionCode", () => {
  it("uses codeMap when provided (deployment-specific override)", () => {
    const map = { [HOME_ISS]: "ABC", [HOST_ISS]: "XYZ" };
    expect(institutionCode(HOME_ISS, map)).toBe("ABC");
    expect(institutionCode(HOST_ISS, map)).toBe("XYZ");
  });

  it("falls back to post-dash hostname segment when no map (distinct for bundled examples)", () => {
    expect(institutionCode(HOME_ISS)).toBe("A");
    expect(institutionCode(HOST_ISS)).toBe("B");
  });

  it("falls back to first 3 letters of hostname when no dash", () => {
    expect(institutionCode("https://kobe.example")).toBe("KOB");
    expect(institutionCode("https://x.example")).toBe("X");
  });

  it("handles multi-char post-dash labels (e.g. univ-abc → ABC)", () => {
    expect(institutionCode("https://univ-abc.example")).toBe("ABC");
  });

  it("returns UNK when iss is not a parseable URL", () => {
    expect(institutionCode("not-a-url")).toBe("UNK");
  });
});

describe("resolveHomeHost", () => {
  const reqId = "abc-123";
  const incomingFromHost = entry({
    direction: "incoming",
    msg_type: "grade_report",
    iss: HOST_ISS,
    request_id: reqId,
  });
  const incomingFromHome = entry({
    direction: "incoming",
    msg_type: "enrollment_confirmation",
    iss: HOME_ISS,
    request_id: reqId,
  });
  const outgoingEnroll = entry({
    direction: "outgoing",
    msg_type: "enrollment_confirmation",
    iss: HOME_ISS,
    recipient_iss: HOST_ISS,
    request_id: reqId,
  });

  it("uses selfRole=home shortcut: self is home, peer is host", () => {
    expect(resolveHomeHost(HOME_ISS, "home", [incomingFromHost])).toEqual({
      homeIss: HOME_ISS,
      hostIss: HOST_ISS,
    });
  });

  it("uses selfRole=host shortcut: self is host, peer is home", () => {
    expect(resolveHomeHost(HOST_ISS, "host", [incomingFromHome])).toEqual({
      homeIss: HOME_ISS,
      hostIss: HOST_ISS,
    });
  });

  it("derives from audit when no role: outgoing enrollment → self is home", () => {
    expect(resolveHomeHost(HOME_ISS, undefined, [outgoingEnroll])).toEqual({
      homeIss: HOME_ISS,
      hostIss: HOST_ISS,
    });
  });

  it("derives from audit when no role: incoming enrollment → self is host", () => {
    expect(resolveHomeHost(HOST_ISS, undefined, [incomingFromHome])).toEqual({
      homeIss: HOME_ISS,
      hostIss: HOST_ISS,
    });
  });

  it("returns null when no entries (cannot derive peer)", () => {
    expect(resolveHomeHost(HOME_ISS, undefined, [])).toBeNull();
  });

  it("derives from audit when no role: incoming grade_report alone → self is home", () => {
    expect(resolveHomeHost(HOME_ISS, undefined, [incomingFromHost])).toEqual({
      homeIss: HOME_ISS,
      hostIss: HOST_ISS,
    });
  });

  it("derives from audit when no role: outgoing grade_report alone → self is host", () => {
    const outgoingGrade = entry({
      direction: "outgoing",
      msg_type: "grade_report",
      iss: HOST_ISS,
      recipient_iss: HOME_ISS,
      request_id: reqId,
    });
    expect(resolveHomeHost(HOST_ISS, undefined, [outgoingGrade])).toEqual({
      homeIss: HOME_ISS,
      hostIss: HOST_ISS,
    });
  });

  it("ignores enrollment_cancellation (bidirectional, no role signal)", () => {
    const outgoingCancel = entry({
      direction: "outgoing",
      msg_type: "enrollment_cancellation",
      iss: HOME_ISS,
      recipient_iss: HOST_ISS,
      request_id: reqId,
    });
    expect(resolveHomeHost(HOME_ISS, undefined, [outgoingCancel])).toBeNull();
  });
});

describe("transactionDisplayId", () => {
  const reqId = "ee25e643-c6c0-42aa-80e1-489761ec8a4b";

  it("composes ABC-XYZ-xxxx when codeMap supplies institution codes", () => {
    const map = { [HOME_ISS]: "ABC", [HOST_ISS]: "XYZ" };
    expect(transactionDisplayId(reqId, { homeIss: HOME_ISS, hostIss: HOST_ISS }, map)).toBe(
      "ABC-XYZ-ee25e643",
    );
  });

  it("falls back to hostname-derived codes when no codeMap", () => {
    expect(transactionDisplayId(reqId, { homeIss: HOME_ISS, hostIss: HOST_ISS })).toBe(
      "A-B-ee25e643",
    );
  });

  it("composes reversed when direction is flipped", () => {
    expect(transactionDisplayId(reqId, { homeIss: HOST_ISS, hostIss: HOME_ISS })).toBe(
      "B-A-ee25e643",
    );
  });

  it("falls back to bare 8-char prefix when resolution is null", () => {
    expect(transactionDisplayId(reqId, null)).toBe("ee25e643");
  });

  it("uses hex-only prefix (UUID dashes stripped before slicing)", () => {
    expect(transactionDisplayId("abc-de-f0123456789", null)).toBe("abcdef01");
  });
});

describe("displayIdForOutgoing (immediately after send)", () => {
  const reqId = "ee25e643-c6c0-42aa-80e1-489761ec8a4b";

  it("home role + codeMap → ABC-XYZ-...", () => {
    const map = { [HOME_ISS]: "ABC", [HOST_ISS]: "XYZ" };
    expect(displayIdForOutgoing(reqId, HOME_ISS, HOST_ISS, "home", map)).toBe("ABC-XYZ-ee25e643");
  });

  it("host role + codeMap → ABC-XYZ-... (still home-to-host order)", () => {
    const map = { [HOME_ISS]: "ABC", [HOST_ISS]: "XYZ" };
    expect(displayIdForOutgoing(reqId, HOST_ISS, HOME_ISS, "host", map)).toBe("ABC-XYZ-ee25e643");
  });

  it("undefined role → bare 8-char prefix", () => {
    expect(displayIdForOutgoing(reqId, HOME_ISS, HOST_ISS, undefined)).toBe("ee25e643");
  });
});

describe("displayIdForWorkflow", () => {
  const reqId = "ee25e643-c6c0-42aa-80e1-489761ec8a4b";

  it("integrates resolveHomeHost + transactionDisplayId + codeMap", () => {
    const audit = [
      entry({
        direction: "outgoing",
        msg_type: "enrollment_confirmation",
        iss: HOME_ISS,
        recipient_iss: HOST_ISS,
        request_id: reqId,
      }),
    ];
    const map = { [HOME_ISS]: "ABC", [HOST_ISS]: "XYZ" };
    expect(displayIdForWorkflow(reqId, HOME_ISS, "home", audit, map)).toBe("ABC-XYZ-ee25e643");
  });

  it("fallback to bare prefix when audit is empty AND no role", () => {
    expect(displayIdForWorkflow(reqId, HOME_ISS, undefined, [])).toBe("ee25e643");
  });
});
