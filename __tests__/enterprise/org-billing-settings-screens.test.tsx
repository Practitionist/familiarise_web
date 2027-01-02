/**
 * @vitest-environment jsdom
 */

/**
 * What the Billing and Settings controls send, read by the routes' own rules,
 * and what each says when the server refuses.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/lib/auth-client", () => ({ useSession: () => ({ data: null }) }));

import { AskUsDialog } from "@/components/dashboard/shared/support/AskUsDialog";
import { billingTabs } from "@/app/dashboard/organization/[orgId]/billing/BillingPageClient";
import { changedFields } from "@/app/dashboard/organization/[orgId]/purchase-orders/PurchaseOrderForm";
import { ChangePayDialog } from "@/app/dashboard/organization/[orgId]/settings/ChangePayDialog";
import { changedProfile } from "@/app/dashboard/organization/[orgId]/settings/ProfilePanel";
import { stepsProblem } from "@/app/dashboard/organization/[orgId]/settings/RulesPanel";
import { serviceName } from "@/app/dashboard/organization/[orgId]/settings/SignInPanel";
import {
  CHOICES,
  chosenEvents,
} from "@/app/dashboard/organization/[orgId]/settings/WebhooksPanel";
import { taxChanges } from "@/app/dashboard/organization/[orgId]/settings/TaxPanel";
import {
  mergedSettingsKey,
  orgSettingsSectionsFor,
} from "@/lib/dashboard/org-settings-sections";
import { SupportIssueTypeEnum } from "@/schemas/enums";
import { OUTBOUND_WEBHOOK_EVENTS } from "@/lib/enterprise/outbound-webhooks/event-types";

const ORG = "0198c9a0-0000-7000-8000-000000000001";
const reply = (status: number, body: unknown) =>
  Promise.resolve(
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    }),
  );

let patchAnswer: () => Promise<Response>;
let options: { to: string; blockers: unknown[] }[];
const sent: unknown[] = [];

beforeEach(() => {
  sent.length = 0;
  patchAnswer = () => reply(200, {});
  window.matchMedia = vi.fn().mockImplementation(function (query: string) {
    return {
      matches: false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
  });
  global.fetch = vi.fn((_url: string, init?: RequestInit) => {
    if (init?.method === "PATCH") {
      sent.push(JSON.parse(String(init.body)));
      return patchAnswer();
    }
    return reply(200, { fundingSource: "INVOICE", options });
  }) as unknown as typeof fetch;
});

const show = (node: ReactNode) =>
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      {node}
    </QueryClientProvider>,
  );

describe("changing how the organisation pays", () => {
  const onAskUs = vi.fn();
  const onClose = vi.fn();
  const open = () =>
    show(<ChangePayDialog orgId="org-1" onAskUs={onAskUs} onClose={onClose} />);
  beforeEach(() => {
    onAskUs.mockReset();
    onClose.mockReset();
  });

  it("lists what is open with a link to each, and offers only Close", async () => {
    options = [
      {
        to: "WALLET",
        blockers: [
          { code: "INVOICE_UNPAID", count: 1, amountPaise: 118_000 },
          { code: "CHARGES_NOT_INVOICED", count: 2, amountPaise: 50_000 },
        ],
      },
    ];
    open();
    const list = await screen.findByRole("region", { name: "Still open" });
    expect(list.textContent).toContain("₹1,180");
    expect(within(list).getAllByRole("link")[0]).toHaveAttribute(
      "href",
      "/dashboard/organization/org-1/billing?tab=invoices",
    );
    expect(screen.queryByRole("button", { name: "Change it" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Ask us" }));
    expect(onAskUs).toHaveBeenCalledWith("blocked");
  });

  it("never offers monthly invoice, and sends the way it showed with the change", async () => {
    options = [
      { to: "WALLET", blockers: [] },
      { to: "PERSONAL", blockers: [] },
    ];
    open();
    await screen.findByRole("radio", { name: /Prepaid wallet/ });
    fireEvent.click(screen.getByRole("button", { name: "Change it" }));
    expect(screen.queryByRole("radio", { name: /Monthly invoice/ })).toBeNull();
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(sent).toEqual([
      { fundingSource: "WALLET", currentFundingSource: "INVOICE" },
    ]);
  });

  it("shows what opened meanwhile when the server refuses the change", async () => {
    options = [{ to: "WALLET", blockers: [] }];
    patchAnswer = () =>
      reply(409, {
        error: "FUNDING_SWITCH_BLOCKED",
        code: "FUNDING_SWITCH_BLOCKED",
        blockers: [
          { code: "CHARGES_NOT_INVOICED", count: 1, amountPaise: 25_000 },
        ],
      });
    open();
    await screen.findByRole("radio", { name: /Prepaid wallet/ });
    fireEvent.click(screen.getByRole("button", { name: "Change it" }));
    const list = await screen.findByRole("region", { name: "Still open" });
    expect(list.textContent).toContain("₹250");
    expect(document.body.textContent).not.toContain("FUNDING_SWITCH");
    expect(onClose).not.toHaveBeenCalled();
  });
});

it("“Ask us” sends a billing case the support route reads, owned by the organisation", async () => {
  const cases: unknown[] = [];
  global.fetch = vi.fn((_url: string, init?: RequestInit) => {
    cases.push(JSON.parse(String(init?.body)));
    return reply(200, { data: { id: ORG, referenceNumber: "SUP-1" } });
  }) as unknown as typeof fetch;
  const onClose = vi.fn();
  show(
    <AskUsDialog
      title="Ask us for monthly invoices"
      description="We set it up."
      subject="Acme would like to pay by monthly invoice"
      about={{ organizationId: ORG }}
      fields={[{ key: "spend", label: "How much a month?", short: true }]}
      onClose={onClose}
    />,
  );
  expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
  fireEvent.change(screen.getByLabelText("How much a month?"), {
    target: { value: "₹1,50,000" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  await waitFor(() => expect(onClose).toHaveBeenCalled());
  expect(cases[0]).toMatchObject({
    issueType: SupportIssueTypeEnum.enum.BILLING_QUESTION,
    clientIntakeId: expect.stringMatching(/^[0-9a-f-]{36}$/),
    ownershipScope: "ORG_BILLING",
    organizationId: ORG,
    description: "How much a month?\n₹1,50,000",
  });
});

describe("the tabs of Billing", () => {
  const all = () => true;
  it.each([
    ["INVOICE", false, ["invoices", "usage"]],
    ["WALLET", false, ["wallet", "invoices"]],
    ["PERSONAL", true, ["member-spend", "invoices"]],
    ["LICENSE", false, ["licence", "invoices"]],
    // Members paid by card before the organisation changed: it still owes them.
    ["WALLET", true, ["wallet", "invoices", "member-spend"]],
  ] as const)("start with how %s pays", (fundingSource, memberPaid, first) => {
    expect(
      billingTabs({ fundingSource, memberPaid }, null, all)
        .map((t) => t.value)
        .slice(0, first.length),
    ).toEqual(first);
  });
});

it("a purchase order's edit sends only what was typed over, never the amount left it was read with", () => {
  const po = {
    id: "po-1",
    poNumber: "PO-1",
    poDate: "2026-09-01T00:00:00.000Z",
    validUntil: null,
    totalAmountPaise: 100_000,
    remainingAmountPaise: 60_000,
    status: "ACTIVE" as const,
    uploadedDocUrl: null,
    _count: { invoices: 1, contracts: 0 },
  };
  const typed = {
    number: "PO-1",
    total: "1000",
    left: "600",
    dated: "2026-09-01",
    until: "2027-03-31",
    link: "",
  };
  expect(changedFields(typed, po)).toEqual({ validUntil: "2027-03-31" });
});

it("a profile save sends the changed fields and clears an emptied one", () => {
  const was = {
    name: "Acme",
    slug: "acme",
    description: "Old",
    directoryType: "none",
    sizeBucket: "SMALL_1_50",
    industry: "",
    website: "",
    supportContactEmail: "",
    escalationContactEmail: "",
  };
  expect(
    changedProfile({ ...was, description: " ", sizeBucket: "none" }, was),
  ).toEqual({ description: null, sizeBucket: null });
});

describe("tax details", () => {
  const was = {
    line1: "14 Hill Road",
    line2: "",
    city: "Ooty",
    region: "",
    postalCode: "643001",
    countryCode: "IN",
    gstStateCode: "33",
    gstRegStatus: "UNREGISTERED" as const,
    gstin: "",
    pan: "",
    msmeStatus: "NONE" as const,
    msmeAgreement: false,
  };
  it("sends no address when only a tax field moved", () => {
    expect(taxChanges({ ...was, msmeStatus: "MICRO" }, was)).toEqual({
      fields: { msmeStatus: "MICRO" },
    });
  });
  it("sends the whole address with a new state while the organisation is suspended, and only then", () => {
    const moved = { ...was, gstStateCode: "29" };
    expect(taxChanges(moved, was)).toEqual({ fields: { gstStateCode: "29" } });
    expect(taxChanges(moved, was, true)).toEqual({
      fields: {
        registeredAddressLine1: "14 Hill Road",
        registeredAddressLine2: null,
        registeredCity: "Ooty",
        registeredRegion: null,
        registeredPostalCode: "643001",
        registeredCountryCode: "IN",
        gstStateCode: "29",
      },
    });
  });
  it("asks for the state again when the GSTIN that set it is removed", () => {
    expect(
      taxChanges(
        { ...was, gstin: "", gstStateCode: "" },
        { ...was, gstin: "33AAACN1234A1Z5", gstStateCode: "" },
      ),
    ).toEqual({ problem: "Choose your state for GST." });
  });
  it("refuses a PAN and a GSTIN it can see are wrong", () => {
    expect(taxChanges({ ...was, pan: "12345" }, was)).toHaveProperty("problem");
    expect(taxChanges({ ...was, gstin: "33AAA" }, was)).toHaveProperty(
      "problem",
    );
  });
});

describe("what a connected system is told", () => {
  it("covers every event the server sends, once", () => {
    expect(
      CHOICES.flatMap((c) => c.events).sort((a, b) => (a < b ? -1 : 1)),
    ).toEqual([...OUTBOUND_WEBHOOK_EVENTS].sort((a, b) => (a < b ? -1 : 1)));
  });
  it("keeps half a pair as it was stored when that choice isn't touched", () => {
    const joins = "Someone joins or leaves";
    expect(
      chosenEvents(new Set([joins, "An invoice is paid"]), ["member.added"]),
    ).toEqual(["member.added", "invoice.paid"]);
    expect(
      chosenEvents(new Set(["An invoice is paid"]), ["member.added"]),
    ).toEqual(["invoice.paid"]);
  });
});

it("refund steps need every box filled and an answer for a late cancellation", () => {
  expect(stepsProblem([{ hours: "24", percent: "" }])).toMatch(/Fill in/);
  expect(stepsProblem([{ hours: "24", percent: "100" }])).toMatch(/0 hours/);
  expect(stepsProblem([{ hours: "0", percent: "101" }])).toMatch(/0% and 100%/);
  expect(stepsProblem([{ hours: "0", percent: "0" }])).toBeNull();
});

it("names a sign-in service by what people call it", () => {
  expect(serviceName("https://accounts.google.com")).toBe("Google Workspace");
  expect(serviceName("https://idp.acme.test/realm")).toBe("idp.acme.test");
  expect(serviceName("not a url")).toBe("not a url");
});

describe("the settings each role sees", () => {
  it.each([
    ["OWNER", "general rules owners tax billing sso data-exports webhooks"],
    ["MAINTAINER", "general owners sso data-exports"],
    ["BILLING_ADMIN", "tax billing data-exports webhooks"],
    ["MANAGER", ""],
    ["SUPPORT", ""],
    ["MEMBER", ""],
  ] as const)("%s", (role, keys) => {
    expect(
      orgSettingsSectionsFor(role)
        .map((s) => s.key)
        .join(" "),
    ).toBe(keys);
  });

  it("opens the section an old address was merged into", () => {
    expect(mergedSettingsKey("branding")).toBe("general");
    expect(mergedSettingsKey("nothing")).toBeNull();
  });
});
