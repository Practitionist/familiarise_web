/**
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";

const mockAudit = vi.hoisted(() => ({
  signatoryName: "",
  signatoryDesignation: "",
  signedOn: "",
  periodFrom: "",
  periodTo: "",
  nextDueOn: "",
  outcomeSummary: "",
}));

vi.mock("@/lib/company", async () => ({
  ...(await vi.importActual<typeof import("@/lib/company")>("@/lib/company")),
  get DARK_PATTERN_AUDIT() {
    return mockAudit;
  },
}));
vi.mock("@/components/marketing/font", () => ({ hanken: { variable: "" } }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
}));

import { isDarkPatternAuditSigned } from "@/lib/company";
import ComplianceCertificatePage from "@/app/(pages)/compliance-certificate/page";
import HowWeRankPage from "@/app/(pages)/how-we-rank/page";

beforeEach(() => {
  Object.assign(mockAudit, {
    signatoryName: "",
    signatoryDesignation: "",
    signedOn: "",
    periodFrom: "",
    periodTo: "",
    nextDueOn: "",
    outcomeSummary: "",
  });
});

describe("the certificate gate", () => {
  it("needs the signatory, the date and every audit detail", () => {
    const signed = {
      ...mockAudit,
      signatoryName: "A",
      signatoryDesignation: "Director",
      signedOn: "2026-12-20",
      periodFrom: "2026-01-01",
      periodTo: "2026-12-01",
      nextDueOn: "2027-12-20",
      outcomeSummary: "Done.",
    };
    expect(isDarkPatternAuditSigned(signed)).toBe(true);
    for (const field of Object.keys(signed) as (keyof typeof signed)[])
      expect(isDarkPatternAuditSigned({ ...signed, [field]: " " })).toBe(false);
    expect(
      isDarkPatternAuditSigned({ ...signed, signedOn: "31 December" }),
    ).toBe(false);
  });

  it("is not found while the audit is unsigned", () => {
    expect(() => ComplianceCertificatePage()).toThrow("NEXT_NOT_FOUND");
  });

  it("names the signatory, dates and the ranking and grievance links once signed", () => {
    Object.assign(mockAudit, {
      signatoryName: "Asha Rao",
      signatoryDesignation: "Director",
      signedOn: "2026-12-20",
      periodFrom: "2026-11-01",
      periodTo: "2026-12-15",
      nextDueOn: "2027-12-20",
      outcomeSummary: "Eleven findings fixed; two open.",
    });
    const { container } = render(<ComplianceCertificatePage />);
    expect(screen.getByText(/Asha Rao, Director/)).toBeTruthy();
    expect(screen.getAllByText(/20 December 2026/).length).toBeGreaterThan(0);
    expect(screen.getByText(/20 December 2027/)).toBeTruthy();
    expect(screen.getByText(/free from them/)).toBeTruthy();
    expect(screen.getByText("Eleven findings fixed; two open.")).toBeTruthy();
    // The certificate's own text, apart from the menu of policies beside it.
    const hrefs = [...container.querySelectorAll("[data-part=text] a")].map(
      (link) => link.getAttribute("href"),
    );
    expect(hrefs).toEqual(
      expect.arrayContaining(["/how-we-rank", "/grievance"]),
    );
  });
});

describe("how we rank", () => {
  it("states every sort and that placement is never paid for", () => {
    render(<HowWeRankPage />);
    for (const label of [
      "Recommended:",
      "Highest Rating:",
      "Recently reviewed:",
      "Most Reviews:",
      "Most active:",
      "Newest:",
      "Most people:",
    ]) {
      expect(screen.getAllByText(label).length).toBeGreaterThan(0);
    }
    expect(
      screen.getByText(/We do not accept payment for placement/),
    ).toBeTruthy();
    expect(screen.getByText("Sponsored")).toBeTruthy();
  });
});
