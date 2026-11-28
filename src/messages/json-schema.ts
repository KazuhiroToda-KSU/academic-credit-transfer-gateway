import type { ZodTypeAny } from "zod";
import { EnrollmentCancellation } from "./enrollment-cancellation.js";
import { EnrollmentConfirmation } from "./enrollment-confirmation.js";
import { GradeReport } from "./grade-report.js";
import { InquiryRequest } from "./inquiry-request.js";
import { InquiryResponse } from "./inquiry-response.js";
import { ProtocolError } from "./protocol-error.js";

/**
 * JSON Schema (draft 2020-12) export of the Layer 2 message schemas.
 *
 * The Zod schemas in this directory are the source of truth. This module
 * converts them so that an implementation in another language can check
 * message payloads without reading TypeScript. The output is committed as
 * `spec/schemas/messages.schema.json`; `pnpm generate-json-schema` rewrites
 * it, and `json-schema.test.ts` fails when the committed file is stale.
 *
 * The converter handles only the Zod constructs the message schemas use and
 * throws on anything else, so a new construct cannot be dropped silently.
 *
 * Differences from the Zod schemas:
 * - `additionalProperties` is left open. Zod's default object parsing drops
 *   undeclared fields instead of rejecting them (spec/messages.md), and an
 *   open JSON Schema object accepts the same payloads.
 * - The `email` and `uuid` checks become the JSON Schema `format` keywords.
 *   A validator may treat `format` as an annotation only, and its patterns
 *   are not identical to Zod's. The `uuid` check therefore also carries a
 *   `pattern` equal to Zod's (Ajv's `uuid` format alone also accepts a
 *   `urn:uuid:` prefix, which Zod rejects).
 */

export type JsonSchema = { [key: string]: unknown };

const MESSAGE_SCHEMAS = {
  InquiryRequest,
  InquiryResponse,
  EnrollmentConfirmation,
  GradeReport,
  EnrollmentCancellation,
  ProtocolError,
} as const;

interface ZodCheck {
  kind: string;
  value?: number;
  inclusive?: boolean;
}

// Zod v3 exposes the definition of a schema on `_def`; `typeName` names the
// construct. The fields read below are the ones Zod 3 documents for each.
type ZodDef = {
  typeName: string;
  checks?: ZodCheck[];
  values?: readonly string[];
  value?: unknown;
  innerType?: ZodTypeAny;
  defaultValue?: () => unknown;
  type?: ZodTypeAny;
  shape?: () => Record<string, ZodTypeAny>;
  options?: ZodTypeAny[] | Map<unknown, ZodTypeAny>;
  unknownKeys?: string;
  catchall?: ZodTypeAny;
  minLength?: { value: number } | null;
  maxLength?: { value: number } | null;
  exactLength?: { value: number } | null;
};

function defOf(schema: ZodTypeAny): ZodDef {
  return (schema as unknown as { _def: ZodDef })._def;
}

function unsupported(what: string): never {
  throw new Error(`json-schema: unsupported Zod construct: ${what}`);
}

// Zod 3's uuid check, written without its `\b`s (each one sits between a hex
// digit and "-", where it always holds) and without the `i` flag (both cases
// are listed), so that validators in other languages read it the same way.
const UUID_PATTERN =
  "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$";

function stringSchema(def: ZodDef): JsonSchema {
  const out: JsonSchema = { type: "string" };
  for (const c of def.checks ?? []) {
    if (c.kind === "min") out.minLength = c.value;
    else if (c.kind === "max") out.maxLength = c.value;
    else if (c.kind === "email") out.format = "email";
    else if (c.kind === "uuid") {
      out.format = "uuid";
      out.pattern = UUID_PATTERN;
    } else unsupported(`string check "${c.kind}"`);
  }
  return out;
}

function numberSchema(def: ZodDef): JsonSchema {
  const out: JsonSchema = { type: "number" };
  for (const c of def.checks ?? []) {
    if (c.kind === "int") out.type = "integer";
    else if (c.kind === "min") out[c.inclusive ? "minimum" : "exclusiveMinimum"] = c.value;
    else if (c.kind === "max") out[c.inclusive ? "maximum" : "exclusiveMaximum"] = c.value;
    else unsupported(`number check "${c.kind}"`);
  }
  return out;
}

function objectSchema(def: ZodDef): JsonSchema {
  const shape = def.shape?.() ?? unsupported("object without shape");
  // Only Zod's default object parsing (undeclared fields dropped) matches the
  // open object emitted below; .strict(), .passthrough() and .catchall() do not.
  if (def.unknownKeys !== "strip") unsupported(`object with unknownKeys "${def.unknownKeys}"`);
  if (def.catchall && defOf(def.catchall).typeName !== "ZodNever") unsupported("object catchall");
  const properties: Record<string, JsonSchema> = {};
  const required: string[] = [];
  for (const [key, field] of Object.entries(shape)) {
    const fieldDef = defOf(field);
    properties[key] = convert(field);
    if (fieldDef.typeName !== "ZodOptional" && fieldDef.typeName !== "ZodDefault") {
      required.push(key);
    }
  }
  return { type: "object", properties, required };
}

function convert(schema: ZodTypeAny): JsonSchema {
  const def = defOf(schema);
  switch (def.typeName) {
    case "ZodString":
      return stringSchema(def);
    case "ZodNumber":
      return numberSchema(def);
    case "ZodLiteral":
      return { const: def.value };
    case "ZodEnum":
      return { type: "string", enum: [...(def.values ?? [])] };
    case "ZodOptional":
      return convert(def.innerType ?? unsupported("optional without inner type"));
    case "ZodDefault":
      return {
        ...convert(def.innerType ?? unsupported("default without inner type")),
        default: def.defaultValue?.(),
      };
    case "ZodArray": {
      const out: JsonSchema = {
        type: "array",
        items: convert(def.type ?? unsupported("array without item type")),
      };
      if (def.minLength) out.minItems = def.minLength.value;
      if (def.maxLength) out.maxItems = def.maxLength.value;
      if (def.exactLength) unsupported("array exact length");
      return out;
    }
    case "ZodObject":
      return objectSchema(def);
    default:
      return unsupported(def.typeName);
  }
}

/** Converts one message schema (or any schema built from the supported constructs). */
export function zodToJsonSchema(schema: ZodTypeAny): JsonSchema {
  return convert(schema);
}

/**
 * The document written to `spec/schemas/messages.schema.json`: one `$defs`
 * entry per message type, and a top-level `oneOf` that accepts any message.
 * `msg_type` is a `const` in every entry, so at most one entry matches.
 */
export function buildMessagesJsonSchema(): JsonSchema {
  const $defs: Record<string, JsonSchema> = {};
  for (const [name, schema] of Object.entries(MESSAGE_SCHEMAS)) {
    $defs[name] = zodToJsonSchema(schema);
  }
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    title: "Layer 2 message payload",
    description:
      "Generated from the Zod schemas in src/messages/*.ts by `pnpm generate-json-schema`. " +
      "The Zod schemas are the source of truth; see spec/messages.md.",
    oneOf: Object.keys(MESSAGE_SCHEMAS).map((name) => ({ $ref: `#/$defs/${name}` })),
    $defs,
  };
}

/** Serialized form, as committed (2-space indent, trailing newline). */
export function serializeMessagesJsonSchema(): string {
  return `${JSON.stringify(buildMessagesJsonSchema(), null, 2)}\n`;
}
