/** The expert's "Write for the blog" page. Client-safe. */
export function blogPageHref(consultantProfileId: string): string {
  return `/dashboard/consultant/${consultantProfileId}/blog`;
}
