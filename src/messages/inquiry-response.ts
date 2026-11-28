import { z } from "zod";
import { commonHeaderShape } from "./common.js";

/**
 * Step 4: Host → Home. Sent **asynchronously** after the host's capacity / lottery
 * decision. It is not an HTTP response — it is an independent POST to the home Gateway.
 *
 * No PII flows in either direction at this point: if `not_acceptable` is returned,
 * the workflow ends without ever exposing the student's identifiers.
 */
export const InquiryResponseStatus = z.enum(["acceptable", "not_acceptable"]);
export type InquiryResponseStatus = z.infer<typeof InquiryResponseStatus>;

export const InquiryResponse = z.object({
  ...commonHeaderShape,
  msg_type: z.literal("inquiry_response"),
  status: InquiryResponseStatus,
  /** Optional human-readable detail (especially when `not_acceptable`). */
  reason: z.string().optional(),
});
export type InquiryResponse = z.infer<typeof InquiryResponse>;
