#!/usr/bin/env tsx
/**
 * Bootstrap a Gateway server for an arbitrary institution.
 *
 * Generates an ES256 key pair, writes a Gateway config file, and seeds an
 * initial trust list containing only the institution itself. This is the
 * one-shot "first time on this server" command; partners are added later
 * via `pnpm trust-list add`.
 *
 * Idempotent: if keys / configs already exist, the script reports and
 * skips without overwriting (so re-runs are safe).
 *
 * Usage:
 *   pnpm setup-gateway --slug <slug> --iss <iss> --name <name> \
 *     --gateway-url <url> [--port <port>] [--host <host>] [--config-dir <dir>]
 *
 * Example:
 *   pnpm setup-gateway \
 *     --slug myuniv \
 *     --iss https://myuniv.example \
 *     --name "私立大学 (My University)" \
 *     --gateway-url https://gateway.myuniv.example \
 *     --port 8080
 *
 * Outputs:
 *   keys/<slug>/{private,public}.jwk.json   (private gitignored)
 *   <config-dir>/<slug>.json                (Gateway config)
 *   <config-dir>/trust-lists/<slug>.json    (initial trust list, self only)
 */
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { calculateJwkThumbprint } from "jose";
import { generateInstitutionCertificate } from "../keys/certificate.js";
import { generateInstitutionKey } from "../keys/keypair.js";

interface ParsedArgs {
  slug: string;
  iss: string;
  name: string;
  gatewayUrl: string;
  port: number;
  messagesPort: number;
  host: string;
  configDir: string;
  kid: string;
}

function usage(): never {
  console.error(
    "Usage: pnpm setup-gateway --slug <slug> --iss <iss> --name <name> \\\n" +
      "  --gateway-url <url> [--port <port>] [--host <host>] [--config-dir <dir>] [--kid <kid>]\n" +
      "\n" +
      "Required:\n" +
      "  --slug          Filesystem-safe slug (no spaces). Used as the directory\n" +
      "                  name in keys/ and the file stem in <config-dir>/.\n" +
      "  --iss           Institution's `iss` identifier (typically https URL).\n" +
      "  --name          Human-readable institution name (for logs / UI).\n" +
      "  --gateway-url   Where this Gateway is reachable from peers, e.g.\n" +
      "                  https://gateway.<domain>.\n" +
      "\n" +
      "Optional:\n" +
      "  --port           UI / dashboard TCP port (default: 8080, TLS).\n" +
      "  --messages-port  /messages mTLS TCP port (default: 8443, mTLS).\n" +
      "  --host           Bind address (default: 127.0.0.1; use 0.0.0.0 in containers).\n" +
      "  --config-dir     Where to write configs (default: config).\n" +
      "  --kid            JWS key ID (default: gw-<year>-01).\n",
  );
  process.exit(1);
}

function parseArgs(argv: string[]): ParsedArgs {
  const map = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a?.startsWith("--")) continue;
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) {
      console.error(`Missing value for ${a}`);
      usage();
    }
    map.set(a, value);
    i++;
  }
  const slug = map.get("--slug");
  const iss = map.get("--iss");
  const name = map.get("--name");
  const gatewayUrl = map.get("--gateway-url");
  if (!slug || !iss || !name || !gatewayUrl) {
    usage();
  }
  if (!/^[a-z0-9][a-z0-9-]*$/.test(slug)) {
    console.error(`--slug must match /^[a-z0-9][a-z0-9-]*$/; got: "${slug}"`);
    process.exit(1);
  }
  try {
    new URL(iss);
  } catch {
    console.error(`--iss must be a valid URL; got: "${iss}"`);
    process.exit(1);
  }
  try {
    new URL(gatewayUrl);
  } catch {
    console.error(`--gateway-url must be a valid URL; got: "${gatewayUrl}"`);
    process.exit(1);
  }
  const portStr = map.get("--port") ?? "8080";
  const port = Number.parseInt(portStr, 10);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    console.error(`--port must be an integer in 1..65535; got: ${portStr}`);
    process.exit(1);
  }
  const messagesPortStr = map.get("--messages-port") ?? "8443";
  const messagesPort = Number.parseInt(messagesPortStr, 10);
  if (!Number.isInteger(messagesPort) || messagesPort <= 0 || messagesPort > 65535) {
    console.error(`--messages-port must be an integer in 1..65535; got: ${messagesPortStr}`);
    process.exit(1);
  }
  const host = map.get("--host") ?? "127.0.0.1";
  const configDir = map.get("--config-dir") ?? "config";
  const kid = map.get("--kid") ?? `gw-${new Date().getFullYear()}-01`;
  return {
    slug,
    iss,
    name,
    gatewayUrl,
    port,
    messagesPort,
    host,
    configDir,
    kid,
  };
}

