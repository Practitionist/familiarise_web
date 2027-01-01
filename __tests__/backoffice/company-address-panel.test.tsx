/** Moving an account off a company address: the code goes out first, and the checks go with both steps. */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";

const postDoor = vi.hoisted(() => vi.fn(async () => ({})));
vi.mock("@/hooks/use-media-query", () => ({ useMediaQuery: () => true }));
vi.mock("@/components/dashboard/backoffice/users/post-door", () => ({
  postDoor,
}));

import { CompanyAddressPanel } from "@/components/dashboard/backoffice/users/CompanyAddressPanel";
import type { IdentityFact } from "@/lib/compliance/privacy-link";

const onMoved = vi.fn(async () => undefined);
const panel = (props: {
  canMove: boolean;
  moves?: [];
  ownFacts?: IdentityFact[];
}) =>
  render(
    <CompanyAddressPanel
      userId="u-1"
      name="Priya Anderson"
      moves={
        props.moves ?? [
          { id: "m-1", at: "2027-02-03T05:50:00.000Z", kind: "away" },
        ]
      }
      check={{
        onCompanyAddress: false,
        ownFacts: props.ownFacts ?? ["last-payment-date", "invoice-number"],
      }}
      canMove={props.canMove}
      onMoved={onMoved}
    />,
  );
const press = (name: string) =>
  fireEvent.click(screen.getByRole("button", { name }));
const type = (label: string | RegExp, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

it("sends the code, then moves the account with the same checks", async () => {
  panel({ canMove: true });
  expect(screen.queryByRole("button", { name: "Enter the code" })).toBeNull();

  press("Send a code");
  type("New email", "priya@home.example");
  type(/Why/, "Left the company");
  expect(screen.getByRole("button", { name: "Send the code" })).toBeDisabled();
  // Only what the company can't look up is offered.
  expect(screen.queryByLabelText("Who they booked with")).toBeNull();
  fireEvent.click(screen.getByLabelText("Date of their last payment"));
  fireEvent.click(screen.getByLabelText("Number of an invoice"));
  fireEvent.click(screen.getByLabelText(/in a video call/));
  press("Send the code");

  const checked = {
    email: "priya@home.example",
    facts: ["last-payment-date", "invoice-number"],
    videoCallMade: true,
  };
  await screen.findByRole("button", { name: "Enter the code" });
  expect(postDoor).toHaveBeenLastCalledWith(
    "/api/admin/users/u-1/company-address/code",
    { ...checked, reason: "Left the company" },
  );

  press("Enter the code");
  type("Code", "123456");
  type(/Why/, "Read out on the call");
  press("Move the account");
  await waitFor(() => expect(onMoved).toHaveBeenCalled());
  expect(postDoor).toHaveBeenLastCalledWith(
    "/api/admin/users/u-1/company-address/move",
    { ...checked, code: "123456", reason: "Read out on the call" },
  );
});

it("says why an account with nothing of the person's own stays", () => {
  panel({ canMove: true, ownFacts: ["last-payment-date"] });
  expect(screen.getByText(/They start a new account/)).toBeTruthy();
  expect(screen.queryByRole("button")).toBeNull();
});

it("shows staff the moves made, and nothing when there are none", () => {
  const { unmount } = panel({ canMove: false });
  expect(screen.getByText("Moved off the company address")).toBeTruthy();
  expect(screen.queryByRole("button")).toBeNull();
  unmount();
  const { container } = panel({ canMove: false, moves: [] });
  expect(container).toBeEmptyDOMElement();
});
