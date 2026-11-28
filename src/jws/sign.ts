import { type JWK, SignJWT, importJWK } from "jose";
import type { Message } from "../messages/index.js";

export interface SignOptions {
  /**
   * Override the `alg` declared in the JWK. Normally unnecessary — the JWK's
   * `alg` field is authoritative.
   */
  alg?: string;
}

/**
 * Sign a Layer 2 {@link Message} with the institution's private JWK and
 * return the resulting JWS in compact serialization (RFC 7515 §3.1).
 *
 * The protected header carries `alg`, `kid`, and `typ = "JWT"`. The payload is
 * the message JSON as-is (it already includes the JWT-style claims `iss` and
 * `iat`). Under the paper's VC-aligned signature design, this signing path
 * shares its **trust anchor** (institutional key + per-institution trust
 * list + JWKS-based key distribution) with the same institution's future
 * Credit VC issuance; the JWS envelope is the implementation convenience
 * that follows from that shared anchor.
 */
export async function signMessage(
  message: Message,
  privateJwk: JWK,
  options: SignOptions = {},
): Promise<string> {
  const alg = options.alg ?? privateJwk.alg ?? "ES256";
  const kid = privateJwk.kid;
  if (!kid) {
    throw new Error("private JWK must declare a `kid`");
  }
  const key = await importJWK(privateJwk, alg);
  return await new SignJWT(message as unknown as Record<string, unknown>)
    .setProtectedHeader({ alg, kid, typ: "JWT" })
    .sign(key);
}
