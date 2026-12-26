/**
 * @vitest-environment jsdom
 */

/** What the back office's licence form sends, parsed by the route's schemas. */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeAll, expect, it, vi } from "vitest";

import { OrgLicenceDialog } from "@/components/dashboard/backoffice/organizations/OrgLicenceDialog";
import { istDayStartOfKey } from "@/lib/compliance/ist-period";
import {
  AdminLicenceSchema,
  LicenceBillPaiseSchema,
} from "@/schemas/contracts";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));

beforeAll(() => {
  // Radix measures its controls; jsdom has no observer and no viewport.
  global.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  window.matchMedia = () =>
    Object.assign(new EventTarget(), {
      matches: true,
      media: "",
      onchange: null,
      addListener: () => undefined,
      removeListener: () => undefined,
    });
});

it("sends the licence, then the figure it was refused with", async () => {
  const answers = [
    {
      ok: false,
      json: async () => ({
        code: "LICENCE_BILL_CHANGED",
        licenceBill: { totalPaise: 14_160_000 },
      }),
    },
    { ok: true, json: async () => ({}) },
  ];
  const fetchMock = vi.fn(async (_url: string, _init: RequestInit) =>
    answers.shift(),
  );
  vi.stubGlobal("fetch", fetchMock);
  render(
    <OrgLicenceDialog
      orgId="org-1"
      current={null}
      requiresPO={false}
      purchaseOrders={[]}
      onClose={() => undefined}
    />,
  );
  const type = (label: string, value: string) =>
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
  type("Fee, before GST", "1200000");
  type("Starts", "2027-01-01");
  type("Reason", "Agreed on the call");
  fireEvent.click(screen.getByRole("button", { name: "Save licence" }));
  fireEvent.click(
    await screen.findByRole("button", { name: "Invoice and save" }),
  );
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

  const [first, second] = fetchMock.mock.calls.map(([, init]) =>
    JSON.parse(String(init.body)),
  );
  expect(AdminLicenceSchema.parse(first.licence)).toEqual({
    model: "FLAT_FEE",
    cycle: "ANNUAL",
    feePaise: 120_000_000,
    effectiveFrom: istDayStartOfKey("2027-01-01"),
    effectiveTo: null,
    paymentTermsDays: 30,
    autoRenew: false,
  });
  expect(first).not.toHaveProperty("licenceBillPaise");
  expect(LicenceBillPaiseSchema.parse(second.licenceBillPaise)).toBe(
    14_160_000,
  );
  vi.unstubAllGlobals();
});

it("starts a fee change from the terms in force", () => {
  render(
    <OrgLicenceDialog
      orgId="org-1"
      current={{ model: "PER_SEAT", cycle: "MONTHLY", feePaise: 250_000 }}
      requiresPO={false}
      purchaseOrders={[]}
      onClose={() => undefined}
    />,
  );
  expect(
    screen.getByRole("radio", { name: "A fee for each person" }),
  ).toHaveProperty("checked", true);
  expect(
    screen.getByLabelText("Fee for each person, before GST"),
  ).toHaveProperty("value", "2500");
});
