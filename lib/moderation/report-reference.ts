/**
 * Deterministic human-readable moderation report reference token, taken from
 * the random end of the UUIDv7 id: its first characters are only the time.
 */
export function formatReportReference(reportId: string): string {
  return `RPT-${reportId.replace(/-/g, "").slice(-8).toUpperCase()}`;
}
