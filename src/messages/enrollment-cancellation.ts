import { z } from "zod";
import { commonHeaderShape } from "./common.js";

/**
 * Auxiliary: Home → Host (or Host → Home). Sent when a confirmed enrollment is
 * withdrawn before the course period completes (e.g., student drops out).
 */
export const EnrollmentCancellation = z.object({
  ...commonHeaderShape,
  msg_type: z.literal("enrollment_cancellation"),
  /** Human-readable reason. */
  reason: z.string().min(1),
});
export type EnrollmentCancellation = z.infer<typeof EnrollmentCancellation>;
