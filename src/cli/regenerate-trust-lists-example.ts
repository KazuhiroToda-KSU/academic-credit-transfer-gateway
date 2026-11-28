#!/usr/bin/env tsx
/**
 * Regenerate per-institution local-mode (non-Docker) trust lists from the
 * locally generated public JWKs in `keys/<slug>/public.jwk.json`.
 *
 * Mirror of `regenerate-trust-lists-docker.ts`, but writes the bundled
 * `*.example.json` files used by the README's "Run two (or three) Gateways
 * locally" quickstart. `gateway_url` is `http://localhost:808X` so multiple
 * Gateways can run on the same dev machine.
 *
 * Each institution maintains its own trust list (paper §III-C: 各機関が独立
 * に協定機関リストを保持する). For the demo the contents are identical but
 * the files are separate so that each Gateway loads only the list it owns.
 *
 * Outputs:
 *   examples/trust-lists/univ-a.example.json   (University A)
 *   examples/trust-lists/univ-b.example.json   (University B)
 *
 * Usage:
 *   pnpm regenerate-trust-lists-example
 *
 * Re-run any time you regenerate keys (`pnpm generate-keys <slug>`) for
 * either institution, otherwise signed messages will fail verification
 * with `unknown kid` / `signature verification failed` (the bundled trust
 * lists still embed the previous generation's public keys).
 *
 * Institutions whose `keys/<slug>/public.jwk.json` does not exist are
 * skipped — the generated trust lists only include the institutions
 * whose keys were found.
 */
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";

// Bundled demo institutions. Edit this list (or use the
// `pnpm trust-list add/remove` CLI on each institution's local trust list)
// when adapting the local quickstart to a real deployment.
//
// `gateway_url` points at the **mTLS `/messages` listener** (peers use this
// to POST signed messages). The UI/dashboard runs on a separate plain-TLS
// port (`port` in the gateway config), accessed only by the operator's
// browser. See `spec/architecture.md` for the layering.
const MEMBERS = [
  {
    iss: "https://univ-a.example",
    name: "University A",
    slug: "univ-a",
    gateway_url: "https://localhost:8443",
  },
  {
    iss: "https://univ-b.example",
    name: "University B",
    slug: "univ-b",
    gateway_url: "https://localhost:8444",
  },
] as const;

interface Jwk {
  [key: string]: unknown;
}

type Member = (typeof MEMBERS)[number];

async function main(): Promise<void> {
  const present: Member[] = [];
  const skipped: Member[] = [];
  for (const m of MEMBERS) {
    const path = `keys/${m.slug}/public.jwk.json`;
    if (existsSync(path)) {
      present.push(m);
    } else {
      skipped.push(m);
    }
  }

  for (const m of skipped) {
    console.warn(
      `Skipping ${m.slug}: keys/${m.slug}/public.jwk.json not found (run \`pnpm generate-keys ${m.slug}\` if you need it).`,
    );
  }

  if (present.length === 0) {
    throw new Error(
      "No institution keys found. Run `pnpm generate-keys <slug>` for at least one institution before regenerating trust lists.",
    );
  }

  const memberObjects = await Promise.all(
    present.map(async (m) => {
      const jwkPath = `keys/${m.slug}/public.jwk.json`;
      const certPath = `keys/${m.slug}/tls.crt`;
      const jwk = JSON.parse(await readFile(jwkPath, "utf8")) as Jwk;
      const tlsCertPem = existsSync(certPath) ? await readFile(certPath, "utf8") : undefined;
      return {
        iss: m.iss,
        name: m.name,
        gateway_url: m.gateway_url,
        jwks: { keys: [jwk] },
        ...(tlsCertPem ? { tls_cert_pem: tlsCertPem } : {}),
      };
    }),
  );

  for (const owner of present) {
    const built = {
      _about: `${owner.name} (${owner.slug}) のローカルモード用トラストリスト。\`pnpm regenerate-trust-lists-example\` で keys/*/public.jwk.json + keys/*/tls.crt から生成。gateway_url は localhost:844X (mTLS /messages port)、同じ開発マシン上で複数の Gateway を並走させるデモ／PoC リハーサル用。本番運用 (機関ごとに別サーバ) では \`pnpm setup-gateway\` + \`pnpm trust-list add\` を使う。`,
      version: 1,
      members: memberObjects,
    };
    const path = `examples/trust-lists/${owner.slug}.example.json`;
    await writeFile(path, `${JSON.stringify(built, null, 2)}\n`, "utf8");
    console.log(`Wrote ${path} with ${memberObjects.length} member(s).`);
  }

  console.log("\nResolved members:");
  for (const m of memberObjects) {
    console.log(`  - ${m.iss} → ${m.gateway_url}`);
  }
  if (skipped.length > 0) {
    console.log(
      `\nNote: ${skipped.length} institution(s) skipped (${skipped.map((m) => m.slug).join(", ")}). Generated trust lists only include the ${present.length} institution(s) whose keys were found.`,
    );
  }
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
