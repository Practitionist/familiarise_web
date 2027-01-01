/** Moving an account off a company address: the code goes out first, and the checks go with both steps. */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";

const postDoor = vi.hoisted(() => vi.fn(async (): Promise<object> => ({})));
vi.mock("@/hooks/use-media-query", () => ({ useMediaQuery: () => true }));
vi.mock("@/components/dashboard/backoffice/users/post-door", () => ({
  postDoor,
}));

import { CompanyAddressPanel } from "@/components/dashboard/backoffice/users/CompanyAddressPanel";
import type { IdentityFact } from "@/lib/compliance/privacy-link";

const onChanged = vi.fn(async () => undefined);
type Props = Parameters<typeof CompanyAddressPanel>[0];
const MOVED_AWAY: Props["moves"][number] = {
  id: "m-1",
  at: "2027-02-03T05:50:00.000Z",
  kind: "away",
};
const panel = (props: {
  canMove: boolean;
  moves?: Props["moves"];
  request?: Props["request"];
  objectedAt?: string;
  ownFacts?: IdentityFact[];
}) =>
  render(
    <CompanyAddressPanel
      userId="u-1"
      name="Priya Anderson"
      moves={props.moves ?? [MOVED_AWAY]}
      check={{
        onCompanyAddress: true,
        moveObjectedAt: props.objectedAt ?? null,
        facts: {
          ownOnly: true,
          kinds: props.ownFacts ?? ["last-payment-date", "invoice-number"],
        },
      }}
      canMove={props.canMove}
      onChanged={onChanged}
      request={props.request ?? null}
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
  panel({ canMove: true, moves: [] });
  expect(screen.queryByRole("button", { name: "Enter the code" })).toBeNull();

  press("Send a code");
  type("New email", "priya@home.example");
  type(/Why/, "Left the company");
  expect(screen.getByRole("button", { name: "Send the code" })).toBeDisabled();
  // Only what the company can't look up is offered.
  expect(screen.queryByLabelText(/booked with/)).toBeNull();
  fireEvent.click(
    screen.getByLabelText("Date of their last payment without an organisation"),
  );
  fireEvent.click(
    screen.getByLabelText("Number of an invoice without an organisation"),
  );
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
  await waitFor(() => expect(onChanged).toHaveBeenCalled());
  expect(postDoor).toHaveBeenLastCalledWith(
    "/api/admin/users/u-1/company-address/move",
    { ...checked, code: "123456", reason: "Read out on the call" },
  );
});

it("asks for a second move first, and offers no code to enter", async () => {
  postDoor.mockResolvedValueOnce({ waitsUntil: "2027-02-10T05:50:00.000Z" });
  panel({ canMove: true });
  press("Ask for another move");
  type("New email", "priya@right.example");
  type(/Why/, "Moved to the wrong person");
  fireEvent.click(screen.getByLabelText(/last payment/));
  fireEvent.click(screen.getByLabelText(/Number of an invoice/));
  fireEvent.click(screen.getByLabelText(/in a video call/));
  press("Ask for the move");
  await waitFor(() => expect(onChanged).toHaveBeenCalled());
  expect(screen.queryByRole("button", { name: "Enter the code" })).toBeNull();
});

it.each([
  ["waiting", /can happen from/, "Ask for another move"],
  ["unsent", /has not left us/, "Ask for another move"],
  ["ready", /7 days are over/, "Send a code"],
] as const)("shows a %s request", (state, text, button) => {
  panel({
    canMove: true,
    request: {
      state,
      to: "p***@right.example",
      readyAt: "2027-02-10T05:50:00.000Z",
      lapsesAt: "2027-02-24T05:50:00.000Z",
    },
  });
  expect(screen.getByText(text)).toBeTruthy();
  expect(screen.getByRole("button", { name: button })).toBeTruthy();
});

it("sends a move whose mail came back to the owner", () => {
  panel({
    canMove: true,
    request: {
      state: "unreachable",
      to: "p***@right.example",
      lapsesAt: "2027-02-24T05:50:00.000Z",
    },
  });
  expect(screen.getByText(/Take it to the owner/)).toBeTruthy();
  expect(screen.queryByRole("button")).toBeNull();
});

it("replaces an open request only when the admin says so", async () => {
  panel({
    canMove: true,
    request: {
      state: "ready",
      to: "p***@right.example",
      readyAt: "2027-02-10T05:50:00.000Z",
      lapsesAt: "2027-02-24T05:50:00.000Z",
    },
  });
  press("Send a code");
  type("New email", "priya@other.example");
  type(/Why/, "Wrong address before");
  fireEvent.click(screen.getByLabelText(/last payment/));
  fireEvent.click(screen.getByLabelText(/Number of an invoice/));
  fireEvent.click(screen.getByLabelText(/in a video call/));
  fireEvent.click(screen.getByLabelText(/replace the open request/));
  press("Send the code");
  await waitFor(() => expect(onChanged).toHaveBeenCalled());
  expect(postDoor).toHaveBeenLastCalledWith(
    "/api/admin/users/u-1/company-address/code",
    expect.objectContaining({ replaceRequest: true }),
  );
});

it("offers no move after the holder stopped one, and sends the admin to the owner", () => {
  panel({ canMove: true, objectedAt: "2027-02-05T05:50:00.000Z" });
  expect(screen.getByText(/Take it to the owner/)).toBeTruthy();
  expect(screen.queryByRole("button")).toBeNull();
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
