import type { AgreementList } from "../keys/agreement-list.js";

/**
 * Resolve the recipient `iss` for one CSV row, applying the same precedence
 * used everywhere in the codebase:
 *
 *   1. `override`             — CLI `--to <iss>` forces a single recipient.
 *   2. `rowRecipient`         — the row's `相手機関` column (multi-host routing).
 *   3. `fallback`             — single-peer default (agreement list with exactly
 *                               one other member).
 *
 * The function is **pure** (no I/O) and throws `RecipientResolutionError` on
 * any of three failure modes:
 *
 *   - No candidate could be derived from any source.
 *   - The candidate equals the caller's own `iss` (self-loop guard).
 *   - The candidate is not present in the agreement list (not a known peer).
 *
 * Exported separately from `csv-import.ts` so the auto-running CLI entry point
 * (`main().catch(...)`) does not get pulled into the test runtime.
 */

export interface RecipientResolverContext {
  /** The local Gateway's own `iss`. Used by the self-loop guard. */
  selfIss: string;
  /** Trust list used to validate that the resolved iss is a known peer. */
  agreementList: AgreementList;
  /** CLI `--to <iss>` override; wins over all other candidates when present. */
  toOverride?: string | undefined;
  /**
   * Fallback used when neither the override nor the row carry a recipient.
   * The CLI computes this as "the lone other member" when the trust list has
   * exactly one peer.
   */
  defaultRecipient?: string | undefined;
}

export class RecipientResolutionError extends Error {
  constructor(
    message: string,
    /** Useful for callers (CLI / UI) to log structured row-level errors. */
    readonly kind: "no-candidate" | "self-loop" | "unknown-peer",
  ) {
    super(message);
    this.name = "RecipientResolutionError";
  }
}

export function resolveRecipient(
  ctx: RecipientResolverContext,
  rowRecipient: string | undefined,
): string {
  // `||` (not `??`) so empty string is also treated as "missing". This
  // matters when a CSV cell exists but is empty — we want to fall through
  // to the next candidate rather than try (and fail) to resolve "".
  const candidate = ctx.toOverride || rowRecipient || ctx.defaultRecipient;
  if (!candidate) {
    throw new RecipientResolutionError(
      "宛先を解決できません。CSV の `相手機関` 列を埋めるか --to <iss> を指定してください。",
      "no-candidate",
    );
  }
  if (candidate === ctx.selfIss) {
    throw new RecipientResolutionError(
      `相手機関 '${candidate}' が自機関と同じです。送信できません。`,
      "self-loop",
    );
  }
  const member = ctx.agreementList.members.find((m) => m.iss === candidate);
  if (!member) {
    const known = ctx.agreementList.members
      .filter((m) => m.iss !== ctx.selfIss)
      .map((m) => m.iss)
      .join(", ");
    throw new RecipientResolutionError(
      `相手機関 '${candidate}' は agreement_list に存在しません。協定済みの iss: ${known}`,
      "unknown-peer",
    );
  }
  return candidate;
}
