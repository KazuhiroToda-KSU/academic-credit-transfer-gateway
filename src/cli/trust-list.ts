#!/usr/bin/env tsx
/**
 * Manage a Gateway's trust list (協定機関リスト).
 *
 * Subcommands:
 *   pnpm trust-list list   <trust-list-path>
 *   pnpm trust-list add    <trust-list-path> --iss <iss> --name <name> \
 *                          --gateway-url <url>
 *                          (--jwks-uri <url> | --jwks-path <jwk-file>)
 *   pnpm trust-list remove <trust-list-path> --iss <iss>
 *
 * The trust list is a single JSON file owned by one institution. Adding
 * a partner means: receive their public key (file) or their `jwks_uri`,
 * verify thumbprint via a side channel, then run `add`. Removing a partner
 * stops the local Gateway from accepting their signed messages on the next
 * incoming POST.
 *
 * Re-running `add` for an `iss` that already exists replaces the entry
 * (idempotent — useful for jwks_uri swaps and key rotations).
 *
 * Restart the Gateway after editing the trust list (the file is read at
 * startup; future versions will support hot-reload).
 */
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { calculateJwkThumbprint } from "jose";
import { AgreementList, type AgreementMember, Jwk } from "../keys/agreement-list.js";

interface CommonArgs {
  trustListPath: string;
}

function flagMap(argv: string[]): Map<string, string> {
  const map = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a?.startsWith("--")) continue;
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) {
      console.error(`Missing value for ${a}`);
      process.exit(1);
    }
    map.set(a, value);
    i++;
  }
  return map;
}

async function loadTrustList(path: string): Promise<{
  raw: Record<string, unknown>;
  parsed: AgreementList;
}> {
  const text = await readFile(path, "utf8");
  const raw = JSON.parse(text) as Record<string, unknown>;
  const parsed = AgreementList.parse(raw);
  return { raw, parsed };
}

async function saveTrustList(path: string, raw: Record<string, unknown>): Promise<void> {
  await writeFile(path, `${JSON.stringify(raw, null, 2)}\n`, "utf8");
}

function describeMemberKeys(m: AgreementMember): string {
  if (m.jwks_uri) return `jwks_uri=${m.jwks_uri}`;
  const count = m.jwks?.keys.length ?? 0;
  return `jwks=inline(${count} key${count === 1 ? "" : "s"})`;
}

async function listMembers(args: CommonArgs): Promise<void> {
  const { parsed } = await loadTrustList(args.trustListPath);
  console.log(`Trust list at ${args.trustListPath} — ${parsed.members.length} member(s)`);
  for (const m of parsed.members) {
    console.log(
      `  • ${m.name}  (${m.iss})\n` +
        `      gateway_url: ${m.gateway_url}\n` +
        `      keys:        ${describeMemberKeys(m)}`,
    );
    if (m.jwks?.keys) {
      for (const jwk of m.jwks.keys) {
        const thumbprint = await calculateJwkThumbprint(jwk, "sha256").catch(
          () => "(thumbprint failed)",
        );
        console.log(`      kid=${jwk.kid ?? "(none)"}  thumbprint=${thumbprint}`);
      }
    }
  }
}

