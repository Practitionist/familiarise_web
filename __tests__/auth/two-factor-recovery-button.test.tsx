/** The recovery button is black on white like the page's own buttons, never the light text it inherits. */
import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";

vi.mock("@/lib/auth-client", () => ({ authClient: { $fetch: vi.fn() } }));

import { RecoveryPanel } from "@/app/auth/two-factor/RecoveryPanel";

it("reads as an enabled button on the dark page", () => {
  render(<RecoveryPanel onChallengeEnded={() => undefined} />);
  fireEvent.click(
    screen.getByRole("button", { name: /can't use your authenticator/i }),
  );

  const button = screen.getByRole("button", {
    name: "Email me a recovery link",
  });
  expect(button).toBeEnabled();
  expect(button).toHaveClass("bg-white", "text-black");
});
