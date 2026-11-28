/**
 * Core logic for audit-replay: take a Gateway's outgoing audit entries
 * and re-POST their JWSes to the recipient peer Gateways. Used by both
 * the CLI (`pnpm audit-replay`) and the dashboard "災害復旧" button.
 *
 * Idempotent: peers absorb already-known entries via 409. JWSes are
 * immutable so signature verification still succeeds after any time gap.
 */
import type { AuditEntry } from "../audit/jsonl.js";
import type { AgreementList } from "../keys/agreement-list.js";
import { isFailedAttempt } from "../workflow/category.js";
import { type ClientTls, postJwsRaw } from "./client.js";

export interface AuditReplayOptions {
  /** Restrict to entries destined for this peer iss. */
  peer?: string;
  /** Only entries with audit `ts` >= this Unix epoch seconds. */
  since?: number;
  /** Own TLS materials for mTLS — passed through to the underlying POST. */
  tls?: ClientTls;
}

export interface AuditReplayResultRow {
  request_id: string;
  msg_type: string;
  recipient_iss: string;
  status: number;
  outcome: "ok" | "duplicate" | "fail" | "error";
  error?: string;
}

export interface AuditReplayResult {
  /** Number of outgoing entries actually attempted (post-filter). */
  selected: number;
  replayed: number;
  duplicates: number;
  failed: number;
  /**
   * Number of entries skipped because they were failed-send forensics
   * records (`_failed` / `_exception` flagged). Replaying these would
   * risk creating phantom workflows on the peer (e.g., an
   * `inquiry_request` whose original send failed and was retried with
   * a new request_id — replaying both would land two distinct workflows
   * on the peer).
   */
  skipped_failed: number;
  rows: AuditReplayResultRow[];
}

/**
 * Pick the recipient `iss` for an outgoing audit entry. Order of preference:
 *   1. The entry's own `recipient_iss` (source of truth, set at send time)
 *   2. With N=2 (single peer), infer "the other member" — legacy fallback
 *   3. Otherwise return null and let the caller surface --peer requirement
 */
export function pickRecipient(
  entry: AuditEntry,
  agreementList: AgreementList,
  ourIss: string,
  peerHint?: string,
): string | null {
  if (entry.recipient_iss) return entry.recipient_iss;
  const peers = agreementList.members.filter((m) => m.iss !== ourIss);
  if (peers.length === 1) return peers[0]?.iss ?? null;
  return peerHint ?? null;
}

export async function runAuditReplay(
  entries: readonly AuditEntry[],
  agreementList: AgreementList,
  ourIss: string,
  options: AuditReplayOptions = {},
): Promise<AuditReplayResult> {
  // First pass: count failed attempts that would otherwise be replay
  // candidates, so the report can show "X skipped".
  let skipped_failed = 0;
  const candidates = entries.filter((e) => {
    if (e.direction !== "outgoing") return false;
    if (options.since !== undefined && e.ts < options.since) return false;
    const recipient = pickRecipient(e, agreementList, ourIss, options.peer);
    if (!recipient) return false;
    if (options.peer && recipient !== options.peer) return false;
    if (isFailedAttempt(e)) {
      skipped_failed++;
      return false;
    }
    return true;
  });

  const result: AuditReplayResult = {
    selected: candidates.length,
    replayed: 0,
    duplicates: 0,
    failed: 0,
    skipped_failed,
    rows: [],
  };

  for (const e of candidates) {
    const recipient = pickRecipient(e, agreementList, ourIss, options.peer);
    if (!recipient) continue;
    try {
      const r = await postJwsRaw(e.jws, recipient, {
        agreementList,
        tls: options.tls,
      });
      let outcome: AuditReplayResultRow["outcome"];
      if (r.status >= 200 && r.status < 300) {
        result.replayed++;
        outcome = "ok";
      } else if (r.status === 409) {
        result.duplicates++;
        outcome = "duplicate";
      } else {
        result.failed++;
        outcome = "fail";
      }
      result.rows.push({
        request_id: e.request_id,
        msg_type: e.msg_type,
        recipient_iss: recipient,
        status: r.status,
        outcome,
        ...(outcome === "fail"
          ? {
              error: typeof r.body === "string" ? r.body : JSON.stringify(r.body),
            }
          : {}),
      });
    } catch (err) {
      result.failed++;
      result.rows.push({
        request_id: e.request_id,
        msg_type: e.msg_type,
        recipient_iss: recipient,
        status: 0,
        outcome: "error",
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return result;
}
