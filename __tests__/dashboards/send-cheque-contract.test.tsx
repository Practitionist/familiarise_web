/**
 * @jest-environment jsdom
 */
/**
 * "Send a cancelled cheque" opens the existing support intake prefilled for the refused account,
 * sends a personal case naming it, and lands on the request page that takes the upload. The case
 * route's parse of that body is pinned in get-paid-page.test.tsx, which runs where its schema loads.
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const mockPush = jest.fn();
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush }),
}));
jest.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: jest.fn() }),
}));

import { SendChequeButton } from "@/app/dashboard/consultant/[consultantId]/(features)/settings/get-paid/SendChequeButton";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const ACCOUNT_ID = "01a26b24-394c-728c-ba28-7c9d32e27bd3";
const CASE_ID = "01a26b24-394c-728c-ba28-7c9d32e27bd4";

let container: HTMLDivElement;
let root: Root;
const fetchMock = jest.fn();

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({
      data: { id: CASE_ID, referenceNumber: "FS-1", ackDueAt: null },
    }),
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

it("sends a personal case naming the account, then opens its request page", async () => {
  act(() =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <SendChequeButton accountId={ACCOUNT_ID} accountLabel="•••• 6789" />
      </QueryClientProvider>,
    ),
  );
  await act(async () => buttonNamed("Send a cancelled cheque").click());
  await act(async () => buttonNamed("Create support case").click());

  const [url, init] = fetchMock.mock.calls.find(
    ([u]) => u === "/api/support/cases",
  ) as [string, RequestInit];
  expect(url).toBe("/api/support/cases");
  expect(JSON.parse(String(init.body))).toEqual({
    issueType: "PAN_CARD_MISMATCH",
    category: "PAN_CARD_MISMATCH",
    ownershipScope: "PERSONAL",
    clientIntakeId: expect.any(String),
    title: "Payout account name check: •••• 6789",
    description: expect.stringContaining(ACCOUNT_ID),
  });
  expect(mockPush).toHaveBeenCalledWith(
    expect.stringMatching(/^\/dashboard\/support\/.+/),
  );
});
