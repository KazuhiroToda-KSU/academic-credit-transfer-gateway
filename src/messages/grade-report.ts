import { z } from "zod";
import { commonHeaderShape } from "./common.js";

/**
 * Step 8: Host → Home. Reports the final raw score after the course period.
 *
 * Spec v2 — 素点主義: the message carries the raw score ONLY. Pass/fail,
 * letter-grade conversion and credit recognition are the home institution's
 * responsibility, driven by the agreement's conversion rules; per-course
 * credit counts live in the agreement's course master, not on the wire.
 * There is deliberately no evaluation-date field either — the source
 * export has none, and a hand-entered date would put an ambiguous value
 * under the signature; the signing time (`iat`) records when the host
 * attested the score.
 *
 * The signed grade_report is the provenance evidence that a future Credit
 * VC (issued by the home institution) can reference for long-term
 * verification.
 */
export const GradeReport = z.object({
  ...commonHeaderShape,
  msg_type: z.literal("grade_report"),
  /**
   * 素点 (raw score) on a 0–100 scale, awarded by the host institution
   * as the result of its own evaluation. Decimals are allowed (e.g., 87.5).
   */
  score: z.number().min(0).max(100),
  /**
   * Agreement-defined shared student identifier (recommended). Makes the
   * grade self-describing and doubles the `request_id` correlation for
   * robustness.
   */
  student_shared_id: z.string().min(1).optional(),
  /**
   * Correlation-key components (with `student_shared_id`). The course is
   * the host LMS course identifier verbatim (course1); the term derives
   * from the course. Required in v2.
   */
  target_course_id: z.string().min(1),
  target_term: z.string().min(1),
  // ---- Optional carry-along (原則3: carried, not interpreted) ----
  /** Open Badges badge name, when the host issues an OB alongside. */
  badge_name: z.string().optional(),
  /** Free-text instructor feedback. */
  feedback: z.string().optional(),
  /** Implementation-defined hash field carried from the host CSV. */
  hash: z.string().optional(),
});
export type GradeReport = z.infer<typeof GradeReport>;
