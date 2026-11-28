import { z } from "zod";

/**
 * Minimal JWK schema. Concrete shape depends on `kty`; the protocol uses
 * EC/P-256 (alg "ES256") for the PoC, but the schema accepts arbitrary JWK
 * fields via passthrough so `jose.importJWK` can consume the value directly.
 */
export const Jwk = z
  .object({
    kty: z.string(),
    kid: z.string().optional(),
    alg: z.string().optional(),
    use: z.string().optional(),
    crv: z.string().optional(),
    x: z.string().optional(),
    y: z.string().optional(),
    n: z.string().optional(),
    e: z.string().optional(),
  })
  .passthrough();
export type Jwk = z.infer<typeof Jwk>;

export const Jwks = z.object({
  keys: z.array(Jwk),
});
export type Jwks = z.infer<typeof Jwks>;

export const AgreementMember = z
  .object({
    /** Sender institution identifier; matches the `iss` claim of received messages. */
    iss: z.string().min(1),
    /** Human-readable institution name (for logs / UI). */
    name: z.string(),
    /** Where this member's Gateway is reachable. */
    gateway_url: z.string().url(),
    /**
     * Inline public keys. Convenient for the PoC and small deployments where
     * the trust list is committed alongside the configs.
     */
    jwks: Jwks.optional(),
    /**
     * URL serving a JWKS document, typically `.well-known/jwks.json` on the
     * member institution's own domain (paper §III-C "鍵エンドポイント"). The
     * receiving Gateway fetches this URL over HTTPS at verification time and
     * relies on TLS for transport authenticity, eliminating the need for an
     * out-of-band thumbprint phone confirmation. Cached for a short TTL so
     * rotations propagate automatically.
     *
     * If both `jwks` and `jwks_uri` are present, `jwks_uri` is preferred and
     * `jwks` is ignored.
     */
    jwks_uri: z.string().url().optional(),
    /**
     * PEM-encoded X.509 certificate for this member's Gateway TLS layer.
     * Used as a directly-trusted CA entry when this Gateway establishes
     * mTLS to the member (outbound) and when verifying the member's client
     * cert on inbound `/messages`. Optional — a deployment that runs the
     * Gateway over plain HTTP (e.g. behind an existing reverse-proxy that
     * terminates TLS) can omit it and rely on JWS message-level auth alone.
     *
     * The cert is a separate identity from `jwks` (which signs message
     * payloads). Paired distribution: the same out-of-band exchange that
     * delivers `jwks` should deliver `tls_cert_pem`.
     */
    tls_cert_pem: z.string().optional(),
  })
  .refine((m) => m.jwks !== undefined || m.jwks_uri !== undefined, {
    message: "member must declare either `jwks` (inline) or `jwks_uri` (URL)",
  });
export type AgreementMember = z.infer<typeof AgreementMember>;

/**
 * The "agreement list" is the PoC stand-in for a federated trust infrastructure
 * (paper §III-C). Each Gateway loads the same JSON file at startup; verifying
 * an incoming message means resolving its `iss` against `members[].iss` and
 * trying the keys listed in that member's JWKS.
 */
export const AgreementList = z.object({
  version: z.literal(1),
  members: z.array(AgreementMember),
});
export type AgreementList = z.infer<typeof AgreementList>;

export function findMember(list: AgreementList, iss: string): AgreementMember | undefined {
  return list.members.find((m) => m.iss === iss);
}
