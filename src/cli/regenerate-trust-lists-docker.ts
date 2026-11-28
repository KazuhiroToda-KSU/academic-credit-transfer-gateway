#!/usr/bin/env tsx
/**
 * Regenerate per-institution Docker trust lists from the locally generated
 * public JWKs in `keys/<slug>/public.jwk.json`.
 *
 * Each institution maintains its own trust list (paper §III-C: 各機関が独立
 * に協定機関リストを保持する). For the demo the contents are identical but
 * the files are separate so that each Gateway loads only the list it owns.
 *
 * Outputs:
 *   examples/trust-lists/univ-a.docker.json   (University A)
 *   examples/trust-lists/univ-b.docker.json   (University B)
 *
 * All files use docker-compose service hostnames in `gateway_url`
 * (`https://univ-a:8443`, `https://univ-b:8443`) so the containers can
 * resolve each other on the internal cxp network.
 *
 * Usage:
 *   pnpm regenerate-trust-lists-docker
 *
 * Re-run any time you regenerate keys for either institution.
 *
 * Institutions whose `keys/<slug>/public.jwk.json` does not exist are
 * skipped — the generated trust lists only include institutions whose
 * keys were found.
 */
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";

// Bundled demo institutions. Edit this list (or use the
// `pnpm trust-list add/remove` CLI on each institution's local trust list)
// when adapting the docker-compose stack to a real deployment.
//
// `gateway_url` points at the **mTLS `/messages` listener** inside the
// docker network. Each container exposes the mTLS listener on port 8443
// (same internal port across services — no clash inside the bridge net).
// The UI/dashboard runs on the legacy `port` (8080/8081/8082) and is
// reached from the host, not from peers.
const MEMBERS = [
  {
    iss: "https://univ-a.example",
    name: "University A",
    slug: "univ-a",
    gateway_url: "https://univ-a:8443",
  },
  {
    iss: "https://univ-b.example",
    name: "University B",
    slug: "univ-b",
    gateway_url: "https://univ-b:8443",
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
      _about: `${owner.name} (${owner.slug}) の Docker 用トラストリスト。\`pnpm regenerate-trust-lists-docker\` で keys/*/public.jwk.json から生成。gateway_url は docker-compose のサービス名を使い、内部 cxp ネットワーク経由で双方が到達できる。`,
      version: 1,
      members: memberObjects,
    };
    const path = `examples/trust-lists/${owner.slug}.docker.json`;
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
