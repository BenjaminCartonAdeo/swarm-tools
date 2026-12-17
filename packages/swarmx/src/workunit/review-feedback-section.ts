/**
 * Renders the previous review's blocking corrections into the retry prompt.
 *
 * The dispatch gate compares `swarmx_cell_specs.rendered_prompt` byte for byte,
 * so this block must be part of the prompt the retry spec is created with: a
 * retry worker that never sees the corrections resubmits the same code.
 *
 * Issues arrive as stored by the reviewer — bare strings or objects such as
 * `{ file, line, message }`. They are reproduced verbatim: strings as-is,
 * objects through their JSON serialization, so nothing the reviewer wrote is
 * paraphrased away.
 */
import type { ReviewFeedback } from "./review-feedback.js";

/** Heading the retry prompt starts with when feedback exists. */
export const REVIEW_FEEDBACK_HEADING = "## Review feedback (previous attempt)";

/** What the retry worker owes the reviewer before resubmitting. */
const REVIEW_FEEDBACK_INSTRUCTION =
  "The reviewer returned these blocking corrections. Address each one, or reject it explicitly with a reason, before you resubmit — the reviewer will re-read this same list.";

function issueText(issue: unknown): string {
  if (typeof issue === "string") return issue;
  return JSON.stringify(issue) ?? String(issue);
}

/**
 * Renders the feedback block for a retry prompt.
 *
 * @param feedback - the normalised review feedback of the failed attempt.
 * @returns `""` when there is no issue to carry; otherwise a markdown block
 *   starting with {@link REVIEW_FEEDBACK_HEADING}, followed by the resubmit
 *   instruction and one `- ${index + 1}. ${text}` line per issue. When the
 *   status bound dropped issues (`dropped_count > 0`), a trailing notice
 *   says how many were omitted instead of hiding the loss.
 */
export function renderReviewFeedbackSection(
  feedback: Pick<ReviewFeedback, "verdict" | "issues" | "dropped_count"> & {
    issues: readonly unknown[];
  },
): string {
  if (feedback.issues.length === 0) return "";
  const lines = [REVIEW_FEEDBACK_HEADING, "", REVIEW_FEEDBACK_INSTRUCTION, ""];
  feedback.issues.forEach((issue, index) => {
    lines.push(`- ${index + 1}. ${issueText(issue)}`);
  });
  const dropped = feedback.dropped_count ?? 0;
  if (dropped > 0) lines.push("", `${dropped} issue(s) omitted`);
  return lines.join("\n");
}
