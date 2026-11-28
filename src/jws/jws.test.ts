import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgreementList } from "../keys/agreement-list.js";
import { generateInstitutionKey } from "../keys/keypair.js";
import type { EnrollmentConfirmation, GradeReport } from "../messages/index.js";
import { signMessage } from "./sign.js";
import { VerificationError, clearJwksCache, verifyMessage } from "./verify.js";

const HOME_ISS = "https://univ-a.example";
const HOST_ISS = "https://univ-b.example";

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

async function buildAgreementList(): Promise<{
  list: AgreementList;
  univAPrivate: Awaited<ReturnType<typeof generateInstitutionKey>>;
  univBPrivate: Awaited<ReturnType<typeof generateInstitutionKey>>;
}> {
  const univAPrivate = await generateInstitutionKey("gw-2026-01");
  const univBPrivate = await generateInstitutionKey("gw-2026-01");
  const list: AgreementList = {
    version: 1,
    members: [
      {
        iss: HOME_ISS,
        name: "University A",
        gateway_url: "http://localhost:8080",
        jwks: { keys: [univAPrivate.publicJwk] },
      },
      {
        iss: HOST_ISS,
        name: "University B",
        gateway_url: "http://localhost:8081",
        jwks: { keys: [univBPrivate.publicJwk] },
      },
    ],
  };
  return { list, univAPrivate, univBPrivate };
}

describe("JWS sign / verify round-trip", () => {
  it("signs and verifies an enrollment_confirmation (Univ A→Univ B)", async () => {
    const { list, univAPrivate } = await buildAgreementList();
    const jws = await signMessage(exampleEnrollment, univAPrivate.privateJwk);
    const { message, iss, kid } = await verifyMessage(jws, list);
    expect(iss).toBe(HOME_ISS);
    expect(kid).toBe("gw-2026-01");
    expect(message).toEqual(exampleEnrollment);
  });

  it("signs and verifies a grade_report (Univ B→Univ A)", async () => {
    const { list, univBPrivate } = await buildAgreementList();
    const jws = await signMessage(exampleGrade, univBPrivate.privateJwk);
    const { message } = await verifyMessage(jws, list);
    expect(message).toEqual(exampleGrade);
  });
});

describe("JWS verify failure modes", () => {
  it("rejects an unknown `iss`", async () => {
    const { univAPrivate } = await buildAgreementList();
    const emptyList: AgreementList = { version: 1, members: [] };
    const jws = await signMessage(exampleEnrollment, univAPrivate.privateJwk);
    await expect(verifyMessage(jws, emptyList)).rejects.toThrow(VerificationError);
  });

  it("rejects when the signing key is not in the agreement list", async () => {
    // Build a list whose Univ A entry advertises a *different* public key than
    // the one we sign with. (Same kid is allowed; trust comes from the list.)
    const univASigner = await generateInstitutionKey("gw-2026-01");
    const univAOther = await generateInstitutionKey("gw-2026-01");
    const list: AgreementList = {
      version: 1,
      members: [
        {
          iss: HOME_ISS,
          name: "University A",
          gateway_url: "http://localhost:8080",
          jwks: { keys: [univAOther.publicJwk] },
        },
      ],
    };
    const jws = await signMessage(exampleEnrollment, univASigner.privateJwk);
    await expect(verifyMessage(jws, list)).rejects.toThrow(VerificationError);
  });

  it("rejects a tampered JWS", async () => {
    const { list, univAPrivate } = await buildAgreementList();
    const jws = await signMessage(exampleEnrollment, univAPrivate.privateJwk);
    const [h, p, s] = jws.split(".");
    // Replace the first signature character. (We avoid the last character
    // because it carries padding bits in base64url and a flip there can
    // decode to the same byte sequence.)
    const first = s?.[0] ?? "A";
    const replacement = first === "A" ? "B" : "A";
    const tamperedSig = `${replacement}${s?.slice(1) ?? ""}`;
    const tampered = `${h}.${p}.${tamperedSig}`;
    await expect(verifyMessage(tampered, list)).rejects.toThrow(VerificationError);
  });

  it("rejects a malformed JWT", async () => {
    const { list } = await buildAgreementList();
    await expect(verifyMessage("not.a.jwt", list)).rejects.toThrow(VerificationError);
  });
});

