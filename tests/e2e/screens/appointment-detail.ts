import type { Page } from "@playwright/test";

/** `/dashboard/consultee/<id>/appointments/<appointmentId>`: one booking. */
export function appointmentDetailScreen(page: Page) {
  return {
    heading: (title: string) =>
      page.getByRole("heading", { level: 1, name: title, exact: true }),
    /** A class's session rows, earliest first. */
    sessions: page.getByRole("listitem").filter({ hasText: /Session \d/ }),
  };
}
