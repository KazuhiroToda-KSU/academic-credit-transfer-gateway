import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Message, MessageType } from "../messages/index.js";

export interface AuditEntry {
  /** Append time, Unix epoch seconds. */
  ts: number;
  /** From this Gateway's perspective. */
  direction: "incoming" | "outgoing";
  /** Sender's `iss` (the verified one for incoming, ours for outgoing). */
  iss: string;
  /** Workflow correlation ID. */
  request_id: string;
  msg_type: MessageType;
  /** The verified / sent message object. */
  message: Message;
  /** The compact JWS that was sent or received. */
  jws: string;
  /**
   * Optional Gateway-local context that does not flow over the protocol but
   * is needed when reconstructing CSV exports (e.g., the sending institution's
   * internal `学生ID`). Set on outgoing entries by the CSV importer; read
   * on the receiving side at export time by joining via `request_id`.
   */
  local_context?: Record<string, string>;
  /**
   * Recipient `iss` for **outgoing** entries. Records which peer this
   * Gateway POSTed the message to, so disaster-recovery replay
   * (`audit-replay`) can target the correct peer in N>2 institution
   * deployments. Optional for backward compatibility with audits written
   * before this field was introduced; in 2-party PoCs it can be inferred
   * from the agreement list.
   */
  recipient_iss?: string;
}

/**
 * Append-only audit trail in JSON Lines format.
 *
 * The file accumulates one JSON-encoded {@link AuditEntry} per line. Per the
 * paper §IV-B (SP2, attribution auditability), the audit trail provides the third-party-verifiable record of
 * "this institution sent this content at this time" once a key is in scope.
 */
export class JsonlAuditTrail {
  constructor(public readonly path: string) {}

  async append(entry: AuditEntry): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    await appendFile(this.path, `${JSON.stringify(entry)}\n`, { encoding: "utf8", mode: 0o600 });
  }

  /**
   * Truncate the audit file to zero bytes. PoC-only test affordance, exposed
   * via the dashboard's "送受信ステータスを全リセット" button. Production
   * deployments should keep the audit append-only and never call this.
   */
  async truncate(): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    await writeFile(this.path, "", "utf8");
  }

  /** Read all entries currently on disk. Used for inspection / tests. */
  async readAll(): Promise<AuditEntry[]> {
    let raw: string;
    try {
      raw = await readFile(this.path, "utf8");
    } catch (e: unknown) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw e;
    }
    return raw
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as AuditEntry);
  }
}
