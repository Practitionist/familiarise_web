/**
 * @vitest-environment jsdom
 */
/**
 * The expert's tax form sends the name on the PAN with a new PAN, and alone when only the
 * name changed, in the shape the tax-info route parses; a stale session signs in again and resends.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("@/components/ui/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));

import { TaxInfoForm } from "@/app/dashboard/consultant/[consultantId]/(features)/settings/get-paid/TaxInfoForm";
import type { PayoutSetup } from "@/app/dashboard/consultant/[consultantId]/(features)/settings/get-paid/get-paid-api";
import { consultantTaxInfoSchema } from "@/schemas/payouts";
import { registerReauthHandler } from "@/lib/auth/reauth-client";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const ON_FILE: PayoutSetup["taxInfo"] = {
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

let container: HTMLDivElement;
let root: Root;
const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockResolvedValue({
    ok: true,
    status: 200,
    headers: new Headers({ "Content-Type": "application/json" }),
    json: async () => ({}),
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

function type(id: string, value: string) {
  const input = container.querySelector(`#${id}`) as HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value",
  )?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

async function submit(
  current: PayoutSetup["taxInfo"],
  edits: ReadonlyArray<readonly [string, string]>,
) {
  act(() =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <TaxInfoForm consultantId="cp-1" current={current} />
      </QueryClientProvider>,
    ),
  );
  for (const [id, value] of edits) act(() => type(id, value));
  await act(async () => {
    container
      .querySelector("form")
      ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  const init = fetchMock.mock.calls[0]?.[1] as RequestInit | undefined;
  return init ? JSON.parse(String(init.body)) : null;
}

it.each([
  [
    "a new PAN carries the name on it",
    { ...ON_FILE, panMasked: null, panHolderName: null },
    [
      ["pan-input", "abcde1234f"],
      ["pan-name-input", "  Asha   Rao "],
    ],
    { panNumber: "ABCDE1234F", panHolderName: "Asha Rao" },
  ],
  [
    "a changed name goes alone",
    ON_FILE,
    [["pan-name-input", "Asha R Rao"]],
    { panHolderName: "Asha R Rao" },
  ],
  ["an unchanged name is not sent", ON_FILE, [], { panHolderName: undefined }],
  [
    "a stored name that differs only in spacing is not sent",
    { ...ON_FILE, panHolderName: "Asha  Rao " },
    [],
    { panHolderName: undefined },
  ],
] as const)("%s", async (_label, current, edits, expected) => {
  const body = await submit(current, edits);
  const parsed = consultantTaxInfoSchema.parse(body);
  for (const sent of [body, parsed]) {
    expect(sent.panNumber).toBe(
      "panNumber" in expected ? expected.panNumber : undefined,
    );
    expect(sent.panHolderName).toBe(expected.panHolderName);
  }
});

it("refuses a new PAN without the name on it, before any request", async () => {
  const body = await submit(
    { ...ON_FILE, panMasked: null, panHolderName: null },
    [["pan-input", "ABCDE1234F"]],
  );
  expect(body).toBeNull();
  expect(container.textContent).toContain(
    "Enter your name exactly as it is on your PAN.",
  );
});

it("a stale session opens the sign-in check and the same details are sent again", async () => {
  const reauth = vi.fn(async () => true);
  registerReauthHandler(reauth);
  const stale = {
    ok: false,
    status: 403,
    headers: new Headers({ "Content-Type": "application/json" }),
    json: async () => ({ code: "REAUTH_REQUIRED" }),
  };
  fetchMock.mockResolvedValueOnce({ ...stale, clone: () => stale });

  await submit(ON_FILE, [["pan-name-input", "Asha R Rao"]]);
  registerReauthHandler(null);

  expect(reauth).toHaveBeenCalledTimes(1);
  expect(fetchMock).toHaveBeenCalledTimes(2);
  const [first, second] = fetchMock.mock.calls.map(
    ([, init]) => (init as RequestInit).body,
  );
  expect(second).toBe(first);
});
