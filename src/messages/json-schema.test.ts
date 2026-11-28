import { readFileSync, readdirSync } from "node:fs";
import addFormatsModule from "ajv-formats";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { Message } from "./index.js";
import {
  type JsonSchema,
  buildMessagesJsonSchema,
  serializeMessagesJsonSchema,
  zodToJsonSchema,
} from "./json-schema.js";

const COMMITTED_PATH = "spec/schemas/messages.schema.json";

describe("JSON Schema export of the message schemas", () => {
  it("matches the committed spec/schemas/messages.schema.json (run `pnpm generate-json-schema`)", () => {
    expect(readFileSync(COMMITTED_PATH, "utf8")).toBe(serializeMessagesJsonSchema());
  });

  it("has one $defs entry per msg_type, each with a distinct const", () => {
    const doc = buildMessagesJsonSchema();
    const defs = doc.$defs as Record<string, JsonSchema>;
    const consts = Object.values(defs).map(
      (d) => ((d.properties as Record<string, JsonSchema>).msg_type as JsonSchema).const,
    );
    expect(consts.sort()).toEqual(
      [
        "enrollment_cancellation",
        "enrollment_confirmation",
        "grade_report",
        "inquiry_request",
        "inquiry_response",
        "protocol_error",
      ].sort(),
    );
    expect(doc.oneOf).toHaveLength(6);
  });

  it("marks the common header fields as required", () => {
    const defs = buildMessagesJsonSchema().$defs as Record<string, JsonSchema>;
    for (const d of Object.values(defs)) {
      expect(d.required).toEqual(
        expect.arrayContaining(["iss", "aud", "iat", "request_id", "msg_type"]),
      );
    }
  });

  it("converts the constructs the message schemas use", () => {
    const s = z.object({
      a: z.string().min(1).max(5),
      b: z.string().uuid().optional(),
      c: z.number().int().nonnegative(),
      d: z.number().min(0).max(100),
      e: z.enum(["x", "y"]),
      f: z.literal("k"),
      g: z.array(z.string().min(1)).default([]),
      h: z.string().email().optional(),
    });
    expect(zodToJsonSchema(s)).toEqual({
      type: "object",
      properties: {
        a: { type: "string", minLength: 1, maxLength: 5 },
        b: {
          type: "string",
          format: "uuid",
          pattern: "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$",
        },
        c: { type: "integer", minimum: 0 },
        d: { type: "number", minimum: 0, maximum: 100 },
        e: { type: "string", enum: ["x", "y"] },
        f: { const: "k" },
        g: { type: "array", items: { type: "string", minLength: 1 }, default: [] },
        h: { type: "string", format: "email" },
      },
      required: ["a", "c", "d", "e", "f"],
    });
  });

  it("throws on a construct it does not handle instead of dropping it", () => {
    expect(() => zodToJsonSchema(z.object({ a: z.string().regex(/x/) }))).toThrow(/unsupported/);
    expect(() => zodToJsonSchema(z.object({ a: z.boolean() }))).toThrow(/unsupported/);
    expect(() => zodToJsonSchema(z.object({ a: z.string().nullable() }))).toThrow(/unsupported/);
    expect(() => zodToJsonSchema(z.object({ a: z.string() }).strict())).toThrow(/unsupported/);
    expect(() => zodToJsonSchema(z.object({ a: z.string() }).passthrough())).toThrow(/unsupported/);
    expect(() => zodToJsonSchema(z.object({ a: z.string() }).catchall(z.string()))).toThrow(
      /unsupported/,
    );
  });
});

// ajv-formats is CommonJS; under NodeNext the callable is on `.default`.
const addFormats = (addFormatsModule as unknown as { default: typeof addFormatsModule }).default;

function compileCommitted() {
  const ajv = new Ajv2020({ strict: true, allErrors: true });
  addFormats(ajv);
  return ajv.compile(JSON.parse(readFileSync(COMMITTED_PATH, "utf8")));
}

const EXAMPLES_DIR = "examples/payloads";
const examplePayloads: [string, Record<string, unknown>][] = readdirSync(EXAMPLES_DIR)
  .filter((n) => n.endsWith(".example.json"))
  .sort()
  .map((n) => [n, JSON.parse(readFileSync(`${EXAMPLES_DIR}/${n}`, "utf8")).payload]);

describe("the committed JSON Schema and the Zod schemas agree", () => {
  const validate = compileCommitted();

  it("finds the example payloads", () => {
    expect(examplePayloads).toHaveLength(5);
  });

  it.each(examplePayloads)("%s is accepted by both", (_name, payload) => {
    expect(Message.safeParse(payload).success).toBe(true);
    expect(validate(payload), JSON.stringify(validate.errors)).toBe(true);
  });

  const grade = examplePayloads.find(([n]) => n === "grade-report.example.json")?.[1] ?? {};
  const { aud: _aud, ...withoutAud } = grade;
  const rejected: [string, Record<string, unknown>][] = [
    ["a missing required header field (aud)", withoutAud],
    ["a score above 100", { ...grade, score: 101 }],
    ["a non-integer iat", { ...grade, iat: 1.5 }],
    ["a negative iat", { ...grade, iat: -1 }],
    ["a request_id that is not a UUID", { ...grade, request_id: "not-a-uuid" }],
    [
      "a request_id with a urn:uuid: prefix",
      { ...grade, request_id: `urn:uuid:${String(grade.request_id)}` },
    ],
    ["an unknown msg_type", { ...grade, msg_type: "grade_reports" }],
    ["an empty target_course_id", { ...grade, target_course_id: "" }],
    [
      "a protocol_error with an unknown error_code",
      { ...grade, msg_type: "protocol_error", error_code: "teapot" },
    ],
  ];

  it.each(rejected)("%s is rejected by both", (_label, payload) => {
    expect(Message.safeParse(payload).success).toBe(false);
    expect(validate(payload)).toBe(false);
  });

  it("accepts an undeclared field in both (Zod drops it, the JSON Schema leaves it open)", () => {
    const payload = { ...grade, extra_field: "x" };
    expect(Message.safeParse(payload).success).toBe(true);
    expect(validate(payload)).toBe(true);
  });
});
