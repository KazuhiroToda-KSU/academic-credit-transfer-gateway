import type { AuditEntry } from "../audit/jsonl.js";

/**
 * Pure view-layer helpers that turn a wire-format `request_id` (UUID v4,
 * 36 chars) into an operator-friendly "transaction number" of the form
 * `<HOMECODE>-<HOSTCODE>-12345678`. The underlying `request_id` is NOT
 * mutated — audit log, JWS payload, CSV exports, and
 * `spec/messages.md` continue to carry the full UUID. This is exclusively
 * how the dashboard chooses to display it so registrars can compare
 * transactions over the phone without rattling off 36 hex characters.
 *
 * Design choice (vs embedding the prefix into `request_id` itself): the
 * protocol defines `request_id` as a UUID, and mutating it would make the
 * implementation diverge from the protocol. The display layer captures the
 * operator UX benefit with zero protocol impact.
 *
 * Institution codes (e.g. "ABC" for `https://abc-univ.example`) are
 * configuration data, NOT source: each deployment supplies its own map
 * via `GatewayConfig.institution_codes`. The source ships with an empty
 * map plus a hostname-derived fallback, so OSS clones display sensibly
 * even before any deployment-specific configuration is added.
 */

/**
 * Map an institution `iss` URL to a short, all-caps code used in the
 * transaction display ID prefix. Resolution order:
 *  1. `codeMap[iss]` — deployment-supplied override (set in
 *     `GatewayConfig.institution_codes`).
 *  2. The first hostname label after the first `-`, uppercased.
 *     E.g. `https://univ-a.example` → `A`, `https://univ-abc.example`
 *     → `ABC`. Designed so the bundled `univ-a` / `univ-b` examples
 *     produce distinct codes even without configuration.
 *  3. The first 3 letters of the leftmost hostname label, uppercased.
 *     E.g. `https://kobe.example` → `KOB`.
 *  4. `UNK` when the iss is not a parseable URL.
 *
 * The fallback is intentionally simple — production deployments are
 * expected to supply institution_codes for human-friendly 3-letter
 * codes (e.g. `ABC`, `XYZ`).
 */
export function institutionCode(
  iss: string,
  codeMap: Readonly<Record<string, string>> = {},
): string {
  const known = codeMap[iss];
  if (known) return known;
  try {
    const host = new URL(iss).hostname;
    const first = host.split(".")[0] ?? "";
    const dashIdx = first.indexOf("-");
    if (dashIdx > 0 && dashIdx < first.length - 1) {
      return first
        .slice(dashIdx + 1)
        .slice(0, 3)
        .toUpperCase();
    }
    return first.slice(0, 3).toUpperCase() || "UNK";
  } catch {
    return "UNK";
  }
}

export interface HomeHostResolution {
  homeIss: string;
  hostIss: string;
}

/**
 * Resolve (home, host) for a workflow from this Gateway's vantage.
 *
 * Resolution order:
 * 1. `selfRole` — if config says self is home/host, the peer takes the
 *    other side. Fastest path; covers deployments where roles are
 *    fixed per Gateway.
 * 2. Inspect audit entries for the workflow using the direction-fixed
 *    message types: the sender of `enrollment_confirmation` /
 *    `inquiry_request` is home; the sender of `grade_report` /
 *    `inquiry_response` is host. `enrollment_cancellation` is
 *    ignored — either side may send it. Useful when role is not
 *    configured.
 *
 * Returns null when neither path yields a peer (e.g. an empty audit
 * with no role hint — caller falls back to showing the UUID prefix
 * alone).
 *
 * The peer `iss` itself is read from any audit entry: incoming entries
 * carry the sender's `iss`; outgoing entries carry `recipient_iss`.
 */
export function resolveHomeHost(
  selfIss: string,
  selfRole: "home" | "host" | undefined,
  workflowEntries: readonly AuditEntry[],
): HomeHostResolution | null {
  const peerIss = peerIssFromEntries(workflowEntries, selfIss);
  if (!peerIss) return null;

  if (selfRole === "home") return { homeIss: selfIss, hostIss: peerIss };
  if (selfRole === "host") return { homeIss: peerIss, hostIss: selfIss };

  for (const e of workflowEntries) {
    if (e.msg_type === "enrollment_confirmation" || e.msg_type === "inquiry_request") {
      if (e.direction === "outgoing") return { homeIss: selfIss, hostIss: peerIss };
      if (e.direction === "incoming") return { homeIss: peerIss, hostIss: selfIss };
    }
    if (e.msg_type === "grade_report" || e.msg_type === "inquiry_response") {
      if (e.direction === "outgoing") return { homeIss: peerIss, hostIss: selfIss };
      if (e.direction === "incoming") return { homeIss: selfIss, hostIss: peerIss };
    }
  }
  return null;
}

function peerIssFromEntries(entries: readonly AuditEntry[], selfIss: string): string | undefined {
  for (const e of entries) {
    if (e.direction === "incoming" && e.iss !== selfIss) return e.iss;
    if (e.direction === "outgoing" && e.recipient_iss && e.recipient_iss !== selfIss) {
      return e.recipient_iss;
    }
  }
  return undefined;
}

/**
 * Compose the display ID. Returns `HOME-HOST-12345678` when (home, host)
 * is known, or just `12345678` (8-char UUID prefix) when not.
 *
 * The 8-char prefix is hex from the UUID's first segment, giving
 * 16^8 ≈ 4.3 billion combinations — collision-safe at deployment
 * scale (low thousands of workflows per term).
 */
export function transactionDisplayId(
  requestId: string,
  resolution: HomeHostResolution | null,
  codeMap: Readonly<Record<string, string>> = {},
): string {
  const shortId = requestId.replace(/-/g, "").slice(0, 8);
  if (!resolution) return shortId;
  return `${institutionCode(resolution.homeIss, codeMap)}-${institutionCode(resolution.hostIss, codeMap)}-${shortId}`;
}

/**
 * Convenience wrapper: given enough context to resolve (home, host),
 * produce the display ID in one call. Use when you already have the
 * workflow's audit entries on hand (workflow list / detail pages).
 */
export function displayIdForWorkflow(
  requestId: string,
  selfIss: string,
  selfRole: "home" | "host" | undefined,
  workflowEntries: readonly AuditEntry[],
  codeMap: Readonly<Record<string, string>> = {},
): string {
  return transactionDisplayId(
    requestId,
    resolveHomeHost(selfIss, selfRole, workflowEntries),
    codeMap,
  );
}

/**
 * Display-ID variant for a single one-off outgoing send where we know
 * the recipient explicitly (e.g. immediately after `sendMessage()`
 * returns and we want to show the result in the CSV import page).
 *
 * Avoids re-reading audit because the workflow may have only this
 * one message so far.
 */
export function displayIdForOutgoing(
  requestId: string,
  selfIss: string,
  recipientIss: string,
  selfRole: "home" | "host" | undefined,
  codeMap: Readonly<Record<string, string>> = {},
): string {
  let resolution: HomeHostResolution | null;
  if (selfRole === "home") {
    resolution = { homeIss: selfIss, hostIss: recipientIss };
  } else if (selfRole === "host") {
    resolution = { homeIss: recipientIss, hostIss: selfIss };
  } else {
    resolution = null;
  }
  return transactionDisplayId(requestId, resolution, codeMap);
}
