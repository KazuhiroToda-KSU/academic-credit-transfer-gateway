#!/usr/bin/env tsx
/**
 * Disaster recovery: re-POST every outgoing audit entry to its recipient
 * Gateway. Use case: the peer Gateway lost its audit trail (disk failure,
 * accidental reset, etc.), and we need to rebuild its incoming side from
 * our own outgoing record.
 *
 * Idempotency:
 * - JWSes are immutable and signed; re-POSTing them is safe.
 * - The recipient's own duplicate detection (`isDuplicateMessage` →
 *   409) absorbs entries it already has.
 * - The recipient's `hasMatchingOutgoing` precondition is bypassed for
 *   inquiry_request / enrollment_confirmation (they may start a workflow),
 *   so replaying them works.
 *
 * For full bilateral recovery, run this on **both** Gateways pointing
 * at each other (each Gateway only knows its own outgoing).
 *
 * Usage:
 *   pnpm audit-replay <gateway-config.json> [--peer <iss>] [--since <epoch>]
 *
 * Flags:
 *   --peer <iss>   restrict to entries destined for this iss (otherwise
 *                  all peers in the agreement list are targeted)
 *   --since <epoch> only entries with audit `ts` ≥ this Unix epoch seconds
 *   --dry-run      list candidates but do not POST
 */
import { readFile } from "node:fs/promises";
import { JsonlAuditTrail } from "../audit/jsonl.js";
import { pickRecipient, runAuditReplay } from "../gateway/audit-replay-core.js";
import { loadAgreementList, loadGatewayConfig } from "../gateway/config.js";
import { setWireLogEnabled } from "../gateway/wire-log.js";
import { reportCliError } from "./cli-error.js";

interface ParsedArgs {
  configFile: string;
  peer?: string;
  since?: number;
  dryRun: boolean;
}

function parseArgs(argv: string[]): ParsedArgs {
  const positional: string[] = [];
  let peer: string | undefined;
  let since: number | undefined;
  let dryRun = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--peer") {
      peer = argv[++i];
    } else if (a === "--since") {
      since = Number(argv[++i]);
      if (!Number.isFinite(since)) {
        console.error("--since must be Unix epoch seconds");
        process.exit(1);
      }
    } else if (a === "--dry-run") {
      dryRun = true;
    } else if (a) {
      positional.push(a);
    }
  }
  const [configFile] = positional;
  if (!configFile) {
    console.error(
      "Usage:\n" +
        "  pnpm audit-replay <gateway-config.json> [--peer <iss>] [--since <epoch>] [--dry-run]\n" +
        "\n" +
        "Re-POSTs every outgoing audit entry to its recipient Gateway.\n" +
        "Idempotent: peers absorb already-known entries via 409.",
    );
    process.exit(1);
  }
  return { configFile, peer, since, dryRun };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const config = await loadGatewayConfig(args.configFile);
  setWireLogEnabled(config.wire_log_stdout);
  const agreementList = await loadAgreementList(config.agreement_list_path);
  const audit = new JsonlAuditTrail(config.audit_trail_path);
  const entries = await audit.readAll();
  const tls =
    config.tls_key_path && config.tls_cert_path
      ? {
          key: await readFile(config.tls_key_path),
          cert: await readFile(config.tls_cert_path),
        }
      : undefined;

  if (args.dryRun) {
    const candidates = entries.filter((e) => {
      if (e.direction !== "outgoing") return false;
      if (args.since !== undefined && e.ts < args.since) return false;
      const recipient = pickRecipient(e, agreementList, config.iss, args.peer);
      if (!recipient) return false;
      if (args.peer && recipient !== args.peer) return false;
      return true;
    });
    console.log(
      `Replay (dry-run): ${candidates.length} candidates ` +
        `(peer=${args.peer ?? "auto"}, since=${args.since ?? "—"})`,
    );
    for (const e of candidates) {
      const recipient = pickRecipient(e, agreementList, config.iss, args.peer);
      console.log(`  [dry-run] ${e.msg_type} request_id=${e.request_id} → ${recipient}`);
    }
    return;
  }

  const result = await runAuditReplay(entries, agreementList, config.iss, {
    peer: args.peer,
    since: args.since,
    tls,
  });
  console.log(
    `Replay: ${result.selected} outgoing audit entries selected (peer=${args.peer ?? "auto"}, since=${args.since ?? "—"})${
      result.skipped_failed > 0
        ? ` — skipped ${result.skipped_failed} failed-send entries (would risk phantom workflows on peer)`
        : ""
    }`,
  );
  for (const r of result.rows) {
    if (r.outcome === "ok") {
      console.log(
        `  ok        request_id=${r.request_id} msg_type=${r.msg_type} → ${r.recipient_iss}`,
      );
    } else if (r.outcome === "duplicate") {
      console.log(
        `  duplicate request_id=${r.request_id} msg_type=${r.msg_type} → ${r.recipient_iss} (already in peer's audit, no-op)`,
      );
    } else if (r.outcome === "fail") {
      console.error(
        `  fail      status=${r.status} request_id=${r.request_id} msg_type=${r.msg_type}: ${r.error}`,
      );
    } else {
      console.error(`  error     request_id=${r.request_id}: ${r.error}`);
    }
  }
  console.log(
    `Done. replayed=${result.replayed} duplicates=${result.duplicates} ` +
      `failed=${result.failed} skipped_failed=${result.skipped_failed} ` +
      `total=${result.selected}`,
  );
  process.exitCode = result.failed > 0 ? 2 : 0;
}

main().catch((e: unknown) => {
  reportCliError(e);
  process.exit(1);
});
