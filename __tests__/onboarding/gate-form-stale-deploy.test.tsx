/** The short onboarding form after a deploy: it asks for a refresh, not for another try. */
import { beforeAll, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

const h = vi.hoisted(() => ({ complete: vi.fn() }));
vi.mock("../../actions/onboarding-gate.action", () => ({
  completeOnboardingGateAction: h.complete,
}));
vi.mock("../../components/onboarding/DeleteUnfinishedAccount", () => ({
  DeleteUnfinishedAccount: () => null,
}));

import { OnboardingGateForm } from "@/components/onboarding/OnboardingGateForm";
import { stubResizeObserver } from "../fixtures/availability-editor";

beforeAll(() => stubResizeObserver());

it.each([
  [
    Object.assign(new Error("gone"), { name: "UnrecognizedActionError" }),
    /the app was updated/i,
  ],
  [new TypeError("Failed to fetch"), /check your connection/i],
])("says what to do after %s", async (error, message) => {
  h.complete.mockRejectedValue(error);
  const { container } = render(<OnboardingGateForm callbackUrl="/checkout" />);
  fireEvent.submit(container.querySelector("form") as HTMLFormElement);
  expect(await screen.findByText(message)).toBeVisible();
});
