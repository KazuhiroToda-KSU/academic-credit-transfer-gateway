#!/usr/bin/env tsx
/**
 * Write the JSON Schema export of the message schemas.
 *
 * Usage:
 *   pnpm generate-json-schema
 *
 * Output: spec/schemas/messages.schema.json. The Zod schemas in
 * src/messages/*.ts are the source of truth; run this after changing them.
 * `src/messages/json-schema.test.ts` fails while the committed file differs
 * from what this command writes.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { serializeMessagesJsonSchema } from "../messages/json-schema.js";

export const MESSAGES_JSON_SCHEMA_PATH = "spec/schemas/messages.schema.json";

async function main(): Promise<void> {
  await mkdir(dirname(MESSAGES_JSON_SCHEMA_PATH), { recursive: true });
  await writeFile(MESSAGES_JSON_SCHEMA_PATH, serializeMessagesJsonSchema(), "utf8");
  console.log(`wrote ${MESSAGES_JSON_SCHEMA_PATH}`);
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
