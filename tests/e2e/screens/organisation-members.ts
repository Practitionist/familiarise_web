import { expect, type Page } from "@playwright/test";

/** `/dashboard/organization/<id>/members?tab=invitations`, where people are invited. */
export function organisationMembersScreen(page: Page) {
  const dialog = page.getByRole("dialog", { name: "Invite people" });
  return {
    async openInvitations(organisationId: string) {
      await page.goto(
        `/dashboard/organization/${organisationId}/members?tab=invitations`,
      );
    },
    /** Sends the dialog's own choice of role: a member who takes part as a learner. */
    async inviteLearner(email: string) {
      await page.getByRole("button", { name: "Invite people" }).click();
      await dialog.getByLabel("Email addresses").fill(email);
      await expect(dialog.getByLabel("Takes part as")).toContainText("Learns");
      await dialog.getByRole("button", { name: "Send invitation" }).click();
    },
    dialog,
    invitation: (email: string) =>
      page.getByRole("listitem").filter({ hasText: email }),
  };
}
