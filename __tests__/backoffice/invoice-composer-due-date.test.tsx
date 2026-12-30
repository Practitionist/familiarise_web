/**
 * The manual invoice composer shows the terms-default due date before it
 * issues: prefilled, labelled "Net N", and sent exactly as before when untouched.
 */

import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
  type MockInstance,
} from "vitest";
import * as React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { z } from "zod";

// The route's schema module also holds the issuing service; its vendors stay out.
vi.mock("../../lib/prisma", () => ({ __esModule: true, default: {} }));
vi.mock("../../lib/novu/org-workflows", () => ({}));
vi.mock("../../lib/email/senders/money", () => ({}));
vi.mock("../../lib/enterprise/outbound-webhooks/dispatch", () => ({}));
vi.mock("../../lib/payments/billing/invoice-credit", () => ({}));
vi.mock("../../lib/payments/billing/org-invoice-settlement", () => ({}));

import { registerReauthHandler } from "../../lib/auth/reauth-client";
import { InvoiceComposer } from "../../components/organization/billing/InvoiceComposer";
import { CreateOrgInvoiceSchema } from "../../lib/payments/billing/create-org-invoice";
import { opsReasonSchema } from "../../lib/backoffice/ops-reason";

// 20:00 UTC on 20 Nov 2026 is already 21 Nov in India; Net 30 lands on 21 Dec IST.
const NOW = Date.parse("2026-11-20T20:00:00.000Z");
const DEFAULT_DUE = new Date(NOW + 30 * 86_400_000).toISOString();
const RouteBody = z.strictObject(CreateOrgInvoiceSchema.shape).extend({
  reason: opsReasonSchema,
});