async function writeJsonIfMissing(
  path: string,
  body: unknown,
  description: string,
): Promise<"created" | "skipped"> {
  if (existsSync(path)) {
    console.log(`  [skip] ${description} already exists at ${path}`);
    return "skipped";
  }
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(body, null, 2)}\n`, "utf8");
  console.log(`  [ok]   ${description} → ${path}`);
  return "created";
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  console.log(`Setting up Gateway for ${args.name} (${args.iss})`);
  console.log("");

  // 1. Keys
  const keyDir = join("keys", args.slug);
  const privatePath = join(keyDir, "private.jwk.json");
  const publicPath = join(keyDir, "public.jwk.json");

  let publicJwk: Awaited<ReturnType<typeof generateInstitutionKey>>["publicJwk"];
  if (existsSync(privatePath) && existsSync(publicPath)) {
    console.log(`  [skip] key pair already exists in ${keyDir}/`);
    const { readFile } = await import("node:fs/promises");
    publicJwk = JSON.parse(await readFile(publicPath, "utf8"));
  } else if (existsSync(privatePath) || existsSync(publicPath)) {
    console.error(
      `  [error] partial key state in ${keyDir}/; refusing to overwrite. Resolve manually then re-run.`,
    );
    process.exit(1);
  } else {
    const key = await generateInstitutionKey(args.kid);
    await mkdir(keyDir, { recursive: true });
    await writeFile(privatePath, `${JSON.stringify(key.privateJwk, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    await writeFile(publicPath, `${JSON.stringify(key.publicJwk, null, 2)}\n`, "utf8");
    publicJwk = key.publicJwk;
    console.log(`  [ok]   ES256 key pair → ${keyDir}/`);
  }

  // 1b. TLS cert (self-signed X.509) for mTLS. Reuses the JWS keyDir.
  const tlsKeyPath = join(keyDir, "tls.key");
  const tlsCertPath = join(keyDir, "tls.crt");
  let tlsCertPem: string;
  if (existsSync(tlsKeyPath) && existsSync(tlsCertPath)) {
    console.log(`  [skip] TLS cert already exists in ${keyDir}/`);
    const { readFile } = await import("node:fs/promises");
    tlsCertPem = await readFile(tlsCertPath, "utf8");
  } else if (existsSync(tlsKeyPath) || existsSync(tlsCertPath)) {
    console.error(
      `  [error] partial TLS state in ${keyDir}/; refusing to overwrite. Resolve manually then re-run.`,
    );
    process.exit(1);
  } else {
    const certHost = (() => {
      try {
        return new URL(args.gatewayUrl).hostname;
      } catch {
        return args.slug;
      }
    })();
    const cert = generateInstitutionCertificate({
      iss: args.iss,
      hostnames: [certHost, args.slug],
    });
    await writeFile(tlsKeyPath, cert.privateKeyPem, { mode: 0o600 });
    await writeFile(tlsCertPath, cert.certPem);
    tlsCertPem = cert.certPem;
    console.log(`  [ok]   self-signed TLS cert → ${keyDir}/tls.{key,crt}`);
  }

  // 2. Initial trust list (self only, inline jwks + tls_cert_pem)
  const trustListPath = join(args.configDir, "trust-lists", `${args.slug}.json`);
  await writeJsonIfMissing(
    trustListPath,
    {
      _about: `${args.name} のローカルトラストリスト。'pnpm trust-list add' で他校を追加・'pnpm trust-list remove' で削除する。`,
      version: 1,
      members: [
        {
          iss: args.iss,
          name: args.name,
          gateway_url: args.gatewayUrl,
          jwks: { keys: [publicJwk] },
          tls_cert_pem: tlsCertPem,
        },
      ],
    },
    "trust list (self only)",
  );

  // 3. Gateway config
  const configPath = join(args.configDir, `${args.slug}.json`);
  await writeJsonIfMissing(
    configPath,
    {
      _about: `${args.name} の Gateway 設定。'pnpm gateway ${configPath}' で起動。`,
      iss: args.iss,
      private_key_path: privatePath,
      agreement_list_path: trustListPath,
      audit_trail_path: join("data", args.slug, "audit.jsonl"),
      port: args.port,
      host: args.host,
      tls_key_path: tlsKeyPath,
      tls_cert_path: tlsCertPath,
      messages_port: args.messagesPort,
    },
    "Gateway config",
  );

  const thumbprint = await calculateJwkThumbprint(publicJwk, "sha256");

  console.log("");
  console.log("=".repeat(70));
  console.log(`Gateway for ${args.name} ready.`);
  console.log("=".repeat(70));
  console.log("");
  console.log(`  iss            ${args.iss}`);
  console.log(`  gateway_url    ${args.gatewayUrl}`);
  console.log(`  ui port        ${args.host}:${args.port}      (TLS, operator's browser)`);
  console.log(`  mTLS port      ${args.host}:${args.messagesPort}  (Gateway-to-Gateway /messages)`);
  console.log(`  kid            ${args.kid}`);
  console.log(`  thumbprint     ${thumbprint}    ← 共有時の照合用 (RFC 7638 SHA-256)`);
  console.log("");
  console.log("Next steps:");
  console.log("  1. Start the Gateway:");
  console.log(`       pnpm gateway ${configPath}`);
  console.log("");
  console.log("  2. Share BOTH your JWS public key AND your TLS cert with partners:");
  console.log(`       send files:   ${publicPath}`);
  console.log(`                     ${tlsCertPath}`);
  console.log("       (preferred)   publish JWKS at <https-origin>/.well-known/jwks.json");
  console.log("");
  console.log(`  3. After receiving a partner's key (or their jwks_uri) AND their tls.crt,`);
  console.log("     add them to your trust list:");
  console.log(`       pnpm trust-list add ${trustListPath} \\`);
  console.log("         --iss <partner-iss> --name <partner-name> \\");
  console.log("         --gateway-url <partner-gateway-url> \\");
  console.log("         (--jwks-uri <url>  or  --jwks-path <file>) \\");
  console.log("         --tls-cert-path <file>");
  console.log("");
  console.log("See spec/operations.md for the full operational manual.");
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
