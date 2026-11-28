import { z } from "zod";
import { commonHeaderShape } from "./common.js";

/**
 * Step 3: Home → Host. Asks whether a student is acceptable for a target course.
 *
 * Data minimization: this message MUST NOT contain student-identifying information.
 * The student's pseudonym (ePTID) is first disclosed in `enrollment_confirmation`,
 * after the host has signaled `acceptable`.
 */
export const InquiryRequest = z.object({
  ...commonHeaderShape,
  msg_type: z.literal("inquiry_request"),
  /** Course identifier at the host institution (from its syllabus). */
  target_course_id: z.string().min(1),
  /** Target term, e.g. "2026-fall". */
  target_term: z.string().min(1),
  /**
   * Course identifiers at the **home institution** that the applicant has
   * already completed and that the home institution offers as evidence of
   * satisfying the host's prerequisites for `target_course_id`.
   *
   * Home reports facts (its own course IDs); the host institution applies
   * the inter-institutional agreement's equivalence table to decide whether
   * these completions actually satisfy its prerequisites. An empty array
   * means "the applicant has no prior completions to report" — the host
   * may still accept (e.g., for courses with no prerequisites).
   *
   * IDs are home-vocabulary by convention (e.g., `MATH-101`), not host
   * vocabulary. Grades and term-of-completion are intentionally NOT
   * included here to preserve the inquiry-phase data-minimization
   * principle.
   */
  prerequisites_completed: z.array(z.string().min(1)).default([]),
});
export type InquiryRequest = z.infer<typeof InquiryRequest>;
