/** The second person's say on a deletion: what they read, and who gets which button. */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";

const postDoor = vi.hoisted(() => vi.fn(async () => ({})));
const held = vi.hoisted(() => ({ surfaces: [] as string[] }));
vi.mock("@/hooks/use-media-query", () => ({ useMediaQuery: () => true }));
vi.mock("@/components/dashboard/backoffice/users/post-door", () => ({
  postDoor,
}));
vi.mock(
  "@/components/dashboard/backoffice/BackofficeCapabilityProvider",
  () => ({
    useBackofficeCapability: () => ({
      can: (surface: string) => held.surfaces.includes(surface),
    }),
  }),
);

import {
  SecondCheckActions,
  SecondCheckFacts,
  type StaffRequest,
} from "@/components/dashboard/backoffice/users/SecondCheck";

const REQUEST: StaffRequest = {
  requestId: "r-1",
  userId: "u-1",
  openedAt: "2027-01-04T05:50:00.000Z",
  openedBy: "Meera Iyer",
  openedByYou: false,
  reason: "Same face as on the profile photo",
  byCallAlone: true,
  mail: "sent",
  startsAt: "2027-01-11T05:50:00.000Z",
  needsAgreement: true,
  agreedAt: null,
};
const onDone = vi.fn();
const show = (over: Partial<StaffRequest> = {}) =>
  render(
    <>
      <SecondCheckFacts request={{ ...REQUEST, ...over }} />
      <SecondCheckActions request={{ ...REQUEST, ...over }} onDone={onDone} />
    </>,
  );
const buttons = () =>
  screen.queryAllByRole("button").map((button) => button.textContent);

beforeEach(() => {
  vi.clearAllMocks();
  held.surfaces = ["erasures.secondCheck"];
});

it("shows who opened it and why, and that the reader was not on the call", () => {
  show();
  expect(
    screen.getByText(/Meera Iyer opened this after a video call/),
  ).toBeTruthy();
  expect(screen.getByText(/You were not on the call/)).toBeTruthy();
  expect(buttons()).toEqual(["Agree", "Don't agree"]);
});

it("tells them when the holder could not be told, and sends that along", async () => {
  show({ mail: "unreachable" });
  expect(screen.getByText(/could not be told/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Agree" }));
  fireEvent.change(screen.getByLabelText(/Why/), {
    target: { value: "Nothing on the account speaks against it" },
  });
  fireEvent.click(screen.getAllByRole("button", { name: "Agree" }).at(-1)!);
  await waitFor(() => expect(onDone).toHaveBeenCalled());
  expect(postDoor).toHaveBeenCalledWith(
    "/api/admin/users/u-1/privacy/erasure-agreement",
    {
      requestId: "r-1",
      agrees: true,
      holderUnreachable: true,
      reason: "Nothing on the account speaks against it",
    },
  );
});

it.each<[string, Partial<StaffRequest>, string[], string[]]>([
  [
    "the admin who opened it",
    { openedByYou: true },
    ["erasures.secondCheck"],
    [],
  ],
  [
    "somebody after it was decided",
    { agreedAt: REQUEST.openedAt },
    ["erasures.secondCheck"],
    [],
  ],
  [
    "an admin while our mail has not left us",
    { mail: "unsent", openedByYou: true },
    ["erasures.secondCheck", "compliance.manage"],
    ["Send the email again"],
  ],
])("offers %s the right buttons", (_who, over, surfaces, expected) => {
  held.surfaces = surfaces;
  show(over);
  expect(buttons()).toEqual(expected);
});
