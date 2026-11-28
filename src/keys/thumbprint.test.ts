import { describe, expect, it } from "vitest";
import { computeThumbprints } from "./thumbprint.js";

const SAMPLE_JWK = {
  kty: "EC",
  crv: "P-256",
  x: "vRXRHELMmYKauQL-aU001_kCbUd5qtd5GCPv25oIAqo",
  y: "zr9TCaKmCcv-XjOS1PdKb_X6qJFFfQQV1fg9AhFN7eE",
  kid: "gw-2026-01",
  alg: "ES256",
  use: "sig",
} as const;

describe("computeThumbprints", () => {
  it("emits one row for a single JWK", async () => {
    const rows = await computeThumbprints(SAMPLE_JWK);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.kid).toBe("gw-2026-01");
    // base64url SHA-256 → ~43 chars, no padding
    expect(rows[0]?.thumbprint).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(rows[0]?.thumbprint.length).toBeGreaterThan(40);
  });

  it("is deterministic — same JWK ⇒ same thumbprint", async () => {
    const a = await computeThumbprints(SAMPLE_JWK);
    const b = await computeThumbprints(SAMPLE_JWK);
    expect(a[0]?.thumbprint).toBe(b[0]?.thumbprint);
  });

  it("produces distinct thumbprints for distinct keys", async () => {
    const other = { ...SAMPLE_JWK, x: "Xd6tzIRflbS6PStmbjETawc2Lz0iWohsxV4Sn-EmGZw" };
    const [a] = await computeThumbprints(SAMPLE_JWK);
    const [b] = await computeThumbprints(other);
    expect(a?.thumbprint).not.toBe(b?.thumbprint);
  });

  it("walks a JWKS", async () => {
    const rows = await computeThumbprints({
      keys: [
        SAMPLE_JWK,
        { ...SAMPLE_JWK, kid: "gw-2026-02", x: "Xd6tzIRflbS6PStmbjETawc2Lz0iWohsxV4Sn-EmGZw" },
      ],
    });
    expect(rows).toHaveLength(2);
    expect(rows[0]?.kid).toBe("gw-2026-01");
    expect(rows[1]?.kid).toBe("gw-2026-02");
    expect(rows[0]?.thumbprint).not.toBe(rows[1]?.thumbprint);
  });

  it("walks a trust list and tags rows with iss", async () => {
    const rows = await computeThumbprints({
      version: 1,
      members: [
        {
          iss: "https://univ-a.example",
          name: "University A",
          gateway_url: "http://localhost:8080",
          jwks: { keys: [SAMPLE_JWK] },
        },
        {
          iss: "https://univ-b.example",
          name: "University B",
          gateway_url: "http://localhost:8081",
          jwks: {
            keys: [
              {
                ...SAMPLE_JWK,
                kid: "gw-2026-01",
                x: "Xd6tzIRflbS6PStmbjETawc2Lz0iWohsxV4Sn-EmGZw",
              },
            ],
          },
        },
      ],
    });
    expect(rows).toHaveLength(2);
    expect(rows[0]?.iss).toBe("https://univ-a.example");
    expect(rows[1]?.iss).toBe("https://univ-b.example");
  });

  it("rejects an unrecognized shape", async () => {
    await expect(computeThumbprints({ random: "garbage" })).rejects.toThrow();
  });
});
