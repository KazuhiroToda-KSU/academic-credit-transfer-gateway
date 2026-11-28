#!/usr/bin/env tsx
/**
 * Start a Gateway HTTP(S) server with the given JSON config.
 *
 * Usage:
 *   pnpm gateway <config.json>
 *
 * Example:
 *   pnpm gateway examples/configs/univ-a.example.json
 *
 * Modes:
 *   - Legacy single-listener HTTP: `tls_key_path` / `tls_cert_path` unset.
 *     One Fastify instance on `port` serves `/health`, UI, and `/messages`.
 *   - mTLS split: both TLS paths set. Two Fastify instances:
 *       UI/health  → `port`           (TLS, no mTLS — operator's browser hits this)
 *       /messages  → `messages_port`  (TLS + requestCert + rejectUnauthorized,
 *                                       Gateway-to-Gateway only)
 *     The same TLS key/cert is reused on both listeners (the cert's SAN covers
 *     all hostnames the Gateway is reachable at). Peer client certs come from
 *     `agreementList.members[].tls_cert_pem` (one PEM string per peer); they
 *     are concatenated into the CA pool.
 */
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { JsonlAuditTrail } from "../audit/jsonl.js";
import { JsonlMetricsLog } from "../audit/metrics.js";
import { JsonlOperationsLog } from "../audit/operations.js";
import {
  loadAgreementList,
  loadCourseMap,
  loadGatewayConfig,
  loadOfferedCourses,
  loadPrivateKey,
} from "../gateway/config.js";
import { buildGateway } from "../gateway/server.js";
import { setWireLogEnabled } from "../gateway/wire-log.js";
import type { AgreementList } from "../keys/agreement-list.js";

