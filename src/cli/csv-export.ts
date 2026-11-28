#!/usr/bin/env tsx
/**
 * Read this Gateway's audit trail, filter by message kind, and write a CSV file
 * for the institution's records system to consume.
 *
 * Usage:
 *   pnpm csv-export inquiry-request  <output-csv> <gateway-config.json>
 *   pnpm csv-export inquiry-response <output-csv> <gateway-config.json>
 *   pnpm csv-export enrollment       <output-csv> <gateway-config.json>
 *   pnpm csv-export grade            <output-csv> <gateway-config.json>
 */
import { writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { JsonlDownloadLog } from "../audit/downloads.js";
import type { AuditEntry } from "../audit/jsonl.js";
import { JsonlAuditTrail } from "../audit/jsonl.js";
import {
  enrollmentCancellationToRow,
  serializeEnrollmentCancellationCsv,
} from "../csv/enrollment-cancellation.js";
import { enrollmentConfirmationToRow, serializeEnrollmentCsv } from "../csv/enrollment.js";
import { gradeReportToRow, serializeGradeCsv } from "../csv/grade.js";
import { inquiryRequestToRow, serializeInquiryRequestCsv } from "../csv/inquiry-request.js";
import { inquiryResponseToRow, serializeInquiryResponseCsv } from "../csv/inquiry-response.js";
import { loadGatewayConfig } from "../gateway/config.js";
import { reportCliError } from "./cli-error.js";

type CsvKind =
  | "inquiry-request"
  | "inquiry-response"
  | "enrollment"
  | "enrollment-cancellation"
  | "grade";
const CSV_KINDS: ReadonlySet<CsvKind> = new Set([
  "inquiry-request",
  "inquiry-response",
  "enrollment",
  "enrollment-cancellation",
  "grade",
]);

const KIND_TO_MSG_TYPE = {
  "inquiry-request": "inquiry_request",
  "inquiry-response": "inquiry_response",
  enrollment: "enrollment_confirmation",
  "enrollment-cancellation": "enrollment_cancellation",
  grade: "grade_report",
} as const;

interface ParsedArgs {
  kind: CsvKind;
  outputCsv: string;
  configFile: string;
}

function parseArgs(argv: string[]): ParsedArgs {
  const [kind, outputCsv, configFile] = argv;
  if (!kind || !CSV_KINDS.has(kind as CsvKind) || !outputCsv || !configFile) {
    console.error(
      "Usage:\n" +
        "  pnpm csv-export inquiry-request          <output-csv> <gateway-config.json>\n" +
        "  pnpm csv-export inquiry-response         <output-csv> <gateway-config.json>\n" +
        "  pnpm csv-export enrollment               <output-csv> <gateway-config.json>\n" +
        "  pnpm csv-export enrollment-cancellation  <output-csv> <gateway-config.json>\n" +
        "  pnpm csv-export grade                    <output-csv> <gateway-config.json>",
    );
    process.exit(1);
  }
  return { kind: kind as CsvKind, outputCsv, configFile };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const config = await loadGatewayConfig(args.configFile);
  const audit = new JsonlAuditTrail(config.audit_trail_path);
  const entries = await audit.readAll();

  const targetType = KIND_TO_MSG_TYPE[args.kind];
  const incoming = entries.filter((e) => e.direction === "incoming" && e.msg_type === targetType);

  if (incoming.length === 0) {
    console.error(`No incoming ${targetType} messages found in ${config.audit_trail_path}.`);
    await writeFile(args.outputCsv, "", "utf8");
    return;
  }

  switch (args.kind) {
    case "inquiry-request": {
      const rows = incoming.map((e) => {
        if (e.message.msg_type !== "inquiry_request") {
          throw new Error("audit entry msg_type / message.msg_type mismatch");
        }
        return inquiryRequestToRow(e.message, {
          学生ID: e.local_context?.学生ID ?? "",
          相手機関: e.iss,
        });
      });
      await writeFile(args.outputCsv, serializeInquiryRequestCsv(rows), "utf8");
      break;
    }
    case "inquiry-response": {
      const rows = incoming.map((e) => {
        if (e.message.msg_type !== "inquiry_response") {
          throw new Error("audit entry msg_type / message.msg_type mismatch");
        }
        return inquiryResponseToRow(e.message, {
          学生ID: e.local_context?.学生ID ?? "",
          相手機関: e.iss,
        });
      });
      await writeFile(args.outputCsv, serializeInquiryResponseCsv(rows), "utf8");
      break;
    }
    case "enrollment": {
      const rows = incoming.map((e) => {
        if (e.message.msg_type !== "enrollment_confirmation") {
          throw new Error("audit entry msg_type / message.msg_type mismatch");
        }
        return enrollmentConfirmationToRow(e.message, {
          学生ID: e.local_context?.学生ID ?? "",
          相手機関: e.iss,
        });
      });
      await writeFile(args.outputCsv, serializeEnrollmentCsv(rows), "utf8");
      break;
    }
    case "enrollment-cancellation": {
      const rows = incoming.map((e) => {
        if (e.message.msg_type !== "enrollment_cancellation") {
          throw new Error("audit entry msg_type / message.msg_type mismatch");
        }
        // course/term recovered from the matching enrollment_confirmation entry.
        const enrollEntry = entries.find(
          (x) =>
            x.msg_type === "enrollment_confirmation" &&
            x.request_id === e.request_id &&
            x.message.msg_type === "enrollment_confirmation",
        );
        const course =
          enrollEntry && enrollEntry.message.msg_type === "enrollment_confirmation"
            ? enrollEntry.message.target_course_id
            : "";
        const term =
          enrollEntry && enrollEntry.message.msg_type === "enrollment_confirmation"
            ? enrollEntry.message.target_term
            : "";
        return enrollmentCancellationToRow(e.message, {
          学生ID: e.local_context?.学生ID ?? "",
          コースID: course,
          年度: term,
          相手機関: e.iss,
        });
      });
      await writeFile(args.outputCsv, serializeEnrollmentCancellationCsv(rows), "utf8");
      break;
    }
    case "grade": {
      // 学生ID / 姓 / 名 are recovered from the audit entry's local_context,
      // which the Gateway populated on receive (carrying it forward from
      // the matching prior outgoing enrollment_confirmation audit).
      const rows = incoming.map((e) => {
        if (e.message.msg_type !== "grade_report") {
          throw new Error("audit entry msg_type / message.msg_type mismatch");
        }
        return gradeReportToRow(e.message, {
          学生ID: e.local_context?.学生ID,
          姓: e.local_context?.姓,
          名: e.local_context?.名,
          相手機関: e.iss,
        });
      });
      await writeFile(args.outputCsv, serializeGradeCsv(rows), "utf8");
      break;
    }
  }

  // UI と同様にダウンロード済みを記録し、ダッシュボードの
  // 「要CSVダウンロード」を解消する。
  const downloadLog = new JsonlDownloadLog(
    join(dirname(config.audit_trail_path), "downloads.jsonl"),
  );
  const ts = Math.floor(Date.now() / 1000);
  for (const e of incoming) {
    await downloadLog.append({
      ts,
      request_id: e.request_id,
      msg_type: e.msg_type,
      kind: args.kind,
    });
  }

  console.log(`Wrote ${incoming.length} row(s) to ${args.outputCsv}`);
}

function collectOutgoing(
  entries: readonly AuditEntry[],
  msgType: AuditEntry["msg_type"],
): Map<string, Record<string, string>> {
  const map = new Map<string, Record<string, string>>();
  for (const e of entries) {
    if (e.direction === "outgoing" && e.msg_type === msgType && e.local_context) {
      map.set(e.request_id, e.local_context);
    }
  }
  return map;
}

main().catch((e: unknown) => {
  reportCliError(e);
  process.exit(1);
});
