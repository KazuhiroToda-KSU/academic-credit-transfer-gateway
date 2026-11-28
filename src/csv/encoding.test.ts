import iconv from "iconv-lite";
import { describe, expect, it } from "vitest";
import { decodeCsvBuffer, encodeCsv } from "./encoding.js";

const SAMPLE = "氏名,学籍番号\n山田 太郎,u24k0001\n";

describe("decodeCsvBuffer — 入力エンコーディング自動判別", () => {
  it("decodes plain UTF-8", () => {
    expect(decodeCsvBuffer(Buffer.from(SAMPLE, "utf8"))).toBe(SAMPLE);
  });

  it("decodes UTF-8 with BOM (BOM stripped)", () => {
    const buf = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(SAMPLE, "utf8")]);
    expect(decodeCsvBuffer(buf)).toBe(SAMPLE);
  });

  it("decodes Shift_JIS (教務システム出力を想定)", () => {
    const buf = iconv.encode(SAMPLE, "shift_jis");
    expect(decodeCsvBuffer(buf)).toBe(SAMPLE);
  });

  it("pure-ASCII decodes identically regardless of source encoding", () => {
    const ascii = "id,score\nu24k0001,85\n";
    expect(decodeCsvBuffer(iconv.encode(ascii, "shift_jis"))).toBe(ascii);
    expect(decodeCsvBuffer(Buffer.from(ascii, "utf8"))).toBe(ascii);
  });
});

describe("encodeCsv — 出力エンコーディング(デフォルト Shift_JIS)", () => {
  it("shift_jis round-trips through iconv", () => {
    const buf = encodeCsv(SAMPLE, "shift_jis");
    expect(iconv.decode(buf, "shift_jis")).toBe(SAMPLE);
    // Shift_JIS bytes differ from UTF-8 for Japanese text.
    expect(buf.equals(Buffer.from(SAMPLE, "utf8"))).toBe(false);
  });

  it("utf8_bom prepends the BOM", () => {
    const buf = encodeCsv(SAMPLE, "utf8_bom");
    expect(buf.subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]));
    expect(decodeCsvBuffer(buf)).toBe(SAMPLE);
  });

  it("output in any encoding is decodable by the auto-detecting reader", () => {
    for (const enc of ["shift_jis", "utf8", "utf8_bom"] as const) {
      expect(decodeCsvBuffer(encodeCsv(SAMPLE, enc))).toBe(SAMPLE);
    }
  });
});
