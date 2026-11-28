import { z } from "zod";
import { commonHeaderShape } from "./common.js";

/**
 * Step 5: Home → Host. Confirms the student's intention to enroll, after
 * `acceptable` was returned (the pilot skips the inquiry phase, so this is
 * the first message of a workflow there).
 *
 * Spec v2: **by default no student name crosses the wire** — the only
 * per-student datum is `student_shared_id`, the agreement-defined shared
 * identifier (ePPN for the current agreement). The host LMS account's
 * display name is populated at federation login from the IdP, not from
 * this message. Agreements that DO require name sharing can opt in via
 * `GatewayConfig.send_student_name`, which adds the optional
 * `student_display_name` field.
 *
 * `target_course_id` / `target_term` are also the correlation-key
 * components (with `student_shared_id`); the duplicate-enrollment check
 * and the sending-side correlation of grades and cancellations use them.
 */
export const EnrollmentConfirmation = z.object({
  ...commonHeaderShape,
  msg_type: z.literal("enrollment_confirmation"),
  /**
   * Agreement-defined shared student identifier (§4 of spec v2). Which
   * attribute it carries (ePPN / ePTID / pairwise-id…) and its degree of
   * pseudonymity are decided per agreement; the current agreement uses
   * ePPN (e.g. `u24k0001@univ-a.example`).
   */
  student_shared_id: z.string().min(1),
  /** Optional contact email (only when the agreement requires it). */
  student_email: z.string().email().optional(),
  /**
   * Optional display name, e.g. "鈴木 太郎"(姓 名)。sent only when the
   * sending Gateway sets `send_student_name: true`(協定で氏名連携を合意
   * した場合のみ)。Receivers treat it as display data — it is never part
   * of the correlation key.
   */
  student_display_name: z.string().min(1).optional(),
  /**
   * Course identifier at the host institution — the host LMS course
   * identifier verbatim (Moodle course short name); the home Gateway maps
   * its own vocabulary to this via the course map, the host re-maps
   * nothing.
   */
  target_course_id: z.string().min(1),
  /** Target term, e.g. "2026-fall". Derived from the course map. */
  target_term: z.string().min(1),
});
export type EnrollmentConfirmation = z.infer<typeof EnrollmentConfirmation>;
