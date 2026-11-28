import { decodeJwt, decodeProtectedHeader, importJWK, jwtVerify } from "jose";
import {
  type AgreementList,
  type AgreementMember,
  type Jwk,
  Jwks,
  findMember,
} from "../keys/agreement-list.js";
import { type Message, Message as MessageSchema } from "../messages/index.js";

export interface VerifyResult {
  message: Message;
  /** The `iss` claim that was used for key lookup (already trust-resolved). */
  iss: string;
  /** The `kid` from the protected header, if any. */
  kid: string | undefined;
}

export class VerificationError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "VerificationError";
  }
}

/**
 * In-memory JWKS cache, keyed by URL. Refreshed on TTL expiry. Suitable for
 * single-process Gateways at PoC scale; production deployments may want a
 * shared cache with explicit invalidation hooks for emergency rotation.
 */
interface JwksCacheEntry {
  keys: Jwk[];
  expiresAt: number;
}
const jwksCache = new Map<string, JwksCacheEntry>();
const DEFAULT_JWKS_TTL_MS = 5 * 60 * 1000; // 5 minutes

/** Clear the JWKS cache. Useful for tests and for emergency revocation flows. */
export function clearJwksCache(): void {
  jwksCache.clear();
}

const JWKS_FETCH_TIMEOUT_MS = 5000;

async function fetchJwks(url: string, ttlMs: number): Promise<Jwk[]> {
  const cached = jwksCache.get(url);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.keys;
  }
  let res: Response;
  try {
    // Do not follow redirects and do not wait indefinitely: the URL comes
    // from the trust list, but the host behind it is the partner's.
    res = await fetch(url, {
      redirect: "error",
      signal: AbortSignal.timeout(JWKS_FETCH_TIMEOUT_MS),
    });
  } catch (e) {
    throw new VerificationError(
      `failed to fetch jwks_uri ${url}: ${e instanceof Error ? e.message : String(e)}`,
      { cause: e },
    );
  }
  if (!res.ok) {
    throw new VerificationError(`jwks_uri ${url} returned HTTP ${res.status}`);
  }
  let body: unknown;
  try {
    body = await res.json();
  } catch (e) {
    throw new VerificationError(`jwks_uri ${url} returned non-JSON body`, { cause: e });
  }
  const parsed = Jwks.safeParse(body);
  if (!parsed.success) {
    throw new VerificationError(`jwks_uri ${url} returned invalid JWKS: ${parsed.error.message}`);
  }
  jwksCache.set(url, {
    keys: parsed.data.keys,
    expiresAt: Date.now() + ttlMs,
  });
  return parsed.data.keys;
}

/**
 * Resolve a member's signing keys, preferring `jwks_uri` (HTTPS-fetched, with
 * TLS providing transport authenticity) and falling back to inline `jwks`.
 */
async function resolveMemberKeys(member: AgreementMember, ttlMs: number): Promise<Jwk[]> {
  if (member.jwks_uri) {
    return fetchJwks(member.jwks_uri, ttlMs);
  }
  if (member.jwks) {
    return member.jwks.keys;
  }
  // Schema refinement should already have caught this; defense in depth.
  throw new VerificationError(`member ${member.iss} has neither jwks nor jwks_uri`);
}

export interface VerifyOptions {
  /** Override the JWKS cache TTL in milliseconds. Defaults to 5 minutes. */
  jwksTtlMs?: number;
}

/**
 * Verify a JWS-compact message against the agreement list.
 *
 * Steps:
 *  1. Decode the (still-untrusted) payload to read `iss`.
 *  2. Look up `iss` in the agreement list.
 *  3. Resolve the member's JWKS (`jwks_uri` over HTTPS if set, else inline
 *     `jwks`); cache by URL.
 *  4. Read the protected header for `kid`; pick matching keys from the JWKS
 *     (or all of them if `kid` is absent).
 *  5. Try each candidate key with {@link jwtVerify}; the first success wins.
 *  6. Re-validate the verified payload with our zod schema, narrowing it to
 *     a fully-typed {@link Message}.
 *
 * Per the paper, the trust anchor is the agreement list; the embedded `kid`
 * is treated as a hint only. When `jwks_uri` is in use, transport
 * authenticity for the JWKS itself is provided by TLS (replacing out-of-band
 * thumbprint confirmation).
 */
export async function verifyMessage(
  compactJws: string,
  agreementList: AgreementList,
  options: VerifyOptions = {},
): Promise<VerifyResult> {
  const ttlMs = options.jwksTtlMs ?? DEFAULT_JWKS_TTL_MS;

  let claims: ReturnType<typeof decodeJwt>;
  try {
    claims = decodeJwt(compactJws);
  } catch (e) {
    throw new VerificationError("malformed JWT", { cause: e });
  }
  const iss = typeof claims.iss === "string" ? claims.iss : undefined;
  if (!iss) {
    throw new VerificationError("missing `iss` claim");
  }

  const member = findMember(agreementList, iss);
  if (!member) {
    throw new VerificationError(`unknown iss: ${iss}`);
  }

  let header: ReturnType<typeof decodeProtectedHeader>;
  try {
    header = decodeProtectedHeader(compactJws);
  } catch (e) {
    throw new VerificationError("malformed JWS header", { cause: e });
  }
  const kid = typeof header.kid === "string" ? header.kid : undefined;

  const allKeys = await resolveMemberKeys(member, ttlMs);
  const candidates = kid ? allKeys.filter((k) => k.kid === kid) : allKeys;
  if (candidates.length === 0) {
    throw new VerificationError(`no key for iss=${iss}, kid=${kid ?? "(none)"}`);
  }

  let lastError: unknown;
  for (const jwk of candidates) {
    try {
      const alg = jwk.alg ?? "ES256";
      const publicKey = await importJWK(jwk, alg);
      const { payload } = await jwtVerify(compactJws, publicKey, {
        algorithms: [alg],
      });
      const parsed = MessageSchema.safeParse(payload);
      if (!parsed.success) {
        throw new VerificationError(
          `verified signature but payload failed schema validation: ${parsed.error.message}`,
        );
      }
      return { message: parsed.data, iss, kid };
    } catch (e) {
      lastError = e;
    }
  }

  throw new VerificationError(
    `signature verification failed against all ${candidates.length} candidate key(s)`,
    { cause: lastError },
  );
}
