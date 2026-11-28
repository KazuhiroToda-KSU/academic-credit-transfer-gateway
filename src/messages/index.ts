import { z } from "zod";
import { EnrollmentCancellation } from "./enrollment-cancellation.js";
import { EnrollmentConfirmation } from "./enrollment-confirmation.js";
import { GradeReport } from "./grade-report.js";
import { InquiryRequest } from "./inquiry-request.js";
import { InquiryResponse } from "./inquiry-response.js";
import { ProtocolError } from "./protocol-error.js";

export * from "./common.js";
export * from "./enrollment-cancellation.js";
export * from "./enrollment-confirmation.js";
export * from "./grade-report.js";
export * from "./inquiry-request.js";
export * from "./inquiry-response.js";
export * from "./protocol-error.js";

/**
 * Discriminated union of every Layer 2 message. Use {@link Message.parse} on a
 * decoded JWS payload to validate and narrow to the correct message type.
 */
export const Message = z.discriminatedUnion("msg_type", [
  InquiryRequest,
  InquiryResponse,
  EnrollmentConfirmation,
  GradeReport,
  EnrollmentCancellation,
  ProtocolError,
]);
export type Message = z.infer<typeof Message>;
