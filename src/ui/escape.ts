/**
 * Minimal HTML escape helper. We render pages from template literals
 * (intentionally no template engine), so every dynamic value goes through
 * this function before reaching the response body.
 */
export function escapeHtml(s: unknown): string {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Convenience alias for inline use in template literals. */
export const e = escapeHtml;
