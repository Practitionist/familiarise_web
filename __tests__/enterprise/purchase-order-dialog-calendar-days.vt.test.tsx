/**
 * The new-PO dialog defaults the PO date to today in India, and what it sends
 * parses through the route's schema to the typed calendar days at UTC midnight.
 */
import { afterEach, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { CreatePurchaseOrderDialog } from "@/app/dashboard/organization/[orgId]/purchase-orders/components/CreatePurchaseOrderDialog";
import { CreatePurchaseOrderBodySchema } from "@/schemas/purchase-orders";

const mockCreate = vi.hoisted(() =>
  vi.fn(async function (_orgId: string, _body: unknown) {
    return {};
  }),
);
vi.mock(
  "@/app/dashboard/organization/[orgId]/purchase-orders/utils/api",
  () => ({
    createPurchaseOrder: (orgId: string, body: unknown) =>
      mockCreate(orgId, body),
  }),
);

afterEach(() => vi.useRealTimers());

it("sends today's IST date as the PO date at 01:30 IST, and the route reads both days", async () => {
  // 01:30 IST on 8 December is still 7 December in UTC.
  vi.useFakeTimers({
    now: new Date("2026-12-07T20:00:00.000Z"),
    shouldAdvanceTime: true,
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <CreatePurchaseOrderDialog orgId="org-1" open onOpenChange={() => {}} />
    </QueryClientProvider>,
  );

  fireEvent.change(screen.getByLabelText(/PO number/), {
    target: { value: "PO-1" },
  });
  fireEvent.change(screen.getByLabelText(/Valid until/i), {
    target: { value: "2026-12-31" },
  });
  fireEvent.change(screen.getByLabelText(/Total/i), {
    target: { value: "1000" },
  });
  fireEvent.click(screen.getByRole("button", { name: /create/i }));

  await waitFor(() => expect(mockCreate).toHaveBeenCalled());
  const body = CreatePurchaseOrderBodySchema.parse(mockCreate.mock.calls[0][1]);
  expect(body.poDate).toEqual(new Date("2026-12-08T00:00:00.000Z"));
  expect(body.validUntil).toEqual(new Date("2026-12-31T00:00:00.000Z"));
});

it("refuses a day that does not exist, and a null or boolean PO date", () => {
  const body = { poNumber: "PO-1", totalAmountPaise: 100 };
  for (const poDate of [
    "2026-02-30",
    "2026-12-08T00:00:00+24:00",
    null,
    true,
  ]) {
    expect(
      CreatePurchaseOrderBodySchema.safeParse({ ...body, poDate }).success,
    ).toBe(false);
  }
  expect(
    CreatePurchaseOrderBodySchema.parse({
      ...body,
      poDate: "2028-02-29",
      validUntil: null,
    }),
  ).toMatchObject({
    poDate: new Date("2028-02-29T00:00:00.000Z"),
    validUntil: null,
  });
});
