import { type JWK, calculateJwkThumbprint } from "jose";

export interface ThumbprintRow {
  /** Member `iss` when the input is a trust list. */
  iss?: string;
  /** `kid` from the JWK if present. */
  kid?: string;
  /** Base64url-encoded SHA-256 thumbprint per RFC 7638. */
  thumbprint: string;
}

/**
 * Walk an arbitrary JSON value (single JWK, JWKS, or trust list) and produce
 * one {@link ThumbprintRow} per JWK encountered. The thumbprint is the
 * base64url-encoded SHA-256 of the canonical JWK representation (RFC 7638),
 * which is what to read out over a side channel (phone, video call) when
 * confirming a public key with a partner institution.
 */
export async function computeThumbprints(data: unknown): Promise<ThumbprintRow[]> {
  if (isTrustListLike(data)) {
    const out: ThumbprintRow[] = [];
    for (const member of data.members) {
      for (const jwk of member.jwks?.keys ?? []) {
        const thumbprint = await calculateJwkThumbprint(jwk as JWK, "sha256");
        out.push({ iss: member.iss, kid: jwk.kid, thumbprint });
      }
    }
    return out;
  }
  if (isJwksLike(data)) {
    const out: ThumbprintRow[] = [];
    for (const jwk of data.keys) {
      const thumbprint = await calculateJwkThumbprint(jwk as JWK, "sha256");
      out.push({ kid: jwk.kid, thumbprint });
    }
    return out;
  }
  if (isJwkLike(data)) {
    const thumbprint = await calculateJwkThumbprint(data as JWK, "sha256");
    return [{ kid: data.kid, thumbprint }];
  }
  throw new Error(
    "Unrecognized JSON shape: expected single JWK (with kty), JWKS (with keys), or trust list (with members)",
  );
}

interface JwkLike {
  kty: string;
  kid?: string;
}
interface JwksLike {
  keys: { kid?: string }[];
}
interface TrustListLike {
  members: { iss: string; jwks?: { keys: { kid?: string }[] } }[];
}

function isJwkLike(d: unknown): d is JwkLike {
  return typeof d === "object" && d !== null && "kty" in d;
}
function isJwksLike(d: unknown): d is JwksLike {
  return (
    typeof d === "object" &&
    d !== null &&
    "keys" in d &&
    Array.isArray((d as { keys?: unknown }).keys)
  );
}
function isTrustListLike(d: unknown): d is TrustListLike {
  return (
    typeof d === "object" &&
    d !== null &&
    "members" in d &&
    Array.isArray((d as { members?: unknown }).members)
  );
}