describe("JWS verify with jwks_uri", () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    clearJwksCache();
  });

  afterEach(() => {
    fetchSpy?.mockRestore();
  });

  it("fetches JWKS from jwks_uri over HTTPS and verifies", async () => {
    const sapKey = await generateInstitutionKey("gw-2026-01");
    const list: AgreementList = {
      version: 1,
      members: [
        {
          iss: HOME_ISS,
          name: "University A",
          gateway_url: "http://localhost:8080",
          jwks_uri: "https://univ-a.example/.well-known/jwks.json",
        },
      ],
    };
    fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ keys: [sapKey.publicJwk] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    const jws = await signMessage(exampleEnrollment, sapKey.privateJwk);
    const { message } = await verifyMessage(jws, list);
    expect(message).toEqual(exampleEnrollment);
    expect(fetchSpy).toHaveBeenCalledWith(
      "https://univ-a.example/.well-known/jwks.json",
      expect.objectContaining({ redirect: "error" }),
    );
  });

  it("caches JWKS by URL — second verify within TTL does not refetch", async () => {
    const sapKey = await generateInstitutionKey("gw-2026-01");
    const list: AgreementList = {
      version: 1,
      members: [
        {
          iss: HOME_ISS,
          name: "University A",
          gateway_url: "http://localhost:8080",
          jwks_uri: "https://univ-a.example/.well-known/jwks.json",
        },
      ],
    };
    fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ keys: [sapKey.publicJwk] }), {
        status: 200,
      }),
    );

    const jws = await signMessage(exampleEnrollment, sapKey.privateJwk);
    await verifyMessage(jws, list);
    await verifyMessage(jws, list);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("refetches when the cache TTL is set to 0", async () => {
    const sapKey = await generateInstitutionKey("gw-2026-01");
    const list: AgreementList = {
      version: 1,
      members: [
        {
          iss: HOME_ISS,
          name: "University A",
          gateway_url: "http://localhost:8080",
          jwks_uri: "https://univ-a.example/.well-known/jwks.json",
        },
      ],
    };
    // mockImplementation so each call returns a fresh Response (the Response
    // body is one-shot — consuming it once invalidates it).
    fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
      async () =>
        new Response(JSON.stringify({ keys: [sapKey.publicJwk] }), {
          status: 200,
        }),
    );

    const jws = await signMessage(exampleEnrollment, sapKey.privateJwk);
    await verifyMessage(jws, list, { jwksTtlMs: 0 });
    await verifyMessage(jws, list, { jwksTtlMs: 0 });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("rejects when jwks_uri returns an HTTP error", async () => {
    const sapKey = await generateInstitutionKey("gw-2026-01");
    const list: AgreementList = {
      version: 1,
      members: [
        {
          iss: HOME_ISS,
          name: "University A",
          gateway_url: "http://localhost:8080",
          jwks_uri: "https://univ-a.example/.well-known/jwks.json",
        },
      ],
    };
    fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("Not Found", { status: 404 }));

    const jws = await signMessage(exampleEnrollment, sapKey.privateJwk);
    await expect(verifyMessage(jws, list)).rejects.toThrow(/HTTP 404/);
  });

  it("rejects when jwks_uri returns invalid JWKS JSON", async () => {
    const sapKey = await generateInstitutionKey("gw-2026-01");
    const list: AgreementList = {
      version: 1,
      members: [
        {
          iss: HOME_ISS,
          name: "University A",
          gateway_url: "http://localhost:8080",
          jwks_uri: "https://univ-a.example/.well-known/jwks.json",
        },
      ],
    };
    fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(JSON.stringify({ wrong_field: "shape" }), { status: 200 }));

    const jws = await signMessage(exampleEnrollment, sapKey.privateJwk);
    await expect(verifyMessage(jws, list)).rejects.toThrow(/invalid JWKS/);
  });
});
