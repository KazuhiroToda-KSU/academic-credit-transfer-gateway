/**
 * Format a Unix-epoch second timestamp as a JST (Asia/Tokyo) wall-clock
 * string, regardless of the host process's local timezone.
 *
 * Output:  `YYYY-MM-DD HH:mm:ss JST`
 *
 * We compute the JST offset manually instead of relying on
 * `toLocaleString("ja-JP", { timeZone })` because the latter silently
 * falls back to UTC when full ICU data is unavailable in the running Node
 * build, which would surface as a confusing 9-hour offset on the dashboard.
 */
export function formatJst(unixSeconds: number): string {
  // JST = UTC + 9h
  const d = new Date((unixSeconds + 9 * 3600) * 1000);
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  const HH = String(d.getUTCHours()).padStart(2, "0");
  const MM = String(d.getUTCMinutes()).padStart(2, "0");
  const SS = String(d.getUTCSeconds()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd} ${HH}:${MM}:${SS} JST`;
}
