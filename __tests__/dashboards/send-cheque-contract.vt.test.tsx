/**
 * @vitest-environment jsdom
 */
/**
 * "Send a cancelled cheque" asks the account's evidence-case route to open, or return, the case
 * linked to that account, and lands on its request page, which takes the upload. When the default
 * refused account changes, the request names the new one.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const mockPush = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush }),
}));
vi.mock("@/components/ui/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));

import { SendChequeButton } from "@/app/dashboard/consultant/[consultantId]/(features)/settings/get-paid/SendChequeButton";
import { GetPaidView } from "@/app/dashboard/consultant/[consultantId]/(features)/settings/get-paid/GetPaidClient";
import type { PayoutSetup } from "@/app/dashboard/consultant/[consultantId]/(features)/settings/get-paid/get-paid-api";
import { payoutRequirements } from "@/lib/payments/payouts/payout-requirements";
import { PAYOUT_CONSTANTS } from "@/lib/payments/payouts/constants";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const ACCOUNT_ID = "01a26b24-394c-728c-ba28-7c9d32e27bd3";
const CASE_ID = "01a26b24-394c-728c-ba28-7c9d32e27bd4";

let container: HTMLDivElement;
let root: Root;
const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockResolvedValue({
    ok: true,
    status: 200,
    headers: new Headers({ "Content-Type": "application/json" }),
    json: async () => ({ caseKey: `c_${CASE_ID}`, reused: false }),
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function buttonNamed(label: string): HTMLButtonElement {
  const found = [...document.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === label,
  );
  if (!found) throw new Error(`no button "${label}"`);
  return found;
}

it("asks the account's evidence-case route for its case, then opens that case's page", async () => {
  act(() =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <SendChequeButton accountId={ACCOUNT_ID} />
      </QueryClientProvider>,
    ),
  );
  await act(async () => buttonNamed("Send a cancelled cheque").click());

  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
  expect(url).toBe(
    `/api/consultant/payout-accounts/${ACCOUNT_ID}/evidence-case`,
  );
  expect(init.method).toBe("POST");
  expect(mockPush).toHaveBeenCalledWith(`/dashboard/support/c_${CASE_ID}`);
});

/** The page with one refused default account, whose last four digits are `last4`. */
function refusedSetup(id: string, last4: string): PayoutSetup {
  const account: PayoutSetup["accounts"][number] = {
    id,
    provider: "RAZORPAY",
    accountType: "BANK_ACCOUNT",
    accountHolderName: "Asha Rao",
    bankName: "HDFC",
    accountNumberLast4: last4,
    ifscCode: "HDFC0000053",
    upiId: null,
    isVerified: false,
    nameCheck: "REFUSED",
    nameReview: null,
    isDefault: true,
    createdAt: new Date("2026-12-01T00:00:00Z"),
  };
  const taxInfo: PayoutSetup["taxInfo"] = {
    hasTaxInfo: true,
    panMasked: "XXXXXX234F",
    panHolderName: "Asha Rao",
    isPanVerified: true,
    gstin: null,
    isGstinVerified: false,
    country: "IN",
    isIndianResident: true,
    taxEntityType: "INDIVIDUAL",
    msmeStatus: "NONE",
    udyamNumber: null,
    msmeWrittenAgreement: false,
  };
  return {
    accounts: [account],
    requirements: payoutRequirements({
      expertProfileId: "cp-1",
      taxInfo: {
        panLast4: "234F",
        panHolderName: "Asha Rao",
        gstin: null,
        taxEntityType: "INDIVIDUAL",
      },
      defaultAccount: account,
      earningsCount: 1,
      isIndianResident: true,
      livePayoutsEnabled: true,
    }),
    eligibilityReason: "NAME_MISMATCH",
    readyAmount: 0,
    minimumAmount: PAYOUT_CONSTANTS.MINIMUM_PAYOUT_AMOUNT,
    livePayoutsEnabled: true,
    razorpayConfigured: true,
    taxInfo,
  };
}

it("a new default refused account gets a case naming it, not the one shown before", async () => {
  const client = new QueryClient();
  const show = (s: PayoutSetup) =>
    act(() =>
      root.render(
        <QueryClientProvider client={client}>
          <GetPaidView consultantId="cp-1" setup={s} />
        </QueryClientProvider>,
      ),
    );
  show(refusedSetup("01a26b24-394c-728c-ba28-7c9d32e27bd5", "1111"));
  show(refusedSetup(ACCOUNT_ID, "6789"));
  await act(async () => buttonNamed("Send a cancelled cheque").click());

  const urls = fetchMock.mock.calls.map(([u]) => u as string);
  expect(urls.filter((u) => u.endsWith("/evidence-case"))).toEqual([
    `/api/consultant/payout-accounts/${ACCOUNT_ID}/evidence-case`,
  ]);
});
