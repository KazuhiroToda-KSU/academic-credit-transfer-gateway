import forge from "node-forge";

export interface InstitutionCertificate {
  /** PEM-encoded RSA private key for the TLS certificate. */
  privateKeyPem: string;
  /** PEM-encoded self-signed X.509 certificate. */
  certPem: string;
}

export interface GenerateCertOptions {
  /** Issuer (iss) of this institution. Becomes the cert's CN. */
  iss: string;
  /** Subject Alternative Names — DNS hostnames the Gateway is reachable at.
   *  Always pair `localhost` and `127.0.0.1` in for dev convenience. */
  hostnames?: string[];
  /** Years of validity. Default 5 (long-lived self-signed for closed federation). */
  validYears?: number;
}

/**
 * Generate a self-signed X.509 certificate (RSA-2048 / SHA-256) for an
 * institution's Gateway. This is the **TLS layer identity** — paired with the
 * JWS signing key (ES256 JWK), but separate from it.
 *
 * Why self-signed and not a public CA: the Gateway federation is closed —
 * partners exchange certs out-of-band the same way they exchange JWKs today,
 * and trust each peer's cert directly. Public CAs (Let's Encrypt) would
 * succeed for *any* domain holder, which is too permissive for closed
 * federation client auth.
 *
 * Output PEMs go to `keys/<slug>/tls.key` (secret) and `keys/<slug>/tls.crt`
 * (public — published to peers via the trust list, alongside `jwks`).
 */
export function generateInstitutionCertificate(
  options: GenerateCertOptions,
): InstitutionCertificate {
  const { iss, hostnames = [], validYears = 5 } = options;

  const keys = forge.pki.rsa.generateKeyPair({ bits: 2048, e: 0x10001 });
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = randomSerial();
  cert.validity.notBefore = new Date();
  cert.validity.notAfter = new Date();
  cert.validity.notAfter.setFullYear(cert.validity.notBefore.getFullYear() + validYears);

  const subject = [
    { name: "commonName", value: iss },
    { name: "organizationName", value: iss },
  ];
  cert.setSubject(subject);
  cert.setIssuer(subject);

  const dnsNames = uniq([...hostnames, "localhost"]);
  const ipAddresses = uniq(["127.0.0.1", "::1"]);

  cert.setExtensions([
    { name: "basicConstraints", cA: false },
    {
      name: "keyUsage",
      digitalSignature: true,
      keyEncipherment: true,
    },
    {
      name: "extKeyUsage",
      serverAuth: true,
      clientAuth: true,
    },
    {
      name: "subjectAltName",
      altNames: [
        ...dnsNames.map((dns) => ({ type: 2, value: dns })),
        ...ipAddresses.map((ip) => ({ type: 7, ip })),
      ],
    },
  ]);

  cert.sign(keys.privateKey, forge.md.sha256.create());

  return {
    privateKeyPem: forge.pki.privateKeyToPem(keys.privateKey),
    certPem: forge.pki.certificateToPem(cert),
  };
}

function randomSerial(): string {
  const bytes = forge.random.getBytesSync(16);
  let hex = forge.util.bytesToHex(bytes);
  if (Number.parseInt(hex[0] ?? "0", 16) >= 8) {
    hex = `0${hex}`;
  }
  return hex;
}

function uniq<T>(arr: T[]): T[] {
  return [...new Set(arr)];
}
