import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AuditEntry } from "../audit/jsonl.js";
import { markDownloaded } from "./pilot-csv.js";

describe("markDownloaded — CLI エクスポートのダウンロード記録", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "dl-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("対象 msg_type の incoming だけを downloads.jsonl に記録する", async () => {
    const base = {
      ts: 1,
      iss: "https://univ-a.example",
      jws: "x",
      message: {} as never,
    };
    const entries: AuditEntry[] = [
      { ...base, direction: "incoming", request_id: "r1", msg_type: "enrollment_confirmation" },
      { ...base, direction: "incoming", request_id: "r2", msg_type: "grade_report" },
      { ...base, direction: "outgoing", request_id: "r3", msg_type: "enrollment_confirmation" },
    ] as AuditEntry[];
    const config = { audit_trail_path: join(dir, "audit.jsonl") };
    await markDownloaded(config, entries, "enrollment_confirmation", "moodle-users");
    const rows = (await readFile(join(dir, "downloads.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      request_id: "r1",
      msg_type: "enrollment_confirmation",
      kind: "moodle-users",
    });
  });
});
