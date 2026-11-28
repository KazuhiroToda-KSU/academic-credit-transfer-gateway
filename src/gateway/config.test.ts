import { describe, expect, it } from "vitest";
import { CourseMap, GatewayConfig, OfferedCourses, normalizeSharedId } from "./config.js";

describe("normalizeSharedId — 識別子規約のドメイン正規化", () => {
  const MAP = { "mail.univ-a.example": "univ-a.example" };

  it("maps a listed domain to the canonical agreement domain", () => {
    expect(normalizeSharedId("u24k0001@mail.univ-a.example", MAP)).toBe("u24k0001@univ-a.example");
  });

  it("passes through unmapped domains unchanged", () => {
    expect(normalizeSharedId("u24k0001@univ-a.example", MAP)).toBe("u24k0001@univ-a.example");
  });

  it("passes through values without an @", () => {
    expect(normalizeSharedId("u24k0001", MAP)).toBe("u24k0001");
  });
});

describe("spec v2 config schemas", () => {
  it("parses a course map entry with defaults", () => {
    const parsed = CourseMap.parse([
      {
        course_key: "CX-101",
        course1: "データ活用入門",
        provider_iss: "https://univ-b.example",
        term: "2026",
      },
    ]);
    expect(parsed[0]?.course_code).toBe("");
    expect(parsed[0]?.term_code).toBe("");
  });

  it("parses offered courses", () => {
    const parsed = OfferedCourses.parse([{ course1: "地域連携演習", term: "2026" }]);
    expect(parsed).toHaveLength(1);
  });

  it("csv_output_encoding defaults to shift_jis", () => {
    const cfg = GatewayConfig.parse({
      iss: "https://univ-a.example",
      private_key_path: "k.json",
      agreement_list_path: "a.json",
      audit_trail_path: "audit.jsonl",
    });
    expect(cfg.csv_output_encoding).toBe("shift_jis");
    expect(cfg.domain_normalization).toEqual({});
  });
});
