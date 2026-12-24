/** The expert's "Write for the blog" page. Client-safe. */
export function blogPageHref(expertProfileId: string): string {
  return `/dashboard/consultant/${expertProfileId}/blog`;
}
