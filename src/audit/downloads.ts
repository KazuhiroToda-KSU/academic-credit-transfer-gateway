import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { MessageType } from "../messages/index.js";

/**
 * One JSONL row recording that a particular incoming message
 * (`request_id` × `msg_type`) has been exported as CSV.
 *
 * Append-only, mirroring the audit trail. We never delete or modify rows;
 * "this entry was downloaded N times" is read by counting matching rows.
 */
export interface DownloadRecord {
  /** Unix epoch seconds at which the export happened. */
  ts: number;
  /** The audit entry's request_id. */
  request_id: string;
  /** Message type that was exported. */
  msg_type: MessageType;
  /** Optional CSV kind (`enrollment`, `grade`, ...). Useful when one
   *  msg_type maps cleanly to one kind, but kept explicit for forward
   *  compatibility (e.g., a message type with multiple export views). */
  kind?: string;
}

/**
 * Append-only download log. Independent of the audit trail (which captures
 * "this JWS was sent / received") — this captures "the operator surfaced
 * this entry to their records system as CSV at this time".
 */
export class JsonlDownloadLog {
  constructor(public readonly path: string) {}

  async append(rec: DownloadRecord): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    await appendFile(this.path, `${JSON.stringify(rec)}\n`, { encoding: "utf8", mode: 0o600 });
  }

  /**
   * Truncate the download log to zero bytes. PoC-only test affordance, paired
   * with {@link JsonlAuditTrail.truncate}.
   */
  async truncate(): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    await writeFile(this.path, "", "utf8");
  }

  async readAll(): Promise<DownloadRecord[]> {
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
      .map((line) => JSON.parse(line) as DownloadRecord);
  }

  /**
   * Build a Set of `${request_id}|${msg_type}` keys that have at least one
   * download record. Used by the UI to mark audit entries as 処理済 / 未処理.
   */
  static keyOf(request_id: string, msg_type: string): string {
    return `${request_id}|${msg_type}`;
  }

  static async downloadedKeys(log: JsonlDownloadLog): Promise<Set<string>> {
    const records = await log.readAll();
    return new Set(records.map((r) => JsonlDownloadLog.keyOf(r.request_id, r.msg_type)));
  }
}
