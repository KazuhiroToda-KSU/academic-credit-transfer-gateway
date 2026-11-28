import { type JWK, exportJWK, generateKeyPair } from "jose";

/** The single signature algorithm supported by the PoC. */
export const SUPPORTED_ALG = "ES256" as const;
export type SupportedAlg = typeof SUPPORTED_ALG;

export interface InstitutionKey {
  kid: string;
  alg: SupportedAlg;
  /** Private key in JWK form. NEVER commit or transmit this. */
  privateJwk: JWK;
  /** Public key in JWK form. Goes into the agreement list. */
  publicJwk: JWK;
}

/**
 * Generate a fresh ECDSA P-256 key pair for a Gateway.
 *
 * The returned JWKs are tagged with `kid`, `alg = "ES256"`, and `use = "sig"`.
 * The private JWK must be persisted on the institution's Gateway only; the
 * public JWK is published via the agreement list and (later) a public
 * `jwks.json` endpoint per the paper's "鍵エンドポイント" pattern (§III-C).
 */
export async function generateInstitutionKey(kid: string): Promise<InstitutionKey> {
  const { publicKey, privateKey } = await generateKeyPair(SUPPORTED_ALG, {
    extractable: true,
  });
  const privateJwk = await exportJWK(privateKey);
  const publicJwk = await exportJWK(publicKey);
  privateJwk.kid = kid;
  privateJwk.alg = SUPPORTED_ALG;
  publicJwk.kid = kid;
  publicJwk.alg = SUPPORTED_ALG;
  publicJwk.use = "sig";
  return { kid, alg: SUPPORTED_ALG, privateJwk, publicJwk };
}
