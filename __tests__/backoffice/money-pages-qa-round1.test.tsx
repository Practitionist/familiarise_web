/** A payment trace lists the traced payment once, and any other payment as a side charge. */
import { expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";

vi.mock(
  "../../components/dashboard/backoffice/BackofficeCapabilityProvider",
  () => ({
    useBackofficeCapability: () => ({
      basePath: "/dashboard/admin",
      can: () => true,
    }),
  }),
);
vi.mock("../../hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));

import { EntityTraceView } from "../../components/dashboard/backoffice/EntityTraceView";
import type { EntityTrace } from "../../lib/backoffice/entity-trace-types";

const paymentTrace = (paymentIds: string[]): EntityTrace => ({
  kind: "payment",
  id: "pay_1",
  paymentIds,
  appointmentId: null,
  userId: "user_1",
  customer: { id: "user_1", name: "Priya Anderson", email: null },
  buyerIds: ["user_1"],
  sentryHref: null,
  rows: [],
  sources: [],
});

it("a payment trace lists the traced payment once", () => {
  render(<EntityTraceView mode="trace" trace={paymentTrace(["pay_1"])} />);
  expect(screen.getAllByText("pay_1")).toHaveLength(1);
  expect(screen.queryByText("Side charges")).toBeNull();
});

it("a payment trace lists its side charges under their own label", () => {
  render(
    <EntityTraceView mode="trace" trace={paymentTrace(["pay_1", "pay_2"])} />,
  );
  expect(screen.getAllByText("pay_1")).toHaveLength(1);
  expect(screen.getByText("Side charges")).toBeTruthy();
  expect(screen.getByText("pay_2")).toBeTruthy();
});
