import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

/**
 * Operation timing log entry.
 *
 * Append-only JSONL recording UI / CLI operator events with timestamps,
 * intended to support the PoC research design hypothesis H1
 * (process change & 合理化 contribution) by giving us per-step latency
 * and per-batch operator throughput data.
 *
 * Distinct from `audit.jsonl` (wire-level message exchange) and
 * `downloads.jsonl` (CSV export records); this captures **operator-side
 * operations** rather than protocol-level events.
 */
export interface OperationRecord {
  /** Unix epoch seconds. */
  ts: number;
  /**
   * Event identifier. Stable strings so analysts can group / pair events
   * by name without parsing prose:
   *
   * - `csv_preview`: operator submitted a CSV for preview
   * - `csv_send_completed`: operator confirmed and the batch finished
   *   posting to the recipient (success or failure aggregated)
   * - `csv_export`: operator downloaded a CSV from this Gateway
   * - `audit_view`: operator opened the audit page (rough engagement)
   * - `workflow_view`: operator opened the workflow list page
   * - `reset`: operator pressed the "全リセット" button
   */
  event:
    | "csv_preview"
    | "csv_send_completed"
    | "csv_export"
    | "audit_view"
    | "workflow_view"
    | "reset";
  /** CSV kind (`inquiry-request`, `enrollment-cancellation`, ...) when applicable. */
  kind?: string;
  /** Number of rows being handled in this operation. */
  rows?: number;
  /** Number of rows that succeeded (for csv_send_completed). */
  ok?: number;
  /** Number of rows that failed (for csv_send_completed). */
  failed?: number;
  /** Wall-clock elapsed time in milliseconds for this operation. */
  duration_ms?: number;
  /** Optional free-form note. */
  note?: string;
}

/**
 * Append-only operation log. PoC research instrumentation.
 *
 * Note: `truncate()` is wired to the dashboard reset button alongside
 * audit / downloads, so PoC test resets clear this too.
 */
export class JsonlOperationsLog {
  constructor(public readonly path: string) {}

  async append(rec: OperationRecord): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    await appendFile(this.path, `${JSON.stringify(rec)}\n`, { encoding: "utf8", mode: 0o600 });
  }

  async truncate(): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    await writeFile(this.path, "", "utf8");
  }

  async readAll(): Promise<OperationRecord[]> {
    let raw: string;
    try {
      raw = await readFile(this.path, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
    return raw
      .split(/\r?\n/)
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as OperationRecord);
  }
}

/** Convenience: best-effort append that never throws (so instrumentation
 * doesn't break the user flow if the log file is briefly inaccessible).
 */
export async function logOperationSafe(
  log: JsonlOperationsLog | undefined,
  rec: OperationRecord,
): Promise<void> {
  if (!log) return;
  try {
    await log.append(rec);
  } catch {
    // Swallow — operation log is best-effort instrumentation.
  }
}