beforeAll(() => {
  window.matchMedia = ((query: string) => ({
    matches: true,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
});

const originalFetch = global.fetch;
let nowSpy: MockInstance;
beforeEach(() => {
  nowSpy = vi.spyOn(Date, "now").mockReturnValue(NOW);
  global.fetch = vi.fn().mockResolvedValue({
    ok: true,
    status: 201,
    json: async () => ({ data: { id: "inv_1" } }),
  });
});
afterEach(() => {
  nowSpy.mockRestore();
  global.fetch = originalFetch;
});

function compose(licenceContractId?: string) {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <InvoiceComposer
        orgId="org_1"
        paymentTermsDays={30}
        licenceContractId={licenceContractId}
        open
        onOpenChange={() => {}}
      />
    </QueryClientProvider>,
  );
  fireEvent.change(screen.getByLabelText("Description"), {
    target: { value: "Onboarding workshop" },
  });
  fireEvent.change(screen.getByLabelText("Unit price in rupees"), {
    target: { value: "1500" },
  });
  fireEvent.change(screen.getByLabelText("Reason"), {
    target: { value: "Requested by the org admin" },
  });
}

async function sentBody() {
  await waitFor(() => expect(global.fetch).toHaveBeenCalledTimes(1));
  const init = (global.fetch as Mock).mock.calls[0][1] as {
    body: string;
  };
  return RouteBody.parse(JSON.parse(init.body));
}

describe("InvoiceComposer due date", () => {
  it("says the invoice is issued at once, on the button and under the reason", () => {
    compose();
    expect(
      screen.getByText(/Issued immediately; the organisation sees it/),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Create invoice" }),
    ).not.toBeInTheDocument();
  });

  it("prefills the Net 30 India date and sends the terms-default instant", async () => {
    compose();
    const due = screen.getByLabelText("Due date (Net 30)");
    expect(due).toHaveValue("2026-12-21");
    fireEvent.click(screen.getByRole("button", { name: "Issue invoice" }));
    const body = await sentBody();
    expect(body.dueDate.toISOString()).toBe(DEFAULT_DUE);
  });

  it("sends the submit-time default when left untouched across India midnight", async () => {
    // Opened at 23:59 IST, submitted two minutes later on the next India day.
    nowSpy.mockReturnValue(Date.parse("2026-11-20T18:29:00.000Z"));
    compose();
    expect(screen.getByLabelText("Due date (Net 30)")).toHaveValue(
      "2026-12-20",
    );
    const submitAt = Date.parse("2026-11-20T18:31:00.000Z");
    nowSpy.mockReturnValue(submitAt);
    fireEvent.click(screen.getByRole("button", { name: "Issue invoice" }));
    const body = await sentBody();
    expect(body.dueDate.toISOString()).toBe(
      new Date(submitAt + 30 * 86_400_000).toISOString(),
    );
  });

  it("sends an edited date as typed, even one equal to the prefill", async () => {
    compose();
    const due = screen.getByLabelText("Due date (Net 30)");
    fireEvent.change(due, { target: { value: "2026-12-22" } });
    fireEvent.change(due, { target: { value: "2026-12-21" } });
    fireEvent.click(screen.getByRole("button", { name: "Issue invoice" }));
    const body = await sentBody();
    expect(body.dueDate.toISOString()).toBe("2026-12-21T00:00:00.000Z");
  });

  it("sends a date the operator picked", async () => {
    compose();
    fireEvent.change(screen.getByLabelText("Due date (Net 30)"), {
      target: { value: "2026-12-05" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Issue invoice" }));
    const body = await sentBody();
    expect(body.dueDate.toISOString()).toBe("2026-12-05T00:00:00.000Z");
  });
});

it("names the licence contract and its days, the last one included", async () => {
  compose("contract-1");
  for (const [label, value] of [
    ["First licence day", "2027-12-01"],
    ["Last licence day", "2027-12-31"],
  ]) {
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
  }
  fireEvent.click(screen.getByRole("button", { name: "Issue invoice" }));

  await waitFor(() => expect(global.fetch).toHaveBeenCalledTimes(1));
  const sent = vi.mocked(global.fetch).mock.calls[0][1];
  expect(RouteBody.parse(JSON.parse(String(sent?.body)))).toMatchObject({
    contractId: "contract-1",
    billingCycleStart: new Date("2027-11-30T18:30:00.000Z"),
    billingCycleEnd: new Date("2027-12-31T18:30:00.000Z"),
  });
});

describe("a suspended organisation", () => {
  const day = (key: string) => new Date(`${key}T00:00:00+05:30`);
  const owed = [
    {
      from: day("2027-01-01"),
      lastDay: day("2027-01-04"),
      subtotalPaise: 40_050,
    },
    {
      from: day("2027-01-08"),
      lastDay: day("2027-01-12"),
      subtotalPaise: 50_000,
    },
  ];
  const suspended = (owedOnly: typeof owed, onChanged?: () => void) =>
    render(
      <QueryClientProvider client={new QueryClient()}>
        <InvoiceComposer
          orgId="org_1"
          paymentTermsDays={30}
          licenceContractId="contract-1"
          owedOnly={owedOnly}
          onChanged={onChanged}
          open
          onOpenChange={() => {}}
        />
      </QueryClientProvider>,
    );
  const send = () => {
    fireEvent.change(screen.getByLabelText("Reason"), {
      target: { value: "Settling before closing" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Issue invoice" }));
  };

  it("starts from the first days its licence owes, and sends exactly those", async () => {
    suspended(owed);
    send();
    expect(await sentBody()).toMatchObject({
      contractId: "contract-1",
      billingCycleStart: day("2027-01-01"),
      billingCycleEnd: day("2027-01-05"),
      items: [{ quantity: 1, unitPrice: 40_050 }],
    });
  });

  it("fills in another run of days", async () => {
    suspended(owed);
    fireEvent.click(
      screen.getByRole("button", { name: "Fill in 8 Jan 2027 to 12 Jan 2027" }),
    );
    send();
    expect(await sentBody()).toMatchObject({
      billingCycleStart: day("2027-01-08"),
      items: [{ quantity: 1, unitPrice: 50_000 }],
    });
  });

  it("asks for what is owed again when the days it sent are refused", async () => {
    const onChanged = vi.fn();
    vi.mocked(global.fetch).mockResolvedValue(
      Response.json({ error: "It owes other days now." }, { status: 409 }),
    );
    suspended(owed, onChanged);
    send();
    expect(await screen.findByText("It owes other days now.")).toBeVisible();
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it("has nothing to send when its licence owes nothing", () => {
    suspended([]);
    expect(screen.getByText(/owes nothing now/)).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Issue invoice" }),
    ).toBeDisabled();
  });
});

it("asks to sign in again, then issues", async () => {
  vi.mocked(global.fetch).mockResolvedValueOnce(
    Response.json({ code: "REAUTH_REQUIRED" }, { status: 403 }),
  );
  const reauth = vi.fn(async () => true);
  registerReauthHandler(reauth);
  compose();
  fireEvent.click(screen.getByRole("button", { name: "Issue invoice" }));

  await waitFor(() => expect(global.fetch).toHaveBeenCalledTimes(2));
  expect(reauth).toHaveBeenCalledTimes(1);
  registerReauthHandler(null);
});
