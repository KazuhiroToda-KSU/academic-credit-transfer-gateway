#!/usr/bin/env tsx
/**
 * Print SHA-256 JWK thumbprints (RFC 7638) for a JWK, JWKS, or trust list.
 *
 * Usage:
 *   pnpm jwk-thumbprint <path>
 *
 * Workflows
 *
 * 1. Confirming a public key received from a partner institution
 *    (the verification step in the per-institution trust-list flow):
 *
 *      [Univ A]  pnpm jwk-thumbprint keys/univ-a/public.jwk.json
 *              → reads out the thumbprint over the phone
 *
 *      [Univ B] pnpm jwk-thumbprint /tmp/univ-b-public-received.jwk.json
 *              → confirms the same string was received
 *
 * 2. Auditing the trust list itself before going live:
 *
 *      pnpm jwk-thumbprint examples/trust-lists/univ-a.example.json
 *      → prints one (iss, kid, thumbprint) row per registered key
 *
 * Output:
 *   - Single JWK   →  one line: just the thumbprint (script-friendly)
 *   - JWKS / list  →  TSV table; header on stderr
 */
import { readFile } from "node:fs/promises";
import { computeThumbprints } from "../keys/thumbprint.js";

async function main(): Promise<void> {
  const path = process.argv[2];
  if (!path) {
    console.error(
      "Usage: pnpm jwk-thumbprint <path>\n" +
        "  Path may be a JWK, a JWKS, or a trust list JSON file.",
    );
    process.exit(1);
  }
  const data = JSON.parse(await readFile(path, "utf8")) as unknown;
  const rows = await computeThumbprints(data);

  if (rows.length === 0) {
    return;
  }

  // Single-JWK output: just the thumbprint, one line, easy to pipe.
  if (rows.length === 1 && !rows[0]?.iss) {
    console.log(rows[0]?.thumbprint);
    return;
  }

  // Multi-row: TSV table; header to stderr so stdout stays parseable.
  console.error("iss\tkid\tthumbprint (SHA-256)");
  for (const r of rows) {
    console.log(`${r.iss ?? "-"}\t${r.kid ?? "(no kid)"}\t${r.thumbprint}`);
  }
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
