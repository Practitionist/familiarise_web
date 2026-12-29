import type { Page } from "@playwright/test";

/** `/dashboard/organization/<id>/settings/sso`, where an owner connects work accounts. */
export function organisationSignInScreen(page: Page) {
  const proof = page.getByRole("dialog", { name: "Prove it’s yours" });
  // The type, name and value of the record it asks for, in that order.
  const asked = proof.getByRole("definition");
  const rows = page.getByRole("main").getByRole("listitem");
  return {
    async open(organisationId: string) {
      await page.goto(`/dashboard/organization/${organisationId}/settings/sso`);
    },
    async addDomain(domain: string) {
      await page.getByRole("button", { name: "Add a domain" }).click();
      const dialog = page.getByRole("dialog", { name: "Add a domain" });
      await dialog.getByLabel("Domain", { exact: true }).fill(domain);
      await dialog.getByRole("button", { name: "Next" }).click();
    },
    /** The TXT record that proves the domain, as the dialog shows it. */
    async askedRecord() {
      return {
        name: (await asked.nth(1).innerText()).trim(),
        value: (await asked.nth(2).innerText()).trim(),
      };
    },
    async checkRecord() {
      await proof.getByRole("button", { name: "Check now" }).click();
    },
    proofDialog: proof,
    async addService(details: {
      domain: string;
      issuer: string;
      clientId: string;
      clientSecret: string;
      discovery: string;
    }) {
      await page.getByRole("button", { name: "Add one", exact: true }).click();
      const dialog = page.getByRole("dialog", {
        name: "Add a sign-in service",
      });
      const fill = (label: string, value: string) =>
        dialog.getByLabel(label).fill(value);
      await fill("Domains it signs in", details.domain);
      await fill("Service address (issuer)", details.issuer);
      await fill("Client ID", details.clientId);
      await fill("Client secret", details.clientSecret);
      await fill("Discovery address", details.discovery);
      await dialog.getByRole("button", { name: "Add it" }).click();
    },
    /** The connected service's row, with where it stands. */
    service: (host: string) => rows.filter({ hasText: host }),
  };
}
