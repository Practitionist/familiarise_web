/**
 * The policy pages' shared layout: every section has an anchor the menu links
 * to, and the certificate is listed only once the audit is signed.
 */
import { render, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";

const audit = vi.hoisted(() => ({ signed: false }));
vi.mock("@/lib/company", async () => ({
  ...(await vi.importActual<typeof import("@/lib/company")>("@/lib/company")),
  isDarkPatternAuditSigned: () => audit.signed,
}));
vi.mock("@/components/marketing/font", () => ({ hanken: { variable: "" } }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
  usePathname: () => "/",
}));

import { policyMenu } from "@/app/(pages)/_policy/policies";
import Footer from "@/components/Footer";
import PrivacyPolicyPage from "@/app/(pages)/privacy/page";

it("links every section from the menu and keeps the processors anchor", () => {
  const { container, getByRole } = render(<PrivacyPolicyPage />);
  const headings = [...container.querySelectorAll("[data-part=text] h2")];
  const menu = within(getByRole("navigation", { name: "On this page" }))
    .getAllByRole("link")
    .map((link) => link.getAttribute("href"));
  expect(headings.length).toBeGreaterThan(2);
  expect(menu).toEqual(headings.map((h) => `#${h.id}`));
  expect(new Set(menu).size).toBe(menu.length);
  expect(container.querySelector("#data-processors")).not.toBeNull();
});

it("folds the sign-up notice ahead of the policy and says which governs", () => {
  const { container } = render(<PrivacyPolicyPage />);
  const short = container.querySelector("details");
  expect(short?.hasAttribute("open")).toBe(false);
  expect(short?.textContent).toContain(
    "The full policy below is what applies.",
  );
  expect(short?.textContent).toContain("How we use your information");
});

it("links the certificate from the menu and the footer only once it is signed", () => {
  const href = "/compliance-certificate";
  const footerLinks = () => {
    const { getByRole, unmount } = render(<Footer />);
    const links = within(getByRole("navigation", { name: "Legal" }))
      .getAllByRole("link")
      .map((link) => link.getAttribute("href"));
    unmount();
    return links;
  };
  audit.signed = false;
  expect(policyMenu().map((p) => p.href)).not.toContain(href);
  expect(footerLinks()).not.toContain(href);
  audit.signed = true;
  expect(policyMenu().map((p) => p.href)).toContain(href);
  expect(footerLinks()).toContain(href);
});
