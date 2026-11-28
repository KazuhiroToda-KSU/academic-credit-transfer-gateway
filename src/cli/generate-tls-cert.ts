#!/usr/bin/env tsx
/**
 * Generate a self-signed X.509 certificate for an institution Gateway's
 * **TLS layer identity** (mTLS / server cert, used alongside the JWS signing
 * key for message-level auth).
 *
 * Usage:
 *   pnpm generate-tls-cert <institution-slug> --iss <iss> [--hostname <h>]...
 *
 * Example (single hostname):
 *   pnpm generate-tls-cert univ-a --iss https://univ-a.example
 *
 * Example (multi hostname for both LAN dev and docker-compose service name):
 *   pnpm generate-tls-cert univ-a \
 *     --iss https://univ-a.example \
 *     --hostname univ-a --hostname gateway.univ-a.example
 *
 * Writes:
 *   keys/<institution-slug>/tls.key   (gitignored — Gateway secret)
 *   keys/<institution-slug>/tls.crt   (publishable; copy into agreement-list)
 *
 * `localhost` and `127.0.0.1` are always included in SAN for dev convenience.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { generateInstitutionCertificate } from "../keys/certificate.js";

interface ParsedArgs {
  slug: string;
  iss: string;
  hostnames: string[];
  validYears: number;
}

function usage(): never {
  console.error(
    "Usage: pnpm generate-tls-cert <institution-slug> --iss <iss> [--hostname <h>]... [--valid-years <n>]\n" +
      "  e.g.  pnpm generate-tls-cert univ-a --iss https://univ-a.example\n",
  );
  process.exit(1);
}

function parseArgs(argv: string[]): ParsedArgs {
  const positional = argv.filter((a) => !a.startsWith("--"));
  const slug = positional[0];
  if (!slug) usage();
  const flags = new Map<string, string[]>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a?.startsWith("--")) continue;
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) {
      console.error(`Missing value for ${a}`);
      usage();
    }
    const arr = flags.get(a) ?? [];
    arr.push(value);
    flags.set(a, arr);
    i++;
  }
  const iss = flags.get("--iss")?.[0];
  if (!iss) {
    console.error("--iss is required");
    usage();
  }
  const hostnames = flags.get("--hostname") ?? [];
  const validYearsArg = flags.get("--valid-years")?.[0];
  const validYears = validYearsArg ? Number.parseInt(validYearsArg, 10) : 5;
  if (Number.isNaN(validYears) || validYears <= 0) {
    console.error("--valid-years must be a positive integer");
    usage();
  }
  return { slug, iss, hostnames, validYears };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const { slug, iss, hostnames, validYears } = args;

  const dir = join("keys", slug);
  await mkdir(dir, { recursive: true });

  const { privateKeyPem, certPem } = generateInstitutionCertificate({
    iss,
    hostnames,
    validYears,
  });
  await writeFile(join(dir, "tls.key"), privateKeyPem, { mode: 0o600 });
  await writeFile(join(dir, "tls.crt"), certPem);

  console.log(`Generated self-signed X.509 cert in keys/${slug}/`);
  console.log(`  CN / O: ${iss}`);
  console.log(`  SAN:    ${["localhost", "127.0.0.1", ...hostnames].join(", ")}`);
  console.log(`  valid:  ${validYears} year(s)`);
  console.log(`  private: keys/${slug}/tls.key   (KEEP SECRET, mode 600)`);
  console.log(`  public:  keys/${slug}/tls.crt   (publish to partners)`);
  console.log("");
  console.log("Next: copy the .crt content into the partner's trust list as `tls_cert_pem`,");
  console.log("or run `pnpm regenerate-trust-lists-example` to sync the bundled trust lists.");
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