async function main(): Promise<void> {
  const configPath = process.argv[2];
  if (!configPath) {
    console.error(
      "Usage: pnpm gateway <config.json>\n" +
        "  e.g.  pnpm gateway examples/configs/univ-a.example.json",
    );
    process.exit(1);
  }

  const config = await loadGatewayConfig(configPath);
  setWireLogEnabled(config.wire_log_stdout);
  const [privateJwk, agreementList] = await Promise.all([
    loadPrivateKey(config.private_key_path),
    loadAgreementList(config.agreement_list_path),
  ]);
  const audit = new JsonlAuditTrail(config.audit_trail_path);
  const offeredCourses = config.offered_courses_path
    ? await loadOfferedCourses(config.offered_courses_path)
    : undefined;
  const courseMap = config.course_map_path
    ? await loadCourseMap(config.course_map_path)
    : undefined;
  const operationsLogPath =
    config.operations_log_path ?? join(dirname(config.audit_trail_path), "operations.jsonl");
  const operationsLog = new JsonlOperationsLog(operationsLogPath);
  const metricsLog = new JsonlMetricsLog(
    config.metrics_log_path ?? join(dirname(config.audit_trail_path), "metrics.jsonl"),
  );

  const mtlsEnabled = Boolean(config.tls_key_path && config.tls_cert_path);

  if (!mtlsEnabled) {
    const app = await buildGateway({
      iss: config.iss,
      privateJwk,
      agreementList,
      audit,
      operationsLog,
      metricsLog,
      uiEnabled: config.ui_enabled,
      tempStudentIdPrefix: config.temp_student_id_prefix,
      enabledMsgTypes: config.enabled_msg_types,
      offeredCourses,
      courseMap,
      sharedIdDomain: config.shared_id_domain,
      domainNormalization: config.domain_normalization,
      csvOutputEncoding: config.csv_output_encoding,
      sendStudentName: config.send_student_name,
      sharedIdLocalRule: config.shared_id_local_rule,
      gradeCsvReferenceColumns: config.grade_csv_reference_columns,
    });
    await app.listen({ port: config.port, host: config.host });
    app.log.info(
      {
        iss: config.iss,
        audit_trail: config.audit_trail_path,
        members: agreementList.members.map((m) => m.iss),
        mtls: false,
      },
      "gateway ready",
    );
    registerShutdown(async () => {
      await app.close();
    });
    return;
  }

  // mTLS path: load TLS materials and start two listeners.
  if (!config.tls_key_path || !config.tls_cert_path) {
    throw new Error("tls_key_path / tls_cert_path required for mTLS mode");
  }
  const [tlsKey, tlsCert] = await Promise.all([
    readFile(config.tls_key_path),
    readFile(config.tls_cert_path),
  ]);
  const caPool = collectPeerCertPems(agreementList, config.iss);
  if (caPool.length === 0) {
    console.warn(
      "[start-gateway] mTLS enabled but no peer tls_cert_pem found in agreement list — every inbound /messages handshake will fail. Run `pnpm regenerate-trust-lists-example` after `pnpm generate-tls-cert` on each peer.",
    );
  }

  const baseTlsOptions = {
    key: tlsKey,
    cert: tlsCert,
  } as const;

  const uiApp = await buildGateway({
    iss: config.iss,
    privateJwk,
    agreementList,
    audit,
    operationsLog,
    metricsLog,
    uiEnabled: config.ui_enabled,
    tempStudentIdPrefix: config.temp_student_id_prefix,
    enabledMsgTypes: config.enabled_msg_types,
    offeredCourses,
    courseMap,
    sharedIdDomain: config.shared_id_domain,
    domainNormalization: config.domain_normalization,
    csvOutputEncoding: config.csv_output_encoding,
    sendStudentName: config.send_student_name,
    sharedIdLocalRule: config.shared_id_local_rule,
    gradeCsvReferenceColumns: config.grade_csv_reference_columns,
    role: config.role,
    institutionCodes: config.institution_codes,
    routes: "ui",
    https: { ...baseTlsOptions },
    tls: { key: tlsKey, cert: tlsCert },
  });
  await uiApp.listen({ port: config.port, host: config.ui_host ?? config.host });

  const msgApp = await buildGateway({
    iss: config.iss,
    privateJwk,
    agreementList,
    audit,
    operationsLog,
    metricsLog,
    uiEnabled: false,
    tempStudentIdPrefix: config.temp_student_id_prefix,
    enabledMsgTypes: config.enabled_msg_types,
    offeredCourses,
    courseMap,
    sharedIdDomain: config.shared_id_domain,
    domainNormalization: config.domain_normalization,
    csvOutputEncoding: config.csv_output_encoding,
    sendStudentName: config.send_student_name,
    sharedIdLocalRule: config.shared_id_local_rule,
    gradeCsvReferenceColumns: config.grade_csv_reference_columns,
    role: config.role,
    institutionCodes: config.institution_codes,
    routes: "messages",
    https: {
      ...baseTlsOptions,
      ca: caPool,
      requestCert: true,
      rejectUnauthorized: true,
    },
  });
  await msgApp.listen({ port: config.messages_port, host: config.host });

  msgApp.log.info(
    {
      iss: config.iss,
      audit_trail: config.audit_trail_path,
      members: agreementList.members.map((m) => m.iss),
      mtls: true,
      ui_port: config.port,
      messages_port: config.messages_port,
      peer_ca_count: caPool.length,
    },
    "gateway ready (mTLS)",
  );

  registerShutdown(async () => {
    await Promise.all([uiApp.close(), msgApp.close()]);
  });
}

function collectPeerCertPems(list: AgreementList, ownIss: string): Buffer[] {
  return list.members
    .filter((m) => m.iss !== ownIss && typeof m.tls_cert_pem === "string")
    .map((m) => Buffer.from(m.tls_cert_pem as string, "utf8"));
}

function registerShutdown(close: () => Promise<void>): void {
  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.on(sig, async () => {
      try {
        await close();
      } finally {
        process.exit(0);
      }
    });
  }
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
