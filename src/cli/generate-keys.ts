#!/usr/bin/env tsx
/**
 * Generate an ECDSA P-256 (ES256) key pair for an institution Gateway.
 *
 * Usage:
 *   pnpm generate-keys <institution-slug> [kid]
 *
 * Example:
 *   pnpm generate-keys univ-a gw-2026-01
 *
 * Writes:
 *   keys/<institution-slug>/private.jwk.json   (gitignored — Gateway secret)
 *   keys/<institution-slug>/public.jwk.json    (publishable; copy into agreement-list.json)
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { generateInstitutionKey } from "../keys/keypair.js";

async function main(): Promise<void> {
  const [inst, kidArg] = process.argv.slice(2);
  if (!inst) {
    console.error(
      "Usage: pnpm generate-keys <institution-slug> [kid]\n" +
        "  e.g.  pnpm generate-keys univ-a gw-2026-01",
    );
    process.exit(1);
  }
  const year = new Date().getFullYear();
  const kid = kidArg ?? `gw-${year}-01`;

  const dir = join("keys", inst);
  await mkdir(dir, { recursive: true });

  const key = await generateInstitutionKey(kid);
  const pretty = (v: unknown): string => `${JSON.stringify(v, null, 2)}\n`;
  await writeFile(join(dir, "private.jwk.json"), pretty(key.privateJwk), { mode: 0o600 });
  await writeFile(join(dir, "public.jwk.json"), pretty(key.publicJwk));

  console.log(`Generated ES256 key pair in keys/${inst}/`);
  console.log(`  kid: ${kid}`);
  console.log(`  private: keys/${inst}/private.jwk.json   (KEEP SECRET)`);
  console.log(`  public:  keys/${inst}/public.jwk.json   (publish)`);
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
