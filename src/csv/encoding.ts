import iconv from "iconv-lite";

/**
 * University-facing CSV encoding helpers (spec v2).
 *
 * Input files arrive from 教務システム / Moodle exports whose encoding we
 * do not control — decode with auto-detection (UTF-8 BOM / UTF-8 /
 * Shift_JIS). Output files feed partner records systems that expect
 * Shift_JIS by default; the encoding is configurable per Gateway
 * (`GatewayConfig.csv_output_encoding`).
 */

export type CsvOutputEncoding = "shift_jis" | "utf8" | "utf8_bom";

const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);

/**
 * Decode a CSV file buffer with encoding auto-detection.
 *
 * Order: (1) UTF-8 BOM wins; (2) strict UTF-8 decode — accepted when the
 * bytes are valid UTF-8 (no replacement characters); (3) Shift_JIS
 * fallback. Pure-ASCII files decode identically either way.
 */
export function decodeCsvBuffer(buf: Buffer): string {
  if (buf.length >= 3 && buf.subarray(0, 3).equals(UTF8_BOM)) {
    return buf.subarray(3).toString("utf8");
  }
  const utf8 = buf.toString("utf8");
  if (!utf8.includes("�")) {
    return utf8;
  }
  return iconv.decode(buf, "shift_jis");
}

/** Encode CSV text per the configured output encoding. */
export function encodeCsv(text: string, encoding: CsvOutputEncoding): Buffer {
  switch (encoding) {
    case "shift_jis":
      return iconv.encode(text, "shift_jis");
    case "utf8":
      return Buffer.from(text, "utf8");
    case "utf8_bom":
      return Buffer.concat([UTF8_BOM, Buffer.from(text, "utf8")]);
  }
}

/** Content-type charset label for HTTP download responses. */
export function csvContentType(encoding: CsvOutputEncoding): string {
  return encoding === "shift_jis" ? "text/csv; charset=Shift_JIS" : "text/csv; charset=utf-8";
}
