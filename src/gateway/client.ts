import { Agent, fetch as undiciFetch } from "undici";
import { signMessage } from "../jws/sign.js";
import { type AgreementList, type Jwk, findMember } from "../keys/agreement-list.js";
import type { Message } from "../messages/index.js";
import { wireLog } from "./wire-log.js";

/**
 * Optional mTLS materials for outbound `/messages` requests.
 *
 * When set, the sender presents `cert` / `key` as its client certificate
 * during the TLS handshake to the peer Gateway. The peer's accepted CA
 * pool comes from the recipient member's `tls_cert_pem` in the agreement
 * list (looked up automatically inside this module).
 */
export interface ClientTls {
  /** PEM-encoded private key (own TLS identity). */
  key: Buffer;
  /** PEM-encoded X.509 cert (own TLS identity). */
  cert: Buffer;
}

export interface SendOptions {
  agreementList: AgreementList;
  privateJwk: Jwk;
  /**
   * Override the recipient's `gateway_url` (useful for tests where the
   * server listens on a random port and the agreement list cannot be
   * pre-populated with the URL).
   */
  gatewayUrlOverride?: string;
  /** Own client TLS materials. Required when peers run mTLS. */
  tls?: ClientTls;
}

export interface SendResult {
  /** The JWS-compact form that was actually transmitted. */
  jws: string;
  /** HTTP status code returned by the recipient Gateway. */
  status: number;
  /** Parsed response body (JSON if possible, otherwise the raw string). */
  body: unknown;
}

interface PostOptions {
  agreementList: AgreementList;
  gatewayUrlOverride?: string;
  tls?: ClientTls;
}

/**
 * Sign a Layer 2 message and POST it to the recipient Gateway.
 *
 * The recipient is identified by `recipientIss`; its URL is read from the
 * agreement list (or {@link SendOptions.gatewayUrlOverride}). The body
 * carries the JWS compact form with content-type `application/jose`.
 *
 * When `options.tls` is set and the recipient member exposes a
 * `tls_cert_pem`, the request is sent over mTLS: own cert/key are
 * presented, recipient's cert is the only accepted CA. When `options.tls`
 * is unset the request uses the global fetch (plain HTTP/HTTPS, no mTLS).
 */
export async function sendMessage(
  message: Message,
  recipientIss: string,
  options: SendOptions,
): Promise<SendResult> {
  const recipient = findMember(options.agreementList, recipientIss);
  if (!recipient) {
    throw new Error(`unknown recipient: ${recipientIss}`);
  }
  const baseUrl = options.gatewayUrlOverride ?? recipient.gateway_url;
  const url = new URL("/messages", baseUrl).toString();

  const jws = await signMessage(message, options.privateJwk);
  wireLog(
    `SEND → ${recipientIss} POST ${url} msg_type=${message.msg_type} request_id=${message.request_id}`,
    `  payload=${JSON.stringify(message)}`,
  );
  const { status, body } = await postJws(url, jws, options.tls, recipient.tls_cert_pem);
  wireLog(
    `SEND ← ${recipientIss} status=${status} request_id=${message.request_id} body=${JSON.stringify(body)}`,
  );
  return { jws, status, body };
}

/**
 * Re-POST a previously-signed JWS to a recipient Gateway. Used for
 * disaster recovery (audit replay) when the peer has lost its audit
 * trail. Idempotent on the receiver side: existing entries return
 * 409 duplicate_message (harmless), missing entries are inserted.
 */
export async function postJwsRaw(
  jws: string,
  recipientIss: string,
  options: PostOptions,
): Promise<{ status: number; body: unknown }> {
  const recipient = findMember(options.agreementList, recipientIss);
  if (!recipient) {
    throw new Error(`unknown recipient: ${recipientIss}`);
  }
  const baseUrl = options.gatewayUrlOverride ?? recipient.gateway_url;
  const url = new URL("/messages", baseUrl).toString();
  wireLog(`REPLAY → ${recipientIss} POST ${url} jws=${jws.slice(0, 40)}…`);
  const result = await postJws(url, jws, options.tls, recipient.tls_cert_pem);
  wireLog(`REPLAY ← ${recipientIss} status=${result.status} body=${JSON.stringify(result.body)}`);
  return result;
}

async function postJws(
  url: string,
  jws: string,
  tls: ClientTls | undefined,
  peerCertPem: string | undefined,
): Promise<{ status: number; body: unknown }> {
  if (tls && peerCertPem) {
    const dispatcher = new Agent({
      connect: {
        key: tls.key,
        cert: tls.cert,
        ca: peerCertPem,
        // Always verify the partner's server certificate, regardless of
        // NODE_TLS_REJECT_UNAUTHORIZED in the environment.
        rejectUnauthorized: true,
      },
    });
    try {
      const res = await undiciFetch(url, {
        method: "POST",
        headers: { "content-type": "application/jose" },
        body: jws,
        dispatcher,
      });
      const text = await res.text();
      return { status: res.status, body: parseJsonOrText(text) };
    } finally {
      await dispatcher.close();
    }
  }
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/jose" },
    body: jws,
  });
  const text = await res.text();
  return { status: res.status, body: parseJsonOrText(text) };
}

function parseJsonOrText(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
