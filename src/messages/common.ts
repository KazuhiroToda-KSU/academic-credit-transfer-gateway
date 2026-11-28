import { z } from "zod";

/**
 * The fixed set of Layer 2 message types.
 *
 * - 4 core messages drive the workflow (inquiry → response → enrollment → grade).
 * - 2 auxiliary messages (cancellation, error) handle exceptional flows.
 */
export const MessageType = z.enum([
  "inquiry_request",
  "inquiry_response",
  "enrollment_confirmation",
  "grade_report",
  "enrollment_cancellation",
  "protocol_error",
]);
export type MessageType = z.infer<typeof MessageType>;

/**
 * Common header fields present in every Layer 2 message.
 *
 * The signature scope is limited to attribution: "this institution sent this content
 * at this time." Payload correctness (e.g., grade accuracy) is the institution's
 * responsibility, governed by the inter-institutional agreement, not the protocol.
 */
export const commonHeaderShape = {
  /** Sender institution identifier (e.g., domain or DID). */
  iss: z.string().min(1),
  /**
   * Recipient institution identifier (spec v2). The sender derives it from
   * its course map (the offering institution of the course); the receiver
   * MUST verify it matches its own `iss` before accepting — this closes the
   * forward-to-a-third-institution gap that transport-level mTLS alone
   * leaves open.
   */
  aud: z.string().min(1),
  /** Signing time, Unix epoch seconds (RFC 7519 `iat`). */
  iat: z.number().int().nonnegative(),
  /** Workflow correlation ID: one student × one course. */
  request_id: z.string().uuid(),
  /** Discriminator for the union of message payloads. */
  msg_type: MessageType,
} as const;

export const CommonHeader = z.object(commonHeaderShape);
export type CommonHeader = z.infer<typeof CommonHeader>;