async function addMember(args: CommonArgs, flags: Map<string, string>): Promise<void> {
  const iss = flags.get("--iss");
  const name = flags.get("--name");
  const gatewayUrl = flags.get("--gateway-url");
  const jwksUri = flags.get("--jwks-uri");
  const jwksPath = flags.get("--jwks-path");
  const tlsCertPath = flags.get("--tls-cert-path");

  if (!iss || !name || !gatewayUrl) {
    console.error("--iss, --name, --gateway-url are required");
    process.exit(1);
  }
  if (!jwksUri && !jwksPath) {
    console.error("must specify --jwks-uri or --jwks-path");
    process.exit(1);
  }
  if (jwksUri && jwksPath) {
    console.error("--jwks-uri and --jwks-path are mutually exclusive");
    process.exit(1);
  }

  let tlsCertPem: string | undefined;
  if (tlsCertPath) {
    if (!existsSync(tlsCertPath)) {
      console.error(`--tls-cert-path file not found: ${tlsCertPath}`);
      process.exit(1);
    }
    tlsCertPem = await readFile(tlsCertPath, "utf8");
    if (!tlsCertPem.includes("BEGIN CERTIFICATE")) {
      console.error(`--tls-cert-path does not look like a PEM certificate: ${tlsCertPath}`);
      process.exit(1);
    }
  }

  let newMember: AgreementMember;
  if (jwksUri) {
    try {
      new URL(jwksUri);
    } catch {
      console.error(`--jwks-uri must be a valid URL; got: ${jwksUri}`);
      process.exit(1);
    }
    newMember = {
      iss,
      name,
      gateway_url: gatewayUrl,
      jwks_uri: jwksUri,
      ...(tlsCertPem ? { tls_cert_pem: tlsCertPem } : {}),
    };
  } else {
    if (!existsSync(jwksPath as string)) {
      console.error(`--jwks-path file not found: ${jwksPath}`);
      process.exit(1);
    }
    const jwkRaw = JSON.parse(await readFile(jwksPath as string, "utf8")) as unknown;
    // Allow either a single JWK or a JWKS object.
    let keys: ReturnType<typeof Jwk.parse>[];
    if (
      typeof jwkRaw === "object" &&
      jwkRaw !== null &&
      "keys" in jwkRaw &&
      Array.isArray((jwkRaw as { keys?: unknown }).keys)
    ) {
      keys = (jwkRaw as { keys: unknown[] }).keys.map((k) => Jwk.parse(k));
    } else {
      keys = [Jwk.parse(jwkRaw)];
    }
    newMember = {
      iss,
      name,
      gateway_url: gatewayUrl,
      jwks: { keys },
      ...(tlsCertPem ? { tls_cert_pem: tlsCertPem } : {}),
    };
  }

  const { raw, parsed } = await loadTrustList(args.trustListPath);
  const existingIdx = parsed.members.findIndex((m) => m.iss === iss);
  if (existingIdx >= 0) {
    parsed.members[existingIdx] = newMember;
    console.log(`Replacing existing entry for ${iss}`);
  } else {
    parsed.members.push(newMember);
    console.log(`Adding new entry for ${iss}`);
  }

  // Validate the full list one more time before writing.
  AgreementList.parse(parsed);
  raw.members = parsed.members;
  await saveTrustList(args.trustListPath, raw);

  console.log("");
  console.log(`✓ Trust list updated: ${args.trustListPath}`);
  if (newMember.jwks) {
    console.log("  Confirm with the partner over a side channel that these thumbprint(s) match:");
    for (const k of newMember.jwks.keys) {
      const t = await calculateJwkThumbprint(k, "sha256");
      console.log(`    kid=${k.kid ?? "(none)"}  ${t}`);
    }
  } else if (newMember.jwks_uri) {
    console.log(
      `  jwks_uri = ${newMember.jwks_uri} (TLS-authenticated; will be fetched at verify time)`,
    );
  }
  console.log("  Restart the Gateway to pick up the change.");
}

async function removeMember(args: CommonArgs, flags: Map<string, string>): Promise<void> {
  const iss = flags.get("--iss");
  if (!iss) {
    console.error("--iss is required");
    process.exit(1);
  }

  const { raw, parsed } = await loadTrustList(args.trustListPath);
  const before = parsed.members.length;
  const remaining = parsed.members.filter((m) => m.iss !== iss);
  if (remaining.length === before) {
    console.error(`No member with iss=${iss} found in ${args.trustListPath}`);
    process.exit(1);
  }
  raw.members = remaining;

  // Validate (still requires at least one member with valid shape; structural
  // schema permits an empty array for self-only deployments).
  AgreementList.parse(raw);
  await saveTrustList(args.trustListPath, raw);

  console.log(`✓ Removed ${iss} from ${args.trustListPath}`);
  console.log("  Future incoming messages from this iss will be rejected with 'unknown iss'.");
  console.log("  Restart the Gateway to pick up the change.");
}

function usage(): never {
  console.error(
    "Usage:\n" +
      "  pnpm trust-list list   <trust-list-path>\n" +
      "  pnpm trust-list add    <trust-list-path> --iss <iss> --name <name> --gateway-url <url> \\\n" +
      "                                            (--jwks-uri <url> | --jwks-path <jwk-file>) \\\n" +
      "                                            [--tls-cert-path <pem-file>]\n" +
      "  pnpm trust-list remove <trust-list-path> --iss <iss>",
  );
  process.exit(1);
}

async function main(): Promise<void> {
  const [subcommand, trustListPath, ...rest] = process.argv.slice(2);
  if (!subcommand || !trustListPath) {
    usage();
  }
  if (!existsSync(trustListPath)) {
    console.error(`Trust list file not found: ${trustListPath}`);
    process.exit(1);
  }
  const flags = flagMap(rest);
  const args: CommonArgs = { trustListPath };

  switch (subcommand) {
    case "list":
      await listMembers(args);
      break;
    case "add":
      await addMember(args, flags);
      break;
    case "remove":
      await removeMember(args, flags);
      break;
    default:
      console.error(`Unknown subcommand: ${subcommand}`);
      usage();
  }
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
